import { it } from "@effect/vitest";
import { BackendError } from "@party-stack/ontology-backend";
import {
    makeOwnedBackend,
    maintainFromStorage,
    type QueryMaintenance,
} from "@party-stack/ontology-backend/owned";
import { CurrentUser } from "@party-stack/ontology-backend/policy";
import { schema as s } from "@party-stack/ontology-spec";
import { and, eq, lte, now } from "@party-stack/ontology-spec/query";
import { Runtime } from "@party-stack/runtime";
import { program as workflow, compileWorkflow } from "@party-stack/workflows";
import { Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { Temporal } from "temporal-polyfill";
import { fixture } from "./fixture.js";
import { activateDeliveries } from "./receivers.js";

const ir = s.ontology({
    id: "maintenance",
    objectTypes: {
        Gate: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), enabled: s.boolean(), at: s.timestamp() },
        }),
    },
});
const approval = (timeoutMs?: number) =>
    workflow({
        ontology: ir,
        parameters: { gate: s.string(), label: s.string() },
        steps: ({ waitFor, parameters, query }) => {
            waitFor(
                query
                    .from({ g: "Gate" })
                    .where(({ g }) => and(eq(g.id, parameters.gate), eq(g.enabled, true), lte(g.at, now())))
                    .select(({ g }) => ({ id: g.id })),
                { timeoutMs }
            );
            return { label: parameters.label };
        },
    });
const setup = Effect.gen(function* () {
    const { open, slot } = yield* fixture();
    const observed: (number | string)[] = [];
    const blocked = new Set<string | number>();
    const start = Effect.fnUntraced(function* (share = false) {
        const runtime = yield* open;
        return yield* Effect.gen(function* () {
            const owner = yield* makeOwnedBackend({ ir, history: { maxCommits: 0 } });
            const { runner } = yield* activateDeliveries({
                owner,
                ir,
                identity: "maintenance",
                functions: {},
                forUser: (user) => {
                    const reduce = maintainFromStorage(owner.storage, { ir });
                    const maintain: QueryMaintenance = (doc, compile) => {
                        const read = reduce(doc, compile);
                        return (changes) =>
                            Effect.suspend(() => {
                                observed.push(user);
                                return read(changes);
                            });
                    };
                    return {
                        backend: owner,
                        maintain,
                        principal: share
                            ? Effect.suspend(() =>
                                  blocked.has(user)
                                      ? Effect.fail(
                                            new BackendError({
                                                kind: "Forbidden",
                                                operation: "test",
                                                retryable: false,
                                                message: "Revoked",
                                            })
                                        )
                                      : Effect.succeed({ projection: { ir, visible: ir, context: { user } } })
                              )
                            : undefined,
                    };
                },
            });
            yield* runtime.scheduler.start;
            const submit = (id: string, user: string | number = "alice", gate = "a", timeoutMs?: number) =>
                runner
                    .start(compileWorkflow(ir, approval(timeoutMs)), { id, parameters: { gate, label: id } })
                    .pipe(Effect.provideService(CurrentUser, user));
            const set = (enabled: boolean, at = 0, id = "a") =>
                owner.storage.transaction((tx) =>
                    tx.put("Gate", { id, enabled, at: Temporal.Instant.fromEpochMilliseconds(at) })
                );
            return { submit, set, wake: runtime.scheduler.wake, state: runner.state };
        }).pipe(Effect.provideService(Runtime, runtime));
    });
    return { start, slot, observed, blocked };
});

it.effect(
    "one physical wait over a hundred independent runs survives restart, invalidation and an exact clock tick",
    ({ expect }) =>
        Effect.gen(function* () {
            const { start, observed, slot } = yield* setup;
            const scope = yield* Scope.fork(yield* Effect.scope);
            const before = yield* Scope.provide(start(), scope);
            const maintenance = slot.at;
            for (let i = 0; i < 100; i++) yield* before.submit("run" + i);
            for (let i = 0; i < 4; i++) yield* before.wake;
            expect(observed).toEqual(["alice"]);
            yield* Scope.close(scope, Exit.void);
            const second = yield* Scope.fork(yield* Effect.scope);
            const { wake, set } = yield* Scope.provide(start(), second);
            yield* set(false);
            yield* wake;
            expect(observed).toHaveLength(2);
            yield* set(true, 500);
            yield* wake;
            expect(observed).toHaveLength(3);
            expect(slot.at).toBe(500);
            yield* TestClock.adjust(500);
            yield* wake;
            // Stop after the finite drain budget. Recovery must observe the
            // match even if the source changes before the next run is claimed.
            yield* set(false);
            yield* Scope.close(second, Exit.void);
            const { state, wake: resume, set: change } = yield* start();
            for (let i = 0; i < 4; i++) yield* resume;
            expect(observed).toHaveLength(4);
            for (let i = 0; i < 100; i++)
                expect(yield* state("run" + i)).toMatchObject({
                    status: "completed",
                    result: { label: "run" + i },
                });
            expect(slot.at).toBe(maintenance);
            yield* change(true);
            expect(slot.at).toBe(maintenance);
        }),
    { timeout: 60_000 }
);

it.effect(
    "a shared query never crosses a principal or an input and a new wait needs new evidence",
    ({ expect }) =>
        Effect.gen(function* () {
            const { start, observed } = yield* setup;
            const { wake, set, state, submit } = yield* start();
            for (const name of [2, "2"]) {
                for (const suffix of ["a", "b"]) {
                    for (let i = 0; i < 2; i++) yield* submit(typeof name + suffix + i, name, suffix);
                }
            }
            yield* wake;
            expect(observed.filter((x) => x === 2)).toHaveLength(2);
            expect(observed.filter((x) => x === "2")).toHaveLength(2);
            yield* set(true);
            yield* wake;
            expect(observed).toHaveLength(6);
            for (const prefix of ["string", "number"]) {
                for (let i = 0; i < 2; i++) {
                    expect((yield* state(prefix + "a" + i))?.status).toBe("completed");
                    expect((yield* state(prefix + "b" + i))?.status).toBe("waiting");
                }
            }
            yield* set(false);
            yield* submit("fresh", 2);
            yield* wake;
            expect((yield* state("fresh"))?.status).toBe("waiting");
            expect(observed).toHaveLength(7);
        })
);

it.effect(
    "timeouts detach just one run, including when the first waiter retires before the rest",
    ({ expect }) =>
        Effect.gen(function* () {
            const { start, observed, slot } = yield* setup;
            const { wake, set, state, submit } = yield* start();
            const maintenance = slot.at;
            yield* submit("first", "alice", "a", 100);
            yield* wake;
            yield* submit("second", "alice", "a", 50);
            yield* submit("third");
            yield* submit("fourth");
            yield* wake;
            expect(observed).toHaveLength(1);
            expect(slot.at).toBe(50);
            yield* TestClock.adjust(50);
            yield* wake;
            expect(yield* state("second")).toMatchObject({ status: "failed", failure: "Timeout" });
            expect(slot.at).toBe(100);
            yield* TestClock.adjust(50);
            yield* wake;
            expect(yield* state("first")).toMatchObject({ status: "failed", failure: "Timeout" });
            expect((yield* state("third"))?.status).toBe("waiting");
            expect(observed).toHaveLength(2);
            yield* set(true);
            yield* wake;
            expect((yield* state("third"))?.status).toBe("completed");
            expect((yield* state("fourth"))?.status).toBe("completed");
            expect(observed).toHaveLength(3);
            expect(slot.at).toBe(maintenance);
        })
);

it.effect(
    "a popular gate bounds the work of each commit and honors matches committed before a follower's timeout",
    ({ expect }) =>
        Effect.gen(function* () {
            const { start, observed } = yield* setup;
            const { wake, submit, set, state } = yield* start();
            const runs = 257;
            for (let i = 0; i < runs; i++) yield* submit("task" + i, "alice", "a", 100);
            for (let i = 0; i < 9; i++) yield* wake;
            expect(observed).toHaveLength(3);
            yield* set(true);
            // Each of the three physical waits commits a match on this wake.
            // The remaining continuations run only once their own timers have passed.
            yield* wake;
            expect(observed).toHaveLength(6);
            yield* TestClock.adjust(200);
            for (let i = 0; i < 9; i++) yield* wake;
            expect(observed).toHaveLength(6);
            for (let i = 0; i < runs; i++) expect((yield* state("task" + i))?.status).toBe("completed");
        }),
    { timeout: 60_000 }
);

it.effect(
    "a caller-independent gate can share a single clock and checkpoint across accounts and restart",
    ({ expect }) =>
        Effect.gen(function* () {
            const { start, observed, slot } = yield* setup;
            const scope = yield* Scope.fork(yield* Effect.scope);
            const before = yield* Scope.provide(start(true), scope);
            for (let i = 0; i < 100; i++) yield* before.submit("task" + i, "account-" + i);
            for (let i = 0; i < 4; i++) yield* before.wake;
            expect(observed).toHaveLength(1);
            yield* Scope.close(scope, Exit.void);
            const { wake, set, state } = yield* start(true);
            yield* set(true, 100);
            yield* wake;
            expect(observed).toHaveLength(2);
            expect(slot.at).toBe(100);
            yield* TestClock.adjust(100);
            for (let i = 0; i < 4; i++) yield* wake;
            expect(observed).toHaveLength(3);
            for (let i = 0; i < 100; i++)
                expect(yield* state("task" + i)).toMatchObject({
                    status: "completed",
                    result: { label: "task" + i },
                });
        }),
    { timeout: 60_000 }
);

it.effect("a matched follower still needs its own admission", ({ expect }) =>
    Effect.gen(function* () {
        const { start, observed, blocked } = yield* setup;
        const { submit, wake, set, state } = yield* start(true);
        yield* submit("first", "alice");
        yield* wake;
        yield* submit("second", "bob");
        yield* wake;
        expect(observed).toEqual(["alice"]);
        blocked.add("bob");
        yield* set(true);
        yield* wake;
        expect(yield* state("first")).toMatchObject({ status: "completed" });
        expect(yield* state("second")).toMatchObject({ status: "failed", failure: "Forbidden" });
    })
);
