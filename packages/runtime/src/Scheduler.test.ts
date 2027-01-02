import { makeOntologyStorage, makeStorageModel } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Table, transactionMode, type TablesService } from "@party-stack/ontology-storage/tables";
import { Context, Clock, Deferred, Effect, Exit, Fiber, Scope } from "effect";
import { TestClock } from "effect/testing";
import { expect, test } from "vite-plus/test";
import { MemoryBlobBytesStore } from "./memory/MemoryBlobBytesStore.js";
import { Runtime, RuntimeError } from "./Runtime.js";
import { RuntimePartition } from "./RuntimePartition.js";
import { Scheduler } from "./Scheduler.js";
import type { MakeAlarm } from "./Alarm.js";

const make = (tables: TablesService, alarm?: MakeAlarm) =>
    Runtime.make({ tables, blobBytes: new MemoryBlobBytesStore(), alarm }).pipe(
        Effect.provideService(RuntimePartition, { owner: "test", namespace: "scheduler" })
    );

// Model a native alarm. The deadline outlives the host that installed the callback.
const platform = () => {
    let wake: Effect.Effect<void, RuntimeError> | undefined;
    const state = { at: null as number | null, fail: false, binds: 0, writes: 0 };
    const bind: MakeAlarm = (callback) =>
        Effect.acquireRelease(
            Effect.sync(() => {
                if (wake) throw new Error("Two alarm owners");
                wake = callback;
                state.binds++;
                return {
                    guarantee: "at-least-once" as const,
                    get: Effect.sync(() => state.at),
                    set: (at: number | null) =>
                        Effect.gen(function* () {
                            if (state.at === at) return;
                            if (state.fail)
                                return yield* new RuntimeError({ operation: "alarm.set", cause: "offline" });
                            state.at = at;
                            state.writes++;
                        }),
                };
            }),
            () =>
                Effect.sync(() => {
                    wake = undefined;
                })
        );
    const fire = Effect.suspend(() => {
        if (!wake) return Effect.die("No owner");
        state.at = null;
        return wake;
    });
    return { state, bind, fire };
};
const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));
const advance = (ms: number) => TestClock.adjust(ms).pipe(Effect.andThen(settle));
const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
    Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(TestClock.layer())));

const pending = Table.make<number>({ name: "expiry" });
const read = (tables: TablesService) => tables.get(pending, "item").pipe(Effect.map((at) => at ?? null));

test("a failed native alarm binding fails startup without falling back to a process timer", () =>
    run(
        Effect.gen(function* () {
            const failure = new RuntimeError({ operation: "alarm.bind", cause: "offline" });
            const { scheduler } = yield* make(yield* Memory.make(), () => Effect.fail(failure));
            expect(yield* Effect.result(scheduler.start)).toMatchObject({ _tag: "Failure", failure });
        })
    ));

test("external wakes require successful startup and a live host", () =>
    run(
        Effect.gen(function* () {
            const { bind, state } = platform();
            let runs = 0;
            const wake = yield* Effect.scoped(
                Effect.gen(function* () {
                    const { scheduler } = yield* make(yield* Memory.make(), bind);
                    yield* scheduler.register("due", {
                        next: Effect.sync(() => (runs ? 100 : 0)),
                        runDue: Effect.sync(() => {
                            runs++;
                        }),
                    });
                    expect((yield* Effect.result(scheduler.wake))._tag).toBe("Failure");
                    state.fail = true;
                    expect((yield* Effect.result(scheduler.start))._tag).toBe("Failure");
                    expect((yield* Effect.result(scheduler.wake))._tag).toBe("Failure");
                    expect(runs).toBe(0);
                    state.fail = false;
                    yield* scheduler.start;
                    yield* scheduler.wake;
                    expect(runs).toBe(1);
                    expect(state.at).toBe(100);
                    return scheduler.wake;
                })
            );
            expect((yield* Effect.result(wake))._tag).toBe("Failure");
            expect(state.at).toBe(100);
        })
    ));

test("a host binds once and reconstructs overdue work solely from the source after eviction", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const { state, bind, fire } = platform();
            const install = Effect.gen(function* () {
                const { scheduler } = yield* make(tables, bind);
                yield* scheduler.register("expiry", {
                    next: read(tables),
                    runDue: tables.delete(pending, "item"),
                });
                return scheduler;
            });
            yield* tables.put(pending, "item", 100);
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const scheduler = yield* install;
                    expect(state.binds).toBe(0);
                    state.fail = true;
                    expect((yield* Effect.result(scheduler.start))._tag).toBe("Failure");
                    state.fail = false;
                    yield* scheduler.start;
                    yield* scheduler.start;
                    expect(state.binds).toBe(1);
                    expect(state.writes).toBe(1);
                })
            );
            expect(state.at).toBe(100);
            yield* advance(200);
            const scheduler = yield* install;
            yield* scheduler.start;
            expect(state.writes).toBe(1);
            yield* fire;
            expect(yield* read(tables)).toBeNull();
            expect(state.at).toBeNull();
        })
    ));

test("registration is scoped, rejects duplicates, and allows a new owner after release", () =>
    run(
        Effect.gen(function* () {
            const { bind, state, fire } = platform();
            const runtime = yield* make(yield* Memory.make(), bind);
            const scheduler = yield* Effect.service(Scheduler).pipe(
                Effect.provide(Scheduler.layer),
                Effect.provideService(Runtime, runtime)
            );
            expect(scheduler).toBe(runtime.scheduler);
            yield* scheduler.start;
            let calls = 0;
            const source = {
                next: Effect.succeed(10),
                runDue: Effect.sync(() => {
                    calls++;
                }),
            };
            yield* Effect.scoped(
                Effect.gen(function* () {
                    yield* scheduler.register("one", source);
                    expect(state.at).toBe(10);
                    expect((yield* Effect.result(scheduler.register("one", source)))._tag).toBe("Failure");
                })
            );
            yield* advance(11);
            yield* fire;
            expect(calls).toBe(0);
            yield* scheduler.register("one", { ...source, next: Effect.sync(() => (calls ? null : 10)) });
            yield* fire;
            expect(calls).toBe(1);
            expect(state.at).toBeNull();
        })
    ));

test("refresh sees only committed ontology edits, coalesces inside a transaction and ignores rollback", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const { state, bind } = platform();
            const { scheduler } = yield* make(tables, bind);
            const model = yield* makeStorageModel({
                namespace: "expiry",
                ir: {
                    types: [],
                    functions: [],
                    linkTypes: [],
                    actionTypes: [],
                    objectTypes: [
                        {
                            name: "Item",
                            displayName: "Item",
                            pluralDisplayName: "Items",
                            primaryKey: "id",
                            properties: [
                                { name: "id", displayName: "ID", type: { kind: "string", value: {} } },
                                { name: "at", displayName: "Expiry", type: { kind: "double", value: {} } },
                            ],
                        },
                    ],
                },
            });
            const storage = makeOntologyStorage(model, tables);
            const items = model.objects.Item!;
            let reads = 0;
            yield* scheduler.register("expiry", {
                next: Effect.gen(function* () {
                    reads++;
                    const item = yield* storage.get(items, "item");
                    return item ? Number(item.at) : null;
                }),
                runDue: Effect.void,
            });
            yield* scheduler.start;
            const edit = (at: number) =>
                storage.put(items, { id: "item", at }).pipe(Effect.andThen(scheduler.refresh));
            yield* storage.withTransaction(
                Effect.gen(function* () {
                    yield* edit(500);
                    yield* edit(300);
                    expect(state.at).toBeNull();
                })
            );
            expect(reads).toBe(2);
            expect(state.at).toBe(300);
            expect(
                yield* Effect.flip(
                    storage.withTransaction(edit(50).pipe(Effect.andThen(Effect.fail("abort"))))
                )
            ).toBe("abort");
            expect(reads).toBe(2);
            const staged = yield* Deferred.make<void>();
            const fiber = yield* Effect.forkChild(
                storage.withTransaction(
                    edit(10).pipe(
                        Effect.andThen(Deferred.succeed(staged, undefined)),
                        Effect.andThen(Effect.never)
                    )
                )
            );
            yield* Deferred.await(staged);
            yield* Fiber.interrupt(fiber);
            yield* scheduler.refresh;
            expect(state.at).toBe(300);
            expect(state.writes).toBe(1);
            yield* edit(30);
            expect(state.at).toBe(30);
            yield* edit(600);
            expect(state.at).toBe(600);
            yield* storage.delete(items, "item");
            yield* scheduler.refresh;
            expect(state.at).toBeNull();
        })
    ));

test("refresh outside a write retries an outage without replaying committed work", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const { state, bind } = platform();
            const { scheduler } = yield* make(tables, bind);
            yield* scheduler.register("expiry", { next: read(tables), runDue: Effect.void });
            yield* scheduler.start;
            state.fail = true;
            yield* tables.put(pending, "item", 5000);
            yield* scheduler.refresh;
            expect(state.at).toBeNull();
            expect(yield* read(tables)).toBe(5000);
            state.fail = false;
            yield* advance(1000);
            expect(state.at).toBe(5000);
            expect(state.writes).toBe(1);
        })
    ));

test("a callback can refresh during dispatch and postpone a sibling, even with concurrent wakes", () =>
    run(
        Effect.gen(function* () {
            const { fire, state, bind } = platform();
            const { scheduler } = yield* make(yield* Memory.make(), bind);
            const started = yield* Deferred.make<void>();
            const finish = yield* Deferred.make<void>();
            let first: number | null = 10;
            let second: number | null = 10;
            let calls = 0;
            yield* scheduler.register("first", {
                next: Effect.sync(() => first),
                runDue: Effect.gen(function* () {
                    calls++;
                    yield* Deferred.succeed(started, undefined);
                    yield* Deferred.await(finish);
                    first = null;
                    second = 40;
                    yield* scheduler.refresh;
                }),
            });
            yield* scheduler.register("second", {
                next: Effect.sync(() => second),
                runDue: Effect.sync(() => {
                    second = null;
                    calls++;
                }),
            });
            yield* scheduler.start;
            yield* advance(20);
            const one = yield* Effect.forkChild(fire);
            yield* Deferred.await(started);
            const two = yield* Effect.forkChild(scheduler.wake);
            yield* settle;
            yield* Deferred.succeed(finish, undefined);
            yield* Fiber.join(one);
            yield* Fiber.join(two);
            expect(calls).toBe(1);
            expect(state.at).toBe(40);
            yield* advance(20);
            yield* fire;
            expect(calls).toBe(2);
            expect(state.at).toBeNull();
        })
    ));

test("process alarm advances healthy deadlines while peers fail and recover", () =>
    run(
        Effect.gen(function* () {
            const { scheduler } = yield* make(yield* Memory.make());
            let fail = true;
            let reads = 0;
            let attempts = 0;
            let recovered = 0;
            let healthy = 0;
            yield* scheduler.register("invalid", {
                next: Effect.sync(() => (fail ? NaN : null)),
                runDue: Effect.die("invalid deadline"),
            });
            yield* scheduler.register("read", {
                next: Effect.suspend(() => {
                    reads++;
                    return fail ? Effect.fail("retry") : Effect.succeed(recovered ? null : 0);
                }),
                runDue: Effect.sync(() => {
                    recovered++;
                }),
            });
            yield* scheduler.register("run", {
                next: Effect.sync(() => (attempts >= 2 ? null : 10)),
                runDue: Effect.suspend(() => {
                    attempts++;
                    return fail ? Effect.fail("retry") : Effect.void;
                }),
            });
            yield* scheduler.register("healthy", {
                next: Effect.sync(() => (healthy < 10 ? (healthy + 1) * 50 : null)),
                runDue: Effect.gen(function* () {
                    yield* Effect.sleep(5);
                    healthy++;
                }),
            });
            yield* scheduler.start;
            for (let i = 0; i < 55; i++) {
                yield* advance(10);
                yield* scheduler.refresh;
            }
            expect(healthy).toBe(10);
            expect(attempts).toBe(1);
            expect(reads).toBe(1);
            fail = false;
            yield* advance(500);
            expect(attempts).toBe(2);
            expect(recovered).toBe(1);
        })
    ));

test("a slow deadline read cannot overwrite a concurrent earlier refresh", () =>
    run(
        Effect.gen(function* () {
            const { bind, state } = platform();
            const { scheduler } = yield* make(yield* Memory.make(), bind);
            const reading = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            let at = 300;
            yield* scheduler.register("source", {
                next: Effect.gen(function* () {
                    const sampled = at;
                    if (sampled === 200) {
                        yield* Deferred.succeed(reading, undefined);
                        yield* Deferred.await(release);
                    }
                    return sampled;
                }),
                runDue: Effect.void,
            });
            yield* scheduler.start;
            at = 200;
            const older = yield* Effect.forkChild(scheduler.refresh);
            yield* Deferred.await(reading);
            at = 100;
            const newer = yield* Effect.forkChild(scheduler.refresh);
            yield* settle;
            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(older);
            yield* Fiber.join(newer);
            expect(state.at).toBe(100);
        })
    ));

test("a missed rearm reaches the platform and retry rechecks committed progress", () =>
    run(
        Effect.gen(function* () {
            const { bind, state, fire } = platform();
            const { scheduler } = yield* make(yield* Memory.make(), bind);
            let calls = 0;
            yield* scheduler.register("due", {
                next: Effect.sync(() => (calls ? 100 : 0)),
                runDue: Effect.sync(() => {
                    calls++;
                }),
            });
            yield* scheduler.start;
            state.fail = true;
            expect((yield* Effect.result(fire))._tag).toBe("Failure");
            state.fail = false;
            yield* fire;
            expect(state.at).toBe(100);
            expect(calls).toBe(1);
        })
    ));

test("alarm uses final state and a failed alarm rolls back the writer", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const slot = Table.make<number>({ name: "native-slot" });
            const failure = (cause: unknown) => new RuntimeError({ operation: "slot", cause });
            let fail = false;
            let reads = 0;
            const { scheduler } = yield* make(tables, () =>
                Effect.succeed({
                    guarantee: "at-least-once",
                    get: tables.get(slot, "at").pipe(
                        Effect.map((at) => at ?? null),
                        Effect.mapError(failure)
                    ),
                    set: (at) =>
                        Effect.gen(function* () {
                            if (at === null) yield* tables.delete(slot, "at").pipe(Effect.mapError(failure));
                            else yield* tables.put(slot, "at", at).pipe(Effect.mapError(failure));
                            if (fail) return yield* failure("rejected");
                        }),
                })
            );
            yield* scheduler.register("item", {
                next: read(tables).pipe(
                    Effect.tap(() =>
                        Effect.sync(() => {
                            reads++;
                        })
                    )
                ),
                runDue: Effect.void,
            });
            yield* scheduler.start;
            const edit = (at: number) =>
                tables.withTransaction(
                    Effect.gen(function* () {
                        yield* scheduler.refresh;
                        yield* tables.put(pending, "item", at);
                        yield* scheduler.refresh;
                    })
                );
            yield* edit(20);
            expect(reads).toBe(2);
            expect(yield* tables.get(slot, "at")).toBe(20);
            fail = true;
            expect((yield* Effect.flip(edit(10))).reason._tag).toBe("TransactionError");
            expect(yield* read(tables)).toBe(20);
            expect(yield* tables.get(slot, "at")).toBe(20);
            fail = false;
            // An outside refresh can be waiting on this transaction with control held.
            // The commit must still finish, then the waiting refresh sees the new state.
            const entered = yield* Deferred.make<void>();
            const resume = yield* Deferred.make<void>();
            const writer = yield* tables
                .withTransaction(
                    Effect.gen(function* () {
                        yield* tables.put(pending, "item", 5);
                        yield* Deferred.succeed(entered, undefined);
                        yield* Deferred.await(resume);
                        yield* scheduler.refresh;
                    })
                )
                .pipe(Effect.forkChild);
            yield* Deferred.await(entered);
            const waiting = yield* scheduler.refresh.pipe(Effect.forkChild);
            yield* settle;
            yield* Deferred.succeed(resume, undefined);
            yield* Fiber.join(writer);
            yield* Fiber.join(waiting);
            expect(yield* tables.get(slot, "at")).toBe(5);
            yield* tables.withTransaction(
                tables.delete(pending, "item").pipe(Effect.andThen(scheduler.refresh))
            );
            expect(yield* tables.get(slot, "at")).toBeUndefined();
        })
    ));

const actor = Context.Reference<string | undefined>("test/AlarmActor", { defaultValue: () => undefined });
const requestOnly = Context.Reference<string | undefined>("test/AlarmRequest", {
    defaultValue: () => undefined,
});
test.each(["native", "process"])(
    "%s wakes dispatch with the registered services, never the initiating request",
    (kind) =>
        run(
            Effect.gen(function* () {
                const native = kind === "native" ? platform() : undefined;
                const tables = yield* Memory.make();
                const { scheduler } = yield* make(tables, native?.bind);
                const observed: unknown[] = [];
                yield* scheduler
                    .register("task", {
                        next: read(tables),
                        runDue: Effect.gen(function* () {
                            observed.push([yield* actor, yield* requestOnly]);
                            yield* tables.delete(pending, "item");
                        }),
                    })
                    .pipe(Effect.provideService(actor, "worker"));
                yield* scheduler.start;
                for (const request of ["reader", "admin"]) {
                    yield* Effect.gen(function* () {
                        const at = yield* Clock.currentTimeMillis;
                        yield* tables.withTransaction(
                            tables.put(pending, "item", at).pipe(Effect.andThen(scheduler.refresh))
                        );
                        if (native) yield* native.fire;
                        else yield* advance(1);
                        expect(yield* actor).toBe(request);
                        expect(yield* requestOnly).toBe(request);
                    }).pipe(
                        Effect.provideService(actor, request),
                        Effect.provideService(requestOnly, request)
                    );
                }
                expect(observed).toEqual([
                    ["worker", undefined],
                    ["worker", undefined],
                ]);
            })
        )
);

test("a native wake checks eligibility and runs the source on one clock", () =>
    run(
        Effect.gen(function* () {
            const native = platform();
            const tables = yield* Memory.make();
            const { scheduler } = yield* make(tables, native.bind);
            let observed: number | undefined;
            yield* scheduler.register("clock", {
                next: read(tables),
                runDue: Effect.gen(function* () {
                    observed = yield* Clock.currentTimeMillis;
                    yield* tables.delete(pending, "item");
                }),
            });
            yield* tables.put(pending, "item", 5_000);
            yield* scheduler.start;
            yield* TestClock.setTime(5_000).pipe(
                Effect.andThen(native.fire),
                Effect.provide(TestClock.layer())
            );
            expect(observed).toBe(5_000);
            expect(native.state.at).toBeNull();
        })
    ));

test("a process timer computes once in a fresh read snapshot after commit and never on abort", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const { scheduler } = yield* make(tables);
            const seen: unknown[] = [];
            yield* scheduler.register("deadline", {
                next: Effect.gen(function* () {
                    const at = yield* read(tables);
                    seen.push([yield* transactionMode(tables), at]);
                    return at;
                }),
                runDue: Effect.void,
            });
            yield* scheduler.start;
            expect(seen).toEqual([["readonly", null]]);
            const change = tables
                .put(pending, "item", 20)
                .pipe(Effect.andThen(scheduler.refresh), Effect.andThen(scheduler.refresh));
            yield* Effect.flip(tables.withTransaction(change.pipe(Effect.andThen(Effect.fail("abort")))));
            expect(seen).toHaveLength(1);
            yield* tables.withTransaction(change);
            expect(seen).toEqual([
                ["readonly", null],
                ["readonly", 20],
            ]);
        })
    ));

test("a wake waits for a leased delivery without holding up later deadlines", () =>
    run(
        Effect.gen(function* () {
            const { fire, bind, state } = platform();
            const { scheduler } = yield* make(yield* Memory.make(), bind);
            const ready = yield* Deferred.make<void>();
            const finish = yield* Deferred.make<void>();
            let first: number | null = 0;
            let second: number | null = 5;
            let done = false;
            yield* scheduler.register("stream", {
                next: Effect.sync(() => first),
                runDue: Effect.gen(function* () {
                    first = null;
                    yield* Scheduler.waitUntil(
                        Effect.gen(function* () {
                            yield* Deferred.succeed(ready, undefined);
                            yield* Deferred.await(finish);
                            done = true;
                        })
                    );
                }),
            });
            yield* scheduler.register("next", {
                next: Effect.sync(() => second),
                runDue: Effect.sync(() => {
                    second = null;
                }),
            });
            yield* scheduler.start;
            const held = yield* Effect.forkChild(fire);
            yield* Deferred.await(ready);
            yield* settle;
            expect(state.at).toBe(5);
            yield* advance(5);
            const next = yield* Effect.forkChild(fire);
            yield* settle;
            expect(second).toBeNull();
            expect(done).toBe(false);
            expect(held.pollUnsafe()).toBeUndefined();
            yield* Deferred.succeed(finish, undefined);
            yield* Fiber.join(held);
            yield* Fiber.join(next);
            expect(done).toBe(true);
        })
    ));

for (const boundary of ["source", "wake"] as const) {
    test("closing the " + boundary + " interrupts in-flight work before returning", () =>
        run(
            Effect.gen(function* () {
                const { bind, fire } = platform();
                const { scheduler } = yield* make(yield* Memory.make(), bind);
                const scope = yield* Scope.make();
                const ready = yield* Deferred.make<void>();
                let closed = false;
                const work = Effect.andThen(Deferred.succeed(ready, undefined), Effect.never).pipe(
                    Effect.ensuring(
                        Effect.sync(() => {
                            closed = true;
                        })
                    )
                );
                yield* scheduler
                    .register("source", { next: Effect.succeed(0), runDue: Scheduler.waitUntil(work) })
                    .pipe(Scope.provide(scope));
                yield* scheduler.start;
                const wake = yield* Effect.forkChild(fire);
                yield* Deferred.await(ready);
                const close = Scope.close(scope, Exit.void);
                yield* boundary === "source" ? close : Fiber.interrupt(wake);
                expect(closed).toBe(true);
                yield* boundary === "source" ? Fiber.join(wake) : close;
            })
        )
    );
}
