import { OntologyStorageError, StorageError } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import { expect, test } from "vite-plus/test";
import { MemoryBlobBytesStore } from "./memory/MemoryBlobBytesStore.js";
import { Runtime, RuntimeError } from "./Runtime.js";
import { RuntimePartition } from "./RuntimePartition.js";
import { every, Scheduler } from "./Scheduler.js";
import type { Alarm } from "./Alarm.js";
import type { TablesService } from "@party-stack/ontology-storage/tables";

const runtimeLayer = (tables: TablesService, alarm?: Alarm) =>
    Layer.effect(Runtime, Runtime.make({ tables, blobBytes: new MemoryBlobBytesStore(), alarm })).pipe(
        Layer.provide(Layer.succeed(RuntimePartition)({ owner: "test", namespace: "scheduler" }))
    );

// Let forked timers and wake handlers run after the clock moves.
const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));
const advance = (ms: number) => TestClock.adjust(ms).pipe(Effect.andThen(settle));

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
    Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(TestClock.layer())));

test("runs a job at each deadline on the in-process timer", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const scheduler = yield* Scheduler.make().pipe(Effect.provide(runtimeLayer(tables)));
            expect(scheduler.guarantee).toBe("while-running");
            let runs = 0;
            yield* scheduler.register(
                "sweep",
                every(
                    1_000,
                    Effect.sync(() => {
                        runs++;
                    })
                )
            );
            yield* advance(999);
            expect(runs).toBe(0);
            yield* advance(1);
            expect(runs).toBe(1);
            yield* advance(1_000);
            expect(runs).toBe(2);
            expect(yield* scheduler.nextDue).toBe(3_000);
        })
    ));

test("keeps deadlines durably and catches up when a job is registered again", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            let runs = 0;
            const job = every(
                10_000,
                Effect.sync(() => {
                    runs++;
                })
            );
            const first = yield* Scope.make();
            const before = yield* Scheduler.make().pipe(
                Effect.provide(runtimeLayer(tables)),
                Scope.provide(first)
            );
            yield* before.register("sweep", job).pipe(Scope.provide(first));
            // The host stops before the deadline and is down past it.
            yield* Scope.close(first, Exit.void);
            yield* advance(60_000);
            expect(runs).toBe(0);

            const after = yield* Scheduler.make().pipe(Effect.provide(runtimeLayer(tables)));
            yield* after.register("sweep", job);
            yield* settle;
            expect(runs).toBe(1);
            // The next deadline counts from the catch-up run, not from the missed one.
            expect(yield* after.nextDue).toBe(70_000);
        })
    ));

test("uses the runtime's alarm when it has one, and the host runs due work on wake", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const set: (number | null)[] = [];
            let wake: Effect.Effect<void, RuntimeError> | undefined;
            const alarm: Alarm = {
                guarantee: "wakes-host",
                set: (at) => Effect.sync(() => void set.push(at)),
                get: Effect.sync(() => set.at(-1) ?? null),
                onWake: (handler) =>
                    Effect.acquireRelease(
                        Effect.sync(() => {
                            wake = handler;
                        }),
                        () =>
                            Effect.sync(() => {
                                wake = undefined;
                            })
                    ),
            };
            const scheduler = yield* Scheduler.make().pipe(Effect.provide(runtimeLayer(tables, alarm)));
            expect(scheduler.guarantee).toBe("wakes-host");
            let runs = 0;
            yield* scheduler.register(
                "early",
                every(
                    500,
                    Effect.sync(() => {
                        runs++;
                    })
                )
            );
            yield* scheduler.register("late", every(2_000, Effect.void));
            expect(set.at(-1)).toBe(500);

            // Nothing in this process fires: the platform wakes the host, which runs due work.
            yield* advance(500);
            expect(runs).toBe(0);
            yield* wake!;
            expect(runs).toBe(1);
            expect(set.at(-1)).toBe(1_000);
        })
    ));

test("a failing job doesn't stop the others or the schedule", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const scheduler = yield* Scheduler.make().pipe(Effect.provide(runtimeLayer(tables)));
            let runs = 0;
            yield* scheduler.register("broken", every(1_000, Effect.fail(new Error("boom"))));
            yield* scheduler.register(
                "working",
                every(
                    1_000,
                    Effect.sync(() => {
                        runs++;
                    })
                )
            );
            yield* advance(1_000);
            yield* advance(1_000);
            expect(runs).toBe(2);
            expect(yield* scheduler.nextDue).toBe(3_000);
        })
    ));

test("refuses a second job with the same name, and forgets a job when its Scope closes", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const scheduler = yield* Scheduler.make().pipe(Effect.provide(runtimeLayer(tables)));
            const scope = yield* Scope.make();
            let runs = 0;
            yield* scheduler
                .register(
                    "sweep",
                    every(
                        1_000,
                        Effect.sync(() => {
                            runs++;
                        })
                    )
                )
                .pipe(Scope.provide(scope));
            expect(
                yield* Effect.result(scheduler.register("sweep", every(1_000, Effect.void)))
            ).toMatchObject({ _tag: "Failure", failure: { operation: "scheduler.register" } });
            yield* Scope.close(scope, Exit.void);
            expect(yield* scheduler.nextDue).toBeNull();
            yield* advance(5_000);
            expect(runs).toBe(0);
        })
    ));

test("a steady job keeps its schedule while other jobs churn and fail", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const scheduler = yield* Scheduler.make().pipe(Effect.provide(runtimeLayer(tables)));
            const runs: number[] = [];
            yield* scheduler.register(
                "steady",
                every(
                    1_000,
                    Effect.clockWith((clock) =>
                        Effect.sync(() => {
                            runs.push(clock.currentTimeMillisUnsafe());
                        })
                    )
                )
            );
            // Every 100ms another job appears, fails or sleeps, and is removed again.
            for (let tick = 1; tick <= 100; tick++) {
                const scope = yield* Scope.make();
                yield* scheduler
                    .register(
                        `churn-${tick % 3}`,
                        every(50, tick % 2 ? Effect.fail(new Error("churn")) : Effect.sleep(30))
                    )
                    .pipe(Scope.provide(scope));
                yield* advance(60);
                yield* Scope.close(scope, Exit.void);
                yield* advance(40);
                // Progress is checked while the interference continues, not after it stops.
                expect(runs.length).toBe(Math.floor((tick * 100) / 1_000));
            }
            expect(runs.slice(0, 3)).toEqual([1_000, 2_000, 3_000]);
        })
    ));

const passiveAlarm = (): Alarm => ({
    guarantee: "wakes-host",
    set: () => Effect.void,
    get: Effect.succeed(null),
    onWake: () => Effect.void,
});

test("concurrent duplicate registrations have one owner", () =>
    run(
        Effect.gen(function* () {
            const memory = yield* Memory.make();
            const reading = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            const tables: TablesService = {
                ...memory,
                read: (f) =>
                    Deferred.succeed(reading, undefined).pipe(
                        Effect.andThen(Deferred.await(release)),
                        Effect.andThen(memory.read(f))
                    ),
            };
            const scheduler = yield* Scheduler.make().pipe(
                Effect.provide(runtimeLayer(tables, passiveAlarm()))
            );
            const first = yield* Effect.forkChild(
                Effect.result(scheduler.register("same", every(1000, Effect.void)))
            );
            yield* Deferred.await(reading);
            const second = yield* Effect.forkChild(
                Effect.result(scheduler.register("same", every(2000, Effect.void)))
            );
            yield* settle;
            yield* Deferred.succeed(release, undefined);
            const results = [yield* Fiber.join(first), yield* Fiber.join(second)];
            expect(results.filter((result) => result._tag === "Failure")).toHaveLength(1);
        })
    ));

test("deadline write failure reaches the host and its retry makes progress", () =>
    run(
        Effect.gen(function* () {
            const memory = yield* Memory.make();
            let failWrites = false;
            const tables: TablesService = {
                ...memory,
                transaction: (f) =>
                    Effect.suspend(() =>
                        failWrites
                            ? Effect.fail(
                                  new OntologyStorageError({
                                      operation: "test",
                                      reason: new StorageError({
                                          backend: "sql",
                                          message: "storage offline",
                                          retryable: true,
                                      }),
                                  })
                              )
                            : memory.transaction(f)
                    ),
            };
            let armed: number | null = null;
            const alarm = {
                ...passiveAlarm(),
                set: (at: number | null) =>
                    Effect.sync(() => {
                        armed = at;
                    }),
            };
            const scheduler = yield* Scheduler.make().pipe(Effect.provide(runtimeLayer(tables, alarm)));
            let attempts = 0;
            yield* scheduler.register(
                "sweep",
                every(
                    1000,
                    Effect.sync(() => {
                        attempts++;
                    })
                )
            );
            yield* advance(1000);
            armed = null;
            failWrites = true;
            expect(yield* Effect.result(scheduler.runDue)).toMatchObject({
                _tag: "Failure",
                failure: { operation: "scheduler.save" },
            });
            expect(yield* scheduler.nextDue).toBe(1000);
            failWrites = false;
            yield* scheduler.runDue;
            expect(attempts).toBe(2);
            expect(armed).toBe(2000);
        })
    ));

test("the process alarm retries failed persistence without another request", () =>
    run(
        Effect.gen(function* () {
            const memory = yield* Memory.make();
            let failWrites = false;
            const tables: TablesService = {
                ...memory,
                transaction: (f) =>
                    Effect.suspend(() =>
                        failWrites
                            ? Effect.fail(
                                  new OntologyStorageError({
                                      operation: "test",
                                      reason: new StorageError({
                                          backend: "sql",
                                          message: "storage offline",
                                          retryable: true,
                                      }),
                                  })
                              )
                            : memory.transaction(f)
                    ),
            };
            const scheduler = yield* Scheduler.make().pipe(Effect.provide(runtimeLayer(tables)));
            let attempts = 0;
            yield* scheduler.register(
                "sweep",
                every(
                    1000,
                    Effect.sync(() => {
                        attempts++;
                    })
                )
            );
            failWrites = true;
            yield* advance(1000);
            expect(attempts).toBe(1);
            failWrites = false;
            yield* advance(1000);
            expect(attempts).toBe(2);
            yield* advance(1000);
            expect(attempts).toBe(3);
        })
    ));

test("finishing old work does not overwrite a replacement, even using the same job object", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const scheduler = yield* Scheduler.make().pipe(
                Effect.provide(runtimeLayer(tables, passiveAlarm()))
            );
            const oldScope = yield* Scope.make();
            const started = yield* Deferred.make<void>();
            const finish = yield* Deferred.make<void>();
            const job = every(
                1000,
                Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finish)))
            );
            yield* scheduler.register("same", job).pipe(Scope.provide(oldScope));
            yield* advance(1000);
            const pass = yield* Effect.forkChild(scheduler.runDue);
            yield* Deferred.await(started);
            yield* Scope.close(oldScope, Exit.void);
            const replacementScope = yield* Scope.make();
            yield* scheduler.register("same", job).pipe(Scope.provide(replacementScope));
            yield* Deferred.succeed(finish, undefined);
            yield* Fiber.join(pass);
            expect(yield* scheduler.nextDue).toBe(1000);
            // Reload the registration too: an old completion must not corrupt the durable deadline.
            yield* Scope.close(replacementScope, Exit.void);
            yield* scheduler.register("same", job);
            expect(yield* scheduler.nextDue).toBe(1000);
            yield* scheduler.runDue;
            expect(yield* scheduler.nextDue).toBe(2000);
        })
    ));

test("failed alarm acquisition rolls back the job and allows registration to retry", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            let failAlarm = true;
            const alarm = {
                ...passiveAlarm(),
                set: () =>
                    Effect.suspend(() =>
                        failAlarm
                            ? Effect.fail(new RuntimeError({ operation: "alarm.set", cause: "unavailable" }))
                            : Effect.void
                    ),
            };
            const scheduler = yield* Scheduler.make().pipe(Effect.provide(runtimeLayer(tables, alarm)));
            expect(yield* Effect.result(scheduler.register("sweep", every(1000, Effect.void)))).toMatchObject(
                { _tag: "Failure" }
            );
            expect(yield* scheduler.nextDue).toBeNull();
            failAlarm = false;
            yield* scheduler.register("sweep", every(1000, Effect.void));
            expect(yield* scheduler.nextDue).toBe(1000);
        })
    ));

test("an alarm rearm failure reaches the host without repeating completed jobs", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            let failAlarm = false;
            let armed: number | null = null;
            const alarm = {
                ...passiveAlarm(),
                set: (at: number | null) =>
                    Effect.suspend(() =>
                        failAlarm
                            ? Effect.fail(new RuntimeError({ operation: "alarm.set", cause: "unavailable" }))
                            : Effect.sync(() => {
                                  armed = at;
                              })
                    ),
            };
            const scheduler = yield* Scheduler.make().pipe(Effect.provide(runtimeLayer(tables, alarm)));
            let attempts = 0;
            yield* scheduler.register(
                "sweep",
                every(
                    1000,
                    Effect.sync(() => {
                        attempts++;
                    })
                )
            );
            yield* advance(1000);
            failAlarm = true;
            expect(yield* Effect.result(scheduler.runDue)).toMatchObject({ _tag: "Failure" });
            failAlarm = false;
            yield* scheduler.runDue;
            expect(attempts).toBe(1);
            expect(armed).toBe(2000);
        })
    ));

test("interrupting a pass retains its deadline for the next wake", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const scheduler = yield* Scheduler.make().pipe(
                Effect.provide(runtimeLayer(tables, passiveAlarm()))
            );
            const started = yield* Deferred.make<void>();
            let hold = true;
            let attempts = 0;
            yield* scheduler.register(
                "sweep",
                every(
                    1000,
                    Effect.suspend(() => {
                        attempts++;
                        return hold
                            ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
                            : Effect.void;
                    })
                )
            );
            yield* advance(1000);
            const pass = yield* Effect.forkChild(scheduler.runDue);
            yield* Deferred.await(started);
            yield* Fiber.interrupt(pass);
            expect(yield* scheduler.nextDue).toBe(1000);
            hold = false;
            yield* scheduler.runDue;
            expect(attempts).toBe(2);
            expect(yield* scheduler.nextDue).toBe(2000);
        })
    ));

test("refuses invalid intervals and deadlines without registering a job", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const scheduler = yield* Scheduler.make().pipe(
                Effect.provide(runtimeLayer(tables, passiveAlarm()))
            );
            for (const interval of [0, -1, 0.5, NaN, Infinity]) {
                expect(
                    yield* Effect.result(scheduler.register("invalid", every(interval, Effect.void)))
                ).toMatchObject({ _tag: "Failure" });
            }
            expect(
                yield* Effect.result(scheduler.register("invalid", { next: () => NaN, run: Effect.void }))
            ).toMatchObject({ _tag: "Failure" });
            expect(yield* scheduler.nextDue).toBeNull();
        })
    ));

test("a one-shot job stays dormant across restart and can catch up once", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            let attempts = 0;
            const job = {
                next: (now: number) => (now < 1000 ? 1000 : null),
                run: Effect.sync(() => {
                    attempts++;
                }),
            };
            const first = yield* Scope.make();
            const scheduler = yield* Scheduler.make().pipe(
                Effect.provide(runtimeLayer(tables, passiveAlarm())),
                Scope.provide(first)
            );
            yield* scheduler.register("once", job).pipe(Scope.provide(first));
            yield* advance(2000);
            yield* scheduler.runDue;
            expect(attempts).toBe(1);
            yield* Scope.close(first, Exit.void);
            const restarted = yield* Scheduler.make().pipe(
                Effect.provide(runtimeLayer(tables, passiveAlarm()))
            );
            yield* restarted.register("once", job);
            yield* restarted.runDue;
            expect(yield* restarted.nextDue).toBeNull();
            expect(attempts).toBe(1);
        })
    ));

test("one scheduler owns a Runtime and failed construction releases ownership", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            let refuse = true;
            const alarm = {
                ...passiveAlarm(),
                onWake: () =>
                    Effect.suspend(() =>
                        refuse
                            ? Effect.fail(new RuntimeError({ operation: "alarm.onWake", cause: "busy" }))
                            : Effect.void
                    ),
            };
            const runtime = yield* Runtime.make({
                tables,
                blobBytes: new MemoryBlobBytesStore(),
                alarm,
            }).pipe(Effect.provideService(RuntimePartition, { owner: "test", namespace: "scheduler" }));
            const make = Scheduler.make().pipe(Effect.provideService(Runtime, runtime));
            expect(yield* Effect.result(make)).toMatchObject({ _tag: "Failure" });
            refuse = false;
            const first = yield* Scope.make();
            const before = yield* make.pipe(Scope.provide(first));
            expect(yield* Effect.result(make)).toMatchObject({
                _tag: "Failure",
                failure: { operation: "scheduler.make" },
            });
            yield* Scope.close(first, Exit.void);
            expect(yield* Effect.result(before.register("late", every(1000, Effect.void)))).toMatchObject({
                _tag: "Failure",
                failure: { operation: "scheduler.closed" },
            });
            yield* make;
        })
    ));

test("concurrent wakes serialize a pass and do not repeat its completed work", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const scheduler = yield* Scheduler.make().pipe(
                Effect.provide(runtimeLayer(tables, passiveAlarm()))
            );
            const started = yield* Deferred.make<void>();
            const finish = yield* Deferred.make<void>();
            let attempts = 0;
            yield* scheduler.register(
                "sweep",
                every(
                    1000,
                    Effect.gen(function* () {
                        attempts++;
                        yield* Deferred.succeed(started, undefined);
                        yield* Deferred.await(finish);
                    })
                )
            );
            yield* advance(1000);
            const first = yield* Effect.forkChild(scheduler.runDue);
            yield* Deferred.await(started);
            const second = yield* Effect.forkChild(scheduler.runDue);
            yield* settle;
            expect(attempts).toBe(1);
            yield* Deferred.succeed(finish, undefined);
            yield* Fiber.join(first);
            yield* Fiber.join(second);
            expect(attempts).toBe(1);
            expect(yield* scheduler.nextDue).toBe(2000);
        })
    ));
