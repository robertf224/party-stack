import { it } from "@effect/vitest";
import { BackendError, makeOntologyBackend } from "@party-stack/ontology-backend";
import { schema as s } from "@party-stack/ontology-spec";
import { Runtime } from "@party-stack/runtime";
import { program, compileWorkflow } from "@party-stack/workflows";
import { Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { fixture } from "./fixture.js";
import { activateDeliveries } from "./receivers.js";

const ontology = s.ontology({
    id: "shipping",
    actionTypes: {
        reserve: s.actionType({
            parameters: { order: s.string() },
            returnType: s.struct({ ticket: s.string(), position: s.integer() }),
        }),
    },
});
const shipment = program({
    ontology,
    parameters: { order: s.string() },
    steps: ({ parameters, applyAction }) => ({ reservation: applyAction("reserve", parameters) }),
});

it.effect.each([1_000, 1_499, 1_500, 1_501])(
    "a cold adapter retries a lost reply only within the original receipt window (restart at %i ms)",
    (restartAt, { expect }) =>
        Effect.gen(function* () {
            const { open } = yield* fixture();
            // Only the remote service keeps these receipts. Restarting recreates
            // the adapter, runtime and delivery queue over the same local tables.
            const requests: { id: string; parameters: Record<string, unknown> }[] = [];
            const receipts = new Map<string, { ticket: string; position: number }>();
            const restart = Effect.fnUntraced(function* (resultRetentionMs: number) {
                const runtime = yield* open;
                const backend = makeOntologyBackend({
                    execute: () => undefined,
                    ir: ontology,
                    name: "shipping",
                    sourceId: "shipping",
                    executeFunction: () => Effect.die("Unexpected function"),
                    action: () => ({
                        supportsIdempotency: true,
                        apply: ({ id, parameters }) =>
                            Effect.gen(function* () {
                                requests.push({ id, parameters });
                                const result = receipts.get(id);
                                if (result) return { operationId: id, outcome: "committed" as const, result };
                                receipts.set(id, {
                                    ticket: "A" + receipts.size,
                                    position: receipts.size + 1,
                                });
                                return yield* new BackendError({
                                    operation: "applyAction",
                                    kind: "Unavailable",
                                    retryable: true,
                                    actionOutcome: "unknown",
                                    message: "Reply lost after reservation",
                                });
                            }),
                    }),
                });
                const { runner } = yield* activateDeliveries({
                    ir: ontology,
                    backend,
                    identity: "dispatcher",
                    recheckMs: 1000,
                    resultRetentionMs,
                }).pipe(Effect.provideService(Runtime, runtime));
                yield* runtime.scheduler.start;
                return { ...runner, wake: runtime.scheduler.wake };
            });
            const first = yield* Scope.fork(yield* Effect.scope);
            const active = yield* Scope.provide(restart(1_500), first);
            const input = { id: "shipment", parameters: { order: "order-17" } };
            yield* active.start(compileWorkflow(ontology, shipment), input);
            yield* active.wake;
            expect(yield* active.state(input.id)).toMatchObject({ status: "retrying" });
            expect(requests).toHaveLength(1);
            expect(requests[0]?.parameters).toEqual(input.parameters);
            yield* Scope.close(first, Exit.void);
            yield* TestClock.adjust(restartAt);
            // A new adapter promising a longer window cannot extend the old receipt.
            const fresh = yield* restart(10_000);
            yield* fresh.wake;
            if (restartAt < 1_500) {
                expect(requests).toHaveLength(2);
                expect(requests[1]).toEqual(requests[0]);
                expect(yield* fresh.state(input.id)).toMatchObject({
                    status: "completed",
                    result: { reservation: { ticket: "A0", position: 1 } },
                });
            } else {
                expect(requests).toHaveLength(1);
                expect(yield* fresh.state(input.id)).toMatchObject({ status: "uncertain" });
            }
            expect(receipts.size).toBe(1);
        })
);
