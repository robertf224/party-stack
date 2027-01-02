import { it } from "@effect/vitest";
import {
    readObjects,
    BackendError,
    makeOntologyBackend,
    supportsActionRetry,
} from "@party-stack/ontology-backend";
import { CurrentUser } from "@party-stack/ontology-backend/policy";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { adapter, compose, implementOntology, schema as s } from "@party-stack/ontology-spec";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { build, buildModule } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform, Runtime } from "@party-stack/runtime";
import { makeTestRuntime, memoryRuntimeFixture } from "@party-stack/runtime/testing";
import { workflow, workflowRun, workflowOntology } from "@party-stack/workflows";
import { Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { activateModule, openModuleOutput } from "./subscriptions.js";
import { adapterProvider, makeHost } from "./index.js";
import type { ExternalAction } from "@party-stack/ontology-backend/owned";

const order = { id: s.string() };
const ticket = s.struct({ number: s.integer(), label: s.string() });
const fields = { ...order, ticket };
const reserve = s.actionType({ parameters: order, returnType: ticket });
const shipping = s.ontology({ id: "carrier", user: s.string(), actionTypes: { reserve } });
const local = s.ontology({
    id: "orders",
    user: s.string(),
    objectTypes: { Receipt: s.objectType({ primaryKey: "id", properties: fields }) },
    actionTypes: ({ createObject }) => ({
        save: s.actionType({
            parameters: fields,
            program: (values) => [createObject("Receipt", values)],
        }),
    }),
});
const application = compose({
    id: "fulfillment",
    imports: { shipping: adapter(shipping, "carrier"), local: implementOntology(local) },
});
const jobs = s.ontology({
    id: "jobs",
    user: s.string(),
    actionTypes: {
        submit: s.actionType({ parameters: order, returnType: workflowRun() }),
        reserve,
        save: s.actionType({ parameters: fields }),
    },
});
const release = buildModule(
    implementOntology(jobs, {
        actionTypes: {
            reserve: { external: "fulfillment", version: "1" },
            save: { external: "orders", version: "1" },
            submit: workflow(({ parameters, applyAction, sleep }) => {
                const ticket = applyAction("reserve", parameters);
                sleep(1000);
                applyAction("save", { id: parameters.id, ticket });
            }),
        },
    })
);

it.effect.each(["checkpoint", "replay", "expired", "shortened", "replaced", "unknown", "delayed"])(
    "an installed action routes a typed result through a composition on cold restart (%s)",
    (mode, { expect }) =>
        Effect.gen(function* () {
            const requests: string[] = [];
            const receipts = new Map<string, { label: string; number: number }>();
            const host = yield* makeHost({
                providers: [
                    adapterProvider("carrier", {
                        version: "1",
                        open: ({ user, definition: ontology }) =>
                            Effect.succeed(
                                makeOntologyBackend({
                                    execute: () => undefined,
                                    ir: ontology,
                                    name: "carrier",
                                    sourceId: "carrier",
                                    executeFunction: () => Effect.die("Unexpected function"),
                                    action: () => ({
                                        supportsIdempotency: true,
                                        apply: ({ id, parameters }) =>
                                            Effect.gen(function* () {
                                                expect(user).toBe("alice");
                                                expect(parameters).toEqual({ id: "order-17" });
                                                requests.push(id);
                                                const result = receipts.get(id) ?? {
                                                    number: 1,
                                                    label: "ticket-1",
                                                };
                                                receipts.set(id, result);
                                                if (mode === "checkpoint" || requests.length > 1)
                                                    return {
                                                        operationId: id,
                                                        outcome: "committed" as const,
                                                        result,
                                                    };

                                                return yield* new BackendError({
                                                    operation: "applyAction",
                                                    kind: "Unavailable",
                                                    retryable: true,
                                                    actionOutcome: "unknown",
                                                    message: "Reply lost after commit",
                                                });
                                            }),
                                    }),
                                })
                            ),
                    }),
                ],
            });
            yield* host.deploy("fulfillment", build(application));
            const binding = yield* host.bind("fulfillment", application.ontology);
            const tables = yield* Memory.make();
            const start = Effect.fnUntraced(function* (cold: boolean) {
                const runtime = yield* makeTestRuntime({
                    ...memoryRuntimeFixture("tasks", "jobs"),
                    tables: Effect.succeed(tables),
                });
                const forward: Extract<ExternalAction, { run: unknown }>["run"] = (
                    _storage,
                    request,
                    beforeSend
                ) =>
                    Effect.gen(function* () {
                        const user = yield* CurrentUser;
                        if (user !== "alice") return yield* Effect.die("Wrong actor");
                        const { backend } = yield* binding.get({ user });
                        if (mode === "delayed" && cold) yield* TestClock.adjust(500);
                        yield* beforeSend;
                        // This installation's invocation is a distinct action, with
                        // a stable id through every retry of the outer operation.
                        return (yield* backend.applyAction({ ...request, id: "forward-" + request.id }))
                            .result;
                    });
                const activation = yield* activateModule(release, {
                    installation: {
                        deployment: "jobs",
                        node: "jobs",
                        instance: "default",
                        installedBy: "installer",
                    },
                    externalActions: {
                        fulfillment: {
                            version: "1",
                            receipts:
                                mode === "unknown"
                                    ? undefined
                                    : {
                                          sourceId: cold && mode === "replaced" ? "replacement" : "carrier",
                                          resultRetentionMs: cold
                                              ? mode === "shortened"
                                                  ? 1000
                                                  : 10_000
                                              : 1500,
                                      },
                            run: forward,
                        },
                        orders: { version: "1", run: forward },
                    },
                }).pipe(Effect.provideService(Runtime, runtime));
                const { backend: owner } = activation;
                // A bounded promise to the durable runner never licenses
                // arbitrary outbox retries or retries of the other action.
                expect(supportsActionRetry(owner, "reserve")).toBe(false);
                expect(owner.externalReceipts?.has("save") ?? false).toBe(false);
                const dashboard = yield* openModuleOutput(activation.outputs, workflowOntology, "alice");
                const state = Effect.map(
                    readObjects(dashboard.backend, objectSubset("WorkflowRun")),
                    (rows) => {
                        return rows.rows[0]?.value.status;
                    }
                );
                yield* runtime.scheduler.start;
                return { owner, state, wake: runtime.scheduler.wake };
            });
            const scope = yield* Scope.fork(yield* Effect.scope);
            const first = yield* Scope.provide(start(false), scope);
            yield* first.owner
                .applyAction({ id: "submit-1", name: "submit", parameters: { id: "order-17" } })
                .pipe(Effect.provideService(CurrentUser, "alice"));
            yield* first.wake;
            yield* TestClock.adjust(100);
            expect(requests).toHaveLength(1);
            expect(yield* first.state).toBe(
                mode === "unknown" ? "uncertain" : mode === "checkpoint" ? "sleeping" : "retrying"
            );
            const { backend } = yield* binding.get({ user: "alice" });
            expect((yield* readObjects(backend, objectSubset("Receipt"))).rows).toHaveLength(0);
            yield* Scope.close(scope, Exit.void);
            yield* TestClock.adjust(mode === "expired" ? 1400 : 1000);
            const next = yield* start(true);
            yield* next.wake;
            yield* TestClock.adjust(100);
            yield* next.wake;
            yield* TestClock.adjust(1000);
            yield* next.wake;
            yield* TestClock.adjust(100);
            const completed = mode === "checkpoint" || mode === "replay";
            expect(requests).toHaveLength(mode === "replay" ? 2 : 1);
            expect(requests[0]).toMatch(/^forward-/);
            if (mode === "replay") expect(requests[1]).toBe(requests[0]);
            expect(receipts.size).toBe(1);
            expect(yield* next.state).toBe(completed ? "completed" : "uncertain");
            expect((yield* readObjects(backend, objectSubset("Receipt"))).rows).toMatchObject(
                !completed ? [] : [{ value: { id: "order-17", ticket: { number: 1, label: "ticket-1" } } }]
            );
        }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
);
