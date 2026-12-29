import { it } from "@effect/vitest";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { schema as s } from "@party-stack/ontology-spec";
import { eq, queryBuilder } from "@party-stack/ontology-spec/query";
import { Runtime } from "@party-stack/runtime";
import { Clock, Deferred, Effect, Exit, Fiber, Schema, Scope } from "effect";
import { TestClock } from "effect/testing";
import { backendQuery } from "./backend.js";
import { fixture } from "./fixture.js";
import { takeLocalSubscription } from "./hosting.js";
import { ownedQuery } from "./owned.js";
import { runSubscription } from "./runner.js";
import type { Occurrence } from "./types.js";

const properties = { id: s.string(), at: s.integer(), ready: s.boolean() };
const ir = s.ontology({
    id: "Tasks",
    objectTypes: {
        Task: s.objectType({ primaryKey: "id", properties }),
        Note: s.objectType({ primaryKey: "id", properties: { id: s.string() } }),
    },
    actionTypes: ({ createObject }) => ({
        add: s.actionType({ parameters: properties, program: (args) => [createObject("Task", args)] }),
    }),
});
const ready = queryBuilder<typeof ir.Type>()
    .from({ t: "Task" })
    .where(({ t }) => eq(t.ready, true));

it.effect("schedule invalidation shares the action and storage commit even without replay", ({ expect }) =>
    Effect.gen(function* () {
        const { open, slot } = yield* fixture();
        const runtime = yield* open;
        const backend = yield* makeOwnedBackend({ ir, history: { maxCommits: 0 } }).pipe(
            Effect.provideService(Runtime, runtime)
        );
        const fired: string[] = [];
        yield* runSubscription({
            name: "due",
            query: ownedQuery(backend, ready),
            key: "id",
            at: (row) => row.at,
            run: (row) => Effect.sync(() => fired.push(row.id)),
        }).pipe(Effect.provideService(Runtime, runtime));
        yield* runtime.scheduler.start;
        yield* runtime.scheduler.wake;
        const maintenance = slot.at;
        expect(maintenance).toBeGreaterThan(1000);
        yield* backend.storage.transaction((tx) => tx.put("Note", { id: "unrelated" }));
        expect(slot.at).toBe(maintenance);
        const create = backend.applyAction({
            name: "add",
            id: "stable",
            parameters: { id: "a", at: 400, ready: true },
        });
        slot.fail = true;
        expect((yield* Effect.result(create))._tag).toBe("Failure");
        slot.fail = false;
        expect(yield* backend.storage.read((tx) => tx.get("Task", "a"))).toBeUndefined();
        expect(slot.at).toBe(maintenance);
        yield* create;
        expect(slot.at).toBe(0);
        yield* runtime.scheduler.wake;
        expect(slot.at).toBe(400);
        yield* backend.storage.transaction((tx) => tx.put("Task", { id: "a", at: 200, ready: true }));
        expect(slot.at).toBe(0);
        yield* runtime.scheduler.wake;
        expect(slot.at).toBe(200);
        yield* TestClock.adjust(199);
        yield* runtime.scheduler.wake;
        expect(fired).toEqual([]);
        yield* TestClock.adjust(1);
        yield* runtime.scheduler.wake;
        yield* runtime.scheduler.wake;
        expect(fired).toEqual(["a"]);
        expect(slot.at).toBe(maintenance);
    })
);

it.effect.each(["invalidate", "overflow"])(
    "lost keys on %s rebuild durable membership and subsequent updates stay incremental",
    (reason, { expect }) =>
        Effect.gen(function* () {
            const runtime = yield* (yield* fixture()).open;
            const backend = yield* makeOwnedBackend({ ir }).pipe(Effect.provideService(Runtime, runtime));
            const fired: string[] = [];
            const handle = yield* runSubscription({
                name: "invalidated",
                query: ownedQuery(backend, ready),
                key: "id",
                run: ({ id }) => Effect.sync(() => fired.push(id)),
            }).pipe(Effect.provideService(Runtime, runtime));
            yield* runtime.scheduler.start;
            yield* runtime.scheduler.wake;
            yield* backend.storage.transaction((tx) =>
                Effect.gen(function* () {
                    if (reason === "overflow")
                        for (let i = 0; i < 512; i++)
                            yield* tx.put("Task", { id: String(i), at: 0, ready: false });
                    yield* tx.put("Task", { id: "first", at: 0, ready: true });
                })
            );
            if (reason === "invalidate") yield* handle.invalidate;
            yield* runtime.scheduler.wake;
            expect(fired).toEqual(["first"]);
            yield* backend.storage.transaction((tx) => tx.put("Task", { id: "second", at: 0, ready: true }));
            yield* runtime.scheduler.wake;
            expect(fired).toEqual(["first", "second"]);
        })
);

it.effect("interrupting an observation before delivery releases the recovery delay", ({ expect }) =>
    Effect.gen(function* () {
        const { open, slot } = yield* fixture();
        const runtime = yield* open;
        const reading = yield* Deferred.make<void>();
        const delivered: string[] = [];
        let reads = 0;
        yield* runSubscription({
            name: "pause",
            includeExisting: true,
            query: Effect.gen(function* () {
                if (++reads === 1) {
                    yield* Deferred.succeed(reading, undefined);
                    yield* Effect.never;
                }
                return [{ id: "ready" }];
            }),
            key: "id",
            run: (row) => Effect.sync(() => delivered.push(row.id)),
        }).pipe(Effect.provideService(Runtime, runtime));
        yield* runtime.scheduler.start;
        const wake = yield* runtime.scheduler.wake.pipe(Effect.forkScoped);
        yield* Deferred.await(reading);
        expect(slot.at).toBeGreaterThan(0);
        yield* Fiber.interrupt(wake);
        expect(slot.at).toBe(0);
        yield* runtime.scheduler.wake;
        expect(delivered).toEqual(["ready"]);
        expect(slot.at).toBeNull();
    })
);

it.effect.each(["finish", "interrupt"])(
    "a superseded reader cannot %s a newer observation",
    (mode, { expect }) =>
        Effect.gen(function* () {
            const { open, slot } = yield* fixture();
            const delivered: string[] = [];
            const start = Effect.fnUntraced(function* (id: string) {
                const runtime = yield* open;
                const reading = yield* Deferred.make<void>();
                const resume = yield* Deferred.make<void>();
                yield* runSubscription({
                    name: "shared",
                    includeExisting: true,
                    query: Effect.gen(function* () {
                        yield* Deferred.succeed(reading, undefined);
                        yield* Deferred.await(resume);
                        return [{ id }];
                    }),
                    key: "id",
                    run: (row) => Effect.sync(() => delivered.push(row.id)),
                }).pipe(Effect.provideService(Runtime, runtime));
                yield* runtime.scheduler.start;
                const wake = yield* runtime.scheduler.wake.pipe(Effect.forkScoped);
                yield* Deferred.await(reading);
                return {
                    wake,
                    finish: Deferred.succeed(resume, undefined).pipe(Effect.andThen(Fiber.join(wake))),
                };
            });
            const previous = yield* start("previous");
            const current = yield* start("current");
            const recovery = slot.at;
            expect(recovery).toBeGreaterThan(0);
            if (mode === "finish") yield* previous.finish;
            else yield* Fiber.interrupt(previous.wake);
            expect(delivered).toEqual([]);
            expect(slot.at).toBe(recovery);
            yield* current.finish;
            expect(delivered).toEqual(["current"]);
            expect(slot.at).toBeNull();
        })
);

it.effect("a late acknowledgement cannot recreate membership dropped by a newer owner", ({ expect }) =>
    Effect.gen(function* () {
        const { open, slot } = yield* fixture();
        const first = yield* open;
        const dispatched = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        yield* runSubscription({
            name: "shared",
            includeExisting: true,
            query: Effect.succeed([{ id: "old" }]),
            key: "id",
            run: () => Deferred.succeed(dispatched, undefined).pipe(Effect.andThen(Deferred.await(resume))),
        }).pipe(Effect.provideService(Runtime, first));
        yield* first.scheduler.start;
        const wake = yield* first.scheduler.wake.pipe(Effect.forkScoped);
        yield* Deferred.await(dispatched);
        const second = yield* open;
        const control = yield* runSubscription({
            name: "shared",
            includeExisting: true,
            query: Effect.succeed([] as { id: string }[]),
            key: "id",
            run: () => Effect.die("unexpected dispatch"),
        }).pipe(Effect.provideService(Runtime, second));
        yield* second.scheduler.start;
        yield* second.scheduler.wake;
        expect(yield* control.state("old")).toBeUndefined();
        yield* Deferred.succeed(resume, undefined);
        yield* Fiber.join(wake);
        expect(yield* control.state("old")).toBeUndefined();
        expect(slot.at).toBeNull();
    })
);

it.effect("a lost acknowledgement replays the same invocation after reopening both owners", ({ expect }) =>
    Effect.gen(function* () {
        const { open, slot } = yield* fixture();
        const runs: Occurrence[] = [];
        const receiver = new Set<string>();
        const accepted = yield* Deferred.make<void>();
        const boot = Effect.gen(function* () {
            const runtime = yield* open;
            const handle = yield* runSubscription({
                name: "deliver",
                includeExisting: true,
                query: Effect.succeed([{ id: "item", revision: 3 }]),
                key: (row) => row.id,
                revision: (row) => String(row.revision),
                run: (_, occurrence) =>
                    Effect.gen(function* () {
                        runs.push(occurrence);
                        receiver.add(occurrence.id);
                        if (runs.length === 1) {
                            yield* Deferred.succeed(accepted, undefined);
                            yield* Effect.never;
                        }
                    }),
            }).pipe(Effect.provideService(Runtime, runtime));
            yield* runtime.scheduler.start;
            return { handle, scheduler: runtime.scheduler };
        });
        const first = yield* Scope.fork(yield* Effect.scope);
        const owner = yield* boot.pipe(Scope.provide(first));
        const dispatch = yield* owner.scheduler.wake.pipe(Effect.forkIn(first));
        yield* Deferred.await(accepted);
        expect(slot.at).toBeGreaterThan(0);
        expect(yield* owner.handle.state("item")).toMatchObject({ status: "running", attempt: 1 });
        yield* Scope.close(first, Exit.void);
        expect(Exit.isFailure(yield* Fiber.await(dispatch))).toBe(true);
        expect(slot.at).toBeGreaterThan(0);
        const second = yield* boot;
        yield* second.scheduler.wake;
        yield* second.handle.invalidate;
        yield* second.scheduler.wake;
        expect(runs).toHaveLength(2);
        expect(runs[1]).toEqual({ ...runs[0], attempt: 2 });
        expect(receiver.size).toBe(1);
        expect(yield* second.handle.state("item")).toMatchObject({ status: "completed" });
        expect(slot.at).toBeNull();
    })
);

it.effect("retry backoff survives restart and a terminal rejection requires explicit retry", ({ expect }) =>
    Effect.gen(function* () {
        const { open, slot } = yield* fixture();
        const calls: Occurrence[] = [];
        const boot = Effect.gen(function* () {
            const runtime = yield* open;
            const handle = yield* runSubscription({
                name: "retry",
                includeExisting: true,
                query: Effect.succeed(["one"]),
                key: (s) => s,
                run: (_, occurrence) =>
                    Effect.gen(function* () {
                        calls.push(occurrence);
                        if (occurrence.attempt < 3) return yield* Effect.fail(occurrence.attempt);
                    }),
                retryable: (e) => e === 1,
            }).pipe(Effect.provideService(Runtime, runtime));
            yield* runtime.scheduler.start;
            yield* runtime.scheduler.wake;
            return { handle, scheduler: runtime.scheduler };
        });
        yield* Effect.scoped(boot);
        expect(slot.at).toBe(1000);
        yield* TestClock.adjust(999);
        const owner = yield* boot;
        expect(slot.at).toBe(1000);
        expect(calls).toHaveLength(1);
        yield* TestClock.adjust(1);
        yield* owner.scheduler.wake;
        expect(yield* owner.handle.state("one")).toMatchObject({ status: "failed", attempt: 2 });
        expect(slot.at).toBeNull();
        yield* owner.handle.invalidate;
        yield* owner.scheduler.wake;
        expect(calls).toHaveLength(2);
        expect(yield* owner.handle.retry("one")).toBe(true);
        yield* owner.scheduler.wake;
        expect(new Set(calls.map((r) => r.id)).size).toBe(1);
        expect(calls.map((r) => r.attempt)).toEqual([1, 2, 3]);
        expect(yield* owner.handle.retry("one")).toBe(false);
    })
);

it.effect(
    "changes arriving during a slow read cannot strand new work or starve an existing row",
    ({ expect }) =>
        Effect.gen(function* () {
            const { open, slot } = yield* fixture();
            const runtime = yield* open;
            const fired: string[] = [];
            let rows = ["first"];
            const handle = yield* runSubscription({
                name: "progress",
                includeExisting: true,
                query: Effect.gen(function* () {
                    const snapshot = rows;
                    yield* Effect.sleep(20);
                    return snapshot;
                }),
                key: (key) => key,
                run: (key) => Effect.sync(() => fired.push(key)),
            }).pipe(Effect.provideService(Runtime, runtime));
            yield* runtime.scheduler.start;
            const churn = yield* Effect.forever(
                Effect.sleep(4).pipe(
                    Effect.andThen(
                        Effect.sync(() => {
                            rows = ["first", "second"];
                        })
                    ),
                    Effect.andThen(handle.invalidate)
                )
            ).pipe(Effect.forkScoped);
            const wake = yield* Effect.forever(
                runtime.scheduler.wake.pipe(Effect.andThen(Effect.sleep(1)))
            ).pipe(Effect.forkScoped);
            yield* TestClock.adjust(75);
            expect(fired).toEqual(["first", "second"]);
            expect(slot.at).toBe(0);
            yield* Fiber.interrupt(churn);
            yield* TestClock.adjust(50);
            yield* Fiber.interrupt(wake);
            expect(slot.at).toBeNull();
        })
);

it.effect.prop(
    "bounded delivery agrees with a fresh keyed snapshot across exits, changes and re-entry",
    [
        Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 15 }))).check(
            Schema.isMaxLength(14)
        ),
    ],
    ([states], { expect }) =>
        Effect.gen(function* () {
            const { open } = yield* fixture();
            const runtime = yield* open;
            let rows: { id: string; version: string }[] = [];
            const actual: string[] = [];
            const handle = yield* runSubscription({
                name: "rows",
                batchSize: 1,
                query: Effect.sync(() => rows),
                key: (row) => row.id,
                revision: (row) => row.version,
                run: (row) => Effect.sync(() => actual.push(row.id + row.version)),
            }).pipe(Effect.provideService(Runtime, runtime));
            yield* runtime.scheduler.start;
            const expected: string[] = [];
            for (const state of states) {
                const previous = rows;
                rows = ["a", "b"].flatMap((id, i) =>
                    state & (1 << i) ? [{ id, version: String((state >> (2 + i)) & 1) }] : []
                );
                for (const row of rows)
                    if (!previous.some((p) => p.id === row.id && p.version === row.version))
                        expected.push(row.id + row.version);
                yield* handle.invalidate;
                for (let i = 0; i < 3; i++) {
                    const before = actual.length;
                    yield* runtime.scheduler.wake;
                    expect(actual.length - before).toBeLessThanOrEqual(1);
                }
                expect(actual).toEqual(expected);
                yield* TestClock.adjust(1);
            }
            expect(yield* Clock.currentTimeMillis).toBe(states.length);
        })
);

it.effect.prop(
    "targeted deadlines and a ranked window match independent snapshots after each transaction",
    [
        Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 63 }))).check(
            Schema.isMaxLength(15)
        ),
    ],
    ([input], { expect }) =>
        Effect.gen(function* () {
            const runtime = yield* (yield* fixture()).open;
            const backend = yield* makeOwnedBackend({ ir, history: { maxCommits: 0 } }).pipe(
                Effect.provideService(Runtime, runtime)
            );
            const typed = ready.select(({ t }) => ({ name: t.id, time: t.at }));
            const first = ready
                .orderBy(({ t }) => t.at)
                .orderBy(({ t }) => t.id)
                .limit(1);
            const fired: string[] = [];
            const head: string[] = [];
            const indexed = yield* runSubscription({
                name: "all",
                query: ownedQuery(backend, typed),
                key: "name",
                at: (row) => row.time,
                revision: (row) => String(row.time),
                run: (row) => Effect.sync(() => fired.push(row.name + "@" + row.time)),
            }).pipe(Effect.provideService(Runtime, runtime));
            yield* runSubscription({
                name: "first",
                query: ownedQuery(backend, first),
                key: "id",
                run: (row) => Effect.sync(() => head.push(row.id)),
            }).pipe(Effect.provideService(Runtime, runtime));
            yield* runtime.scheduler.start;
            yield* runtime.scheduler.wake;
            const current = new Map<string, number>();
            const dispatched = new Map<string, number>();
            const expected: string[] = [];
            let previous: string | undefined;
            const heads: string[] = [];
            const keys = ["a", "b", "c", "d"];
            for (const step of [4, 5, 6, 0, ...input]) {
                const id = keys[step % 4]!;
                const at = Math.floor(step / 8);
                const enabled = (step & 4) !== 0;
                if (enabled) current.set(id, at);
                else current.delete(id);
                if (!enabled || dispatched.get(id) !== at) dispatched.delete(id);
                yield* backend.storage.transaction((tx) =>
                    step % 8 === 0 ? tx.delete("Task", id) : tx.put("Task", { id, at, ready: enabled })
                );
                yield* TestClock.adjust(1);
                yield* runtime.scheduler.wake;
                const now = yield* Clock.currentTimeMillis;
                for (const [key, time] of current)
                    if (time <= now && !dispatched.has(key)) {
                        dispatched.set(key, time);
                        expected.push(key + "@" + time);
                    }
                const key = keys
                    .filter((k) => current.has(k))
                    .sort((a, b) => current.get(a)! - current.get(b)!)[0];
                if (key && previous !== key) heads.push(key);
                previous = key;
                expect(head).toEqual(heads);
                expect([...fired].sort()).toEqual([...expected].sort());
                for (const k of keys) expect((yield* indexed.state(k))?.at).toBe(current.get(k));
            }
        }),
    15000
);

it.effect(
    "a write arriving during dispatch survives the acknowledgement of the previous keys",
    ({ expect }) =>
        Effect.gen(function* () {
            const runtime = yield* (yield* fixture()).open;
            const backend = yield* makeOwnedBackend({ ir, history: { maxCommits: 0 } }).pipe(
                Effect.provideService(Runtime, runtime)
            );
            const put = (id: string) =>
                backend.storage.transaction((tx) => tx.put("Task", { id, ready: true, at: 0 }));
            const fired: string[] = [];
            yield* runSubscription({
                name: "chain",
                query: ownedQuery(backend, ready),
                key: "id",
                run: (row) =>
                    Effect.gen(function* () {
                        fired.push(row.id);
                        if (row.id === "a") yield* put("b");
                    }),
            }).pipe(Effect.provideService(Runtime, runtime));
            yield* runtime.scheduler.start;
            yield* runtime.scheduler.wake;
            yield* put("a");
            yield* runtime.scheduler.wake;
            yield* runtime.scheduler.wake;
            expect(fired).toEqual(["a", "b"]);
        })
);

it.effect(
    "a remote source with no pushes wakes a second runtime and a committed action survives a lost reply",
    ({ expect }) =>
        Effect.gen(function* () {
            const authority = yield* (yield* fixture()).open;
            const owner = yield* makeOwnedBackend({ ir }).pipe(Effect.provideService(Runtime, authority));
            const { open, slot } = yield* fixture();
            const committed = yield* Deferred.make<void>();
            const calls: Occurrence[] = [];
            const boot = Effect.gen(function* () {
                const clock = yield* open;
                const handle = yield* runSubscription({
                    name: "copy",
                    query: backendQuery(
                        { ...owner, watch: undefined, changes: undefined, liveQuery: undefined },
                        ir,
                        ready,
                        { recheckMs: 500 }
                    ),
                    key: "id",
                    run: (row, attempt) =>
                        Effect.gen(function* () {
                            calls.push(attempt);
                            yield* owner.applyAction({
                                id: attempt.id,
                                name: "add",
                                parameters: { id: "copy-" + row.id, ready: false, at: row.at },
                            });
                            if (calls.length === 1) {
                                yield* Deferred.succeed(committed, undefined);
                                yield* Effect.never;
                            }
                        }),
                }).pipe(Effect.provideService(Runtime, clock));
                yield* clock.scheduler.start;
                return { handle, wake: clock.scheduler.wake };
            });
            const first = yield* Scope.fork(yield* Effect.scope);
            const startup = yield* boot.pipe(Scope.provide(first));
            yield* startup.wake;
            expect(slot.at).toBe(500);
            yield* owner.storage.transaction((tx) => tx.put("Task", { id: "task", at: 10, ready: true }));
            yield* TestClock.adjust(499);
            yield* startup.wake;
            expect(calls).toEqual([]);
            yield* TestClock.adjust(1);
            const pending = yield* startup.wake.pipe(Effect.forkIn(first));
            yield* Deferred.await(committed);
            expect((yield* owner.storage.read((tx) => tx.get("Task", "copy-task")))?.at).toBe(10);
            yield* Scope.close(first, Exit.void);
            expect(Exit.isFailure(yield* Fiber.await(pending))).toBe(true);
            const replacement = yield* boot;
            yield* replacement.wake;
            expect(calls).toEqual([calls[0], { ...calls[0], attempt: 2 }]);
            expect(yield* replacement.handle.state("task")).toMatchObject({
                status: "completed",
                attempt: 2,
            });
            yield* TestClock.adjust(500);
            yield* replacement.wake;
            expect(calls).toHaveLength(2);
        })
);

it.effect("a cheap version check wakes an idle authority before the unconditional alarm", ({ expect }) =>
    Effect.gen(function* () {
        const owner = yield* makeOwnedBackend({ ir }).pipe(
            Effect.provideService(Runtime, yield* (yield* fixture()).open)
        );
        const { open, slot } = yield* fixture();
        const consumer = yield* open;
        let current = "first";
        let checks = 0;
        const fires: string[] = [];
        const provider = {
            ...owner,
            watch: undefined,
            changes: undefined,
            liveQuery: undefined,
            check: () => ({
                intervalMs: 100,
                version: Effect.sync(() => {
                    checks++;
                    return current;
                }),
            }),
        };
        yield* runSubscription({
            name: "fast",
            query: backendQuery(provider, ir, ready, { recheckMs: 10_000 }),
            key: "id",
            run: (row) => Effect.sync(() => fires.push(row.id)),
        }).pipe(Effect.provideService(Runtime, consumer));
        yield* consumer.scheduler.start;
        yield* TestClock.adjust(1);
        yield* consumer.scheduler.wake;
        expect(slot.at).toBe(10_001);
        yield* owner.storage.transaction((tx) => tx.put("Task", { id: "t", at: 0, ready: true }));
        yield* TestClock.adjust(101);
        yield* consumer.scheduler.wake;
        expect(fires).toEqual([]);
        current = "second";
        yield* TestClock.adjust(101);
        expect(checks).toBeGreaterThan(2);
        expect(slot.at).toBe(0);
        yield* consumer.scheduler.wake;
        expect(fires).toEqual(["t"]);
    })
);

it.effect("a failed installation releases its observer before retrying in the same host", ({ expect }) =>
    Effect.gen(function* () {
        const { open, slot } = yield* fixture();
        const runtime = yield* open;
        yield* runtime.scheduler.start;
        let openObservers = 0;
        const install = runSubscription({
            name: "observe",
            query: {
                read: Effect.succeed({ rows: ["item"] }),
                observe: () =>
                    Effect.acquireRelease(
                        Effect.sync(() => {
                            openObservers++;
                        }),
                        () =>
                            Effect.sync(() => {
                                openObservers--;
                            })
                    ),
            },
            key: (item) => item,
            run: () => Effect.void,
        }).pipe(Effect.provideService(Runtime, runtime));
        slot.fail = true;
        expect((yield* Effect.result(install))._tag).toBe("Failure");
        expect(openObservers).toBe(0);
        slot.fail = false;
        const live = yield* Scope.fork(yield* Effect.scope);
        const { state } = yield* install.pipe(Scope.provide(live));
        expect(openObservers).toBe(1);
        expect((yield* Effect.result(install))._tag).toBe("Failure");
        expect(openObservers).toBe(1);
        yield* runtime.scheduler.wake;
        expect(yield* state("item")).toBeUndefined();
        yield* Scope.close(live, Exit.void);
        expect(openObservers).toBe(0);
    })
);

it.effect(
    "activation suppresses existing matches and starts observing before the scheduler runs",
    ({ expect }) =>
        Effect.gen(function* () {
            const { open } = yield* fixture();
            const runtime = yield* open;
            const backend = yield* makeOwnedBackend({ ir }).pipe(Effect.provideService(Runtime, runtime));
            const put = (id: string, ready = true, at = 0) =>
                backend.storage.transaction((tx) => tx.put("Task", { id, ready, at }));
            yield* put("old");
            yield* put("returning");
            const fired: string[] = [];
            const handle = yield* runSubscription({
                name: "activate",
                query: ownedQuery(backend, ready),
                key: "id",
                revision: (row) => String(row.at),
                run: (row) => Effect.sync(() => fired.push(row.id)),
            }).pipe(Effect.provideService(Runtime, runtime));
            expect(yield* handle.state("old")).toBeUndefined();
            expect(yield* handle.retry("old")).toBe(false);
            yield* put("new");
            yield* put("old");
            yield* runtime.scheduler.start;
            yield* runtime.scheduler.wake;
            expect(fired).toEqual(["new"]);
            yield* put("returning", false);
            yield* runtime.scheduler.wake;
            yield* put("returning");
            yield* runtime.scheduler.wake;
            yield* put("old", true, 1);
            yield* runtime.scheduler.wake;
            yield* handle.invalidate;
            yield* runtime.scheduler.wake;
            expect(fired).toEqual(["new", "returning", "old"]);
        })
);

it.effect.each([false, true])(
    "the baseline survives restarts and a changed revision starts one occurrence (empty %s)",
    (empty, { expect }) =>
        Effect.gen(function* () {
            const { open } = yield* fixture();
            const delivered: string[] = [];
            const rows = empty ? [] : [{ id: "old", revision: "1" }];
            const boot = Effect.scoped(
                Effect.gen(function* () {
                    const runtime = yield* open;
                    yield* runSubscription({
                        name: "baseline",
                        query: Effect.sync(() => rows),
                        key: "id",
                        revision: (row) => row.revision,
                        run: (row) => Effect.sync(() => delivered.push(row.id + row.revision)),
                    }).pipe(Effect.provideService(Runtime, runtime));
                    yield* runtime.scheduler.start;
                    yield* runtime.scheduler.wake;
                })
            );
            yield* boot;
            expect(delivered).toEqual([]);
            rows.push({ id: "new", revision: "1" });
            yield* boot;
            yield* boot;
            expect(delivered).toEqual(["new1"]);
            rows[0]!.revision = "2";
            yield* boot;
            yield* boot;
            expect(delivered).toEqual(["new1", empty ? "new2" : "old2"]);
        })
);

it.effect(
    "a failed baseline with an in-flight invalidation cannot turn a retry into a backfill",
    ({ expect }) =>
        Effect.gen(function* () {
            const { open, slot } = yield* fixture();
            const runtime = yield* open;
            yield* runtime.scheduler.start;
            const fired: string[] = [];
            let fail = true;
            let rows = ["baseline"];
            let notify = Effect.void as Effect.Effect<void, unknown>;
            const install = runSubscription({
                name: "failed baseline",
                query: {
                    observe: (invalidate) =>
                        Effect.sync(() => {
                            notify = invalidate;
                        }),
                    read: Effect.gen(function* () {
                        const snapshot = rows;
                        if (fail) {
                            yield* notify;
                            return yield* Effect.fail("offline");
                        }
                        if (rows.length === 1) {
                            rows = [...rows, "late"];
                            yield* notify;
                            yield* runtime.scheduler.wake;
                            expect(fired).toEqual([]);
                        }
                        return { rows: snapshot };
                    }),
                },
                key: (row) => row,
                run: (row) => Effect.sync(() => fired.push(row)),
            }).pipe(Effect.provideService(Runtime, runtime));
            expect((yield* Effect.result(install))._tag).toBe("Failure");
            expect(slot.at).toBeNull();
            fail = false;
            const handle = yield* install;
            expect(slot.at).toBe(0);
            yield* runtime.scheduler.wake;
            expect(fired).toEqual(["late"]);
            expect(yield* handle.state("baseline")).toBeUndefined();
            expect(slot.at).toBeNull();
        })
);

it.effect("one wake shares its budget across revisions caused by the subscription itself", ({ expect }) =>
    Effect.gen(function* () {
        const { open, slot } = yield* fixture();
        const runtime = yield* open;
        const backend = yield* makeOwnedBackend({ ir }).pipe(Effect.provideService(Runtime, runtime));
        const replace = (at: number) =>
            backend.storage.transaction((tx) => tx.put("Task", { id: "chain", ready: true, at }));
        const seen: number[] = [];
        yield* runSubscription({
            name: "chain",
            query: ownedQuery(backend, ready),
            key: "id",
            revision: (row) => String(row.at),
            batchSize: 3,
            run: (row) =>
                Effect.gen(function* () {
                    seen.push(row.at);
                    if (row.at < 6) yield* replace(row.at + 1);
                }),
        }).pipe(Effect.provideService(Runtime, runtime));
        yield* runtime.scheduler.start;
        yield* replace(0);
        yield* runtime.scheduler.wake;
        expect(seen).toEqual([0, 1, 2]);
        expect(slot.at).toBe(0);
        yield* runtime.scheduler.wake;
        expect(seen).toEqual([0, 1, 2, 3, 4, 5]);
        yield* runtime.scheduler.wake;
        expect(seen).toEqual([0, 1, 2, 3, 4, 5, 6]);
        expect(slot.at).not.toBe(0);
    })
);

it.effect(
    "bounded delivery makes progress through fresh writes while a slow action is still running",
    ({ expect }) =>
        Effect.gen(function* () {
            const runtime = yield* (yield* fixture()).open;
            const owner = yield* makeOwnedBackend({ ir }).pipe(Effect.provideService(Runtime, runtime));
            const fired: string[] = [];
            let active = 0,
                peak = 0;
            const action = yield* runSubscription({
                name: "independent",
                query: ownedQuery(owner, ready),
                key: "id",
                batchSize: 8,
                concurrency: 3,
                run: ({ id }) =>
                    Effect.gen(function* () {
                        peak = Math.max(peak, ++active);
                        yield* Effect.sleep(id === "0" ? 500 : 10);
                        fired.push(id);
                        active--;
                    }),
            }).pipe(Effect.provideService(Runtime, runtime));
            const put = (id: string, at: number) =>
                owner.storage.transaction((tx) => tx.put("Task", { id, at, ready: true }));
            yield* runtime.scheduler.start;
            for (let i = 0; i < 12; i++) yield* put(String(i), 0);
            const delivery = yield* runtime.scheduler.wake.pipe(Effect.forkScoped);
            for (let i = 1; i <= 10; i++) {
                yield* TestClock.adjust(10);
                yield* put("0", i);
            }
            expect(peak).toBe(3);
            expect(active).toBe(1);
            expect(fired).toHaveLength(7);
            expect(yield* action.state("0")).toMatchObject({ status: "running" });
            expect(yield* action.state("1")).toMatchObject({ status: "completed" });
            yield* TestClock.adjust(400);
            yield* Fiber.join(delivery);
            expect(fired).toHaveLength(8);
            const more = yield* runtime.scheduler.wake.pipe(Effect.forkScoped);
            yield* TestClock.adjust(30);
            yield* Fiber.join(more);
            expect(new Set(fired)).toEqual(new Set(Array.from({ length: 12 }, (_, i) => String(i))));
            expect(fired).toHaveLength(12);
        })
);

it.effect("a local subscription can only be transferred together with a successful write", ({ expect }) =>
    Effect.gen(function* () {
        const { open } = yield* fixture();
        const { tables } = yield* Effect.scoped(
            Effect.gen(function* () {
                const runtime = yield* open;
                const owner = yield* makeOwnedBackend({ ir }).pipe(Effect.provideService(Runtime, runtime));
                yield* owner.storage.transaction((tx) => tx.put("Task", { id: "one", at: 100, ready: true }));
                yield* runSubscription({
                    name: "legacy",
                    query: ownedQuery(owner, ready),
                    key: "id",
                    at: (row) => row.at,
                    run: () => Effect.die("too early"),
                    includeExisting: true,
                }).pipe(Effect.provideService(Runtime, runtime));
                yield* runtime.scheduler.start;
                yield* runtime.scheduler.wake;
                return runtime;
            })
        );
        const take = takeLocalSubscription(tables, "legacy");
        expect(yield* Effect.flip(take)).toMatchObject({ _tag: "RuntimeError" });
        const aborted = yield* Effect.flip(
            tables.transaction(() =>
                Effect.gen(function* () {
                    const states = yield* take;
                    expect(states.get("one")).toMatchObject({ at: 100 });
                    return yield* Effect.fail("rollback");
                })
            )
        );
        expect(aborted).toBe("rollback");
        const transferred = yield* tables.transaction(() => take);
        expect(transferred.get("one")).toMatchObject({ at: 100 });
        expect((yield* tables.transaction(() => take)).size).toBe(0);
    })
);
