import { OntologyStorageError, StorageError } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Deferred, Effect, Exit, Fiber, Scope } from "effect";
import { TestClock } from "effect/testing";
import { expect, test } from "vite-plus/test";
import { MemoryBlobBytesStore } from "./memory/MemoryBlobBytesStore.js";
import { Runtime, RuntimeError } from "./Runtime.js";
import { RuntimePartition } from "./RuntimePartition.js";
import { every, Scheduler, type SchedulerService, type ScheduledJob } from "./Scheduler.js";
import type { Alarm } from "./Alarm.js";
import type { TablesService } from "@party-stack/ontology-storage/tables";

const makeRuntime = (tables: TablesService, alarm?: Alarm) =>
    Runtime.make({ tables, blobBytes: new MemoryBlobBytesStore(), scheduling: alarm }).pipe(
        Effect.provideService(RuntimePartition, { owner: "test", namespace: "scheduler" })
    );

const make = (tables: TablesService, alarm?: Alarm) =>
    makeRuntime(tables, alarm).pipe(Effect.map((runtime) => runtime.scheduler));

const install = Effect.fnUntraced(function* (scheduler: SchedulerService, name: string, job: ScheduledJob) {
    yield* scheduler.register(name, job);
    yield* scheduler.ensure(name);
    yield* scheduler.start;
});

// Let forked timers and wake handlers run after the clock moves.
const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));
const advance = (ms: number) => TestClock.adjust(ms).pipe(Effect.andThen(settle));

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
    Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(TestClock.layer())));

test("runs a job at each deadline on the in-process timer", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const scheduler = yield* make(tables);
            expect(scheduler.guarantee).toBe("while-running");
            let runs = 0;
            yield* install(
                scheduler,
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
            const before = yield* make(tables).pipe(Scope.provide(first));
            yield* install(before, "sweep", job).pipe(Scope.provide(first));
            // The host stops before the deadline and is down past it.
            yield* Scope.close(first, Exit.void);
            yield* advance(60_000);
            expect(runs).toBe(0);

            const after = yield* make(tables);
            yield* install(after, "sweep", job);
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
                guarantee: "durable-at-least-once",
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
            const scheduler = yield* make(tables, alarm);
            expect(scheduler.guarantee).toBe("durable-at-least-once");
            let runs = 0;
            yield* install(
                scheduler,
                "early",
                every(
                    500,
                    Effect.sync(() => {
                        runs++;
                    })
                )
            );
            yield* install(scheduler, "late", every(2_000, Effect.void));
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
            const scheduler = yield* make(tables);
            let runs = 0;
            yield* install(scheduler, "broken", every(1_000, Effect.fail(new Error("boom"))));
            yield* install(
                scheduler,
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

test("detaches a scoped handler without cancelling its schedule", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const scheduler = yield* make(tables);
            const scope = yield* Scope.make();
            let runs = 0;
            yield* install(
                scheduler,
                "sweep",
                every(
                    1_000,
                    Effect.sync(() => {
                        runs++;
                    })
                )
            ).pipe(Scope.provide(scope));
            expect(
                yield* Effect.result(install(scheduler, "sweep", every(1_000, Effect.void)))
            ).toMatchObject({ _tag: "Failure", failure: { operation: "scheduler.register" } });
            yield* Scope.close(scope, Exit.void);
            expect(yield* scheduler.nextDue).toBe(1000);
            yield* advance(5_000);
            expect(runs).toBe(0);
        })
    ));

test("a steady job keeps its schedule while other jobs churn and fail", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const scheduler = yield* make(tables);
            const runs: number[] = [];
            yield* install(
                scheduler,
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
                yield* install(
                    scheduler,
                    `churn-${tick % 3}`,
                    every(50, tick % 2 ? Effect.fail(new Error("churn")) : Effect.sleep(30))
                ).pipe(Scope.provide(scope));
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
    guarantee: "durable-at-least-once",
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
            const scheduler = yield* make(tables, passiveAlarm());
            const first = yield* Effect.forkChild(
                Effect.result(install(scheduler, "same", every(1000, Effect.void)))
            );
            yield* Deferred.await(reading);
            const second = yield* Effect.forkChild(
                Effect.result(install(scheduler, "same", every(2000, Effect.void)))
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
            const scheduler = yield* make(tables, alarm);
            let attempts = 0;
            yield* install(
                scheduler,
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
            const scheduler = yield* make(tables);
            let attempts = 0;
            yield* install(
                scheduler,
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
            const scheduler = yield* make(tables, passiveAlarm());
            const oldScope = yield* Scope.make();
            const started = yield* Deferred.make<void>();
            const finish = yield* Deferred.make<void>();
            const job = every(
                1000,
                Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finish)))
            );
            yield* install(scheduler, "same", job).pipe(Scope.provide(oldScope));
            yield* advance(1000);
            const pass = yield* Effect.forkChild(scheduler.runDue);
            yield* Deferred.await(started);
            yield* Scope.close(oldScope, Exit.void);
            const replacementScope = yield* Scope.make();
            yield* install(scheduler, "same", job).pipe(Scope.provide(replacementScope));
            yield* Deferred.succeed(finish, undefined);
            yield* Fiber.join(pass);
            expect(yield* scheduler.nextDue).toBe(1000);
            // Reload the registration too: an old completion must not corrupt the durable deadline.
            yield* Scope.close(replacementScope, Exit.void);
            yield* install(scheduler, "same", job);
            expect(yield* scheduler.nextDue).toBe(1000);
            yield* scheduler.runDue;
            expect(yield* scheduler.nextDue).toBe(2000);
        })
    ));

test("a failed start retains the schedule and allows startup to retry", () =>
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
            const scheduler = yield* make(tables, alarm);
            yield* scheduler.register("sweep", every(1000, Effect.void));
            yield* scheduler.ensure("sweep");
            expect(yield* Effect.result(scheduler.start)).toMatchObject({ _tag: "Failure" });
            expect(yield* scheduler.nextDue).toBe(1000);
            failAlarm = false;
            yield* scheduler.start;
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
            const scheduler = yield* make(tables, alarm);
            let attempts = 0;
            yield* install(
                scheduler,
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
            const scheduler = yield* make(tables, passiveAlarm());
            const started = yield* Deferred.make<void>();
            let hold = true;
            let attempts = 0;
            yield* install(
                scheduler,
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

test("refuses invalid intervals and deadlines without creating a schedule", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const scheduler = yield* make(tables, passiveAlarm());
            for (const interval of [0, -1, 0.5, NaN, Infinity]) {
                expect(
                    yield* Effect.result(
                        Effect.scoped(install(scheduler, "invalid", every(interval, Effect.void)))
                    )
                ).toMatchObject({ _tag: "Failure" });
            }
            expect(
                yield* Effect.result(install(scheduler, "invalid", { next: () => NaN, run: Effect.void }))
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
            const scheduler = yield* make(tables, passiveAlarm()).pipe(Scope.provide(first));
            yield* install(scheduler, "once", job).pipe(Scope.provide(first));
            yield* advance(2000);
            yield* scheduler.runDue;
            expect(attempts).toBe(1);
            yield* Scope.close(first, Exit.void);
            const restarted = yield* make(tables, passiveAlarm());
            yield* install(restarted, "once", job);
            yield* restarted.runDue;
            expect(yield* restarted.nextDue).toBeNull();
            expect(attempts).toBe(1);
        })
    ));

test("Scheduler.layer shares the Runtime scheduler and startup can retry", () =>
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
            const first = yield* Scope.make();
            const runtime = yield* makeRuntime(tables, alarm).pipe(Scope.provide(first));
            const fromLayer = yield* Scheduler.pipe(
                Effect.provide(Scheduler.layer),
                Effect.provideService(Runtime, runtime)
            );
            expect(fromLayer).toBe(runtime.scheduler);
            expect(yield* Effect.result(fromLayer.start)).toMatchObject({ _tag: "Failure" });
            refuse = false;
            yield* fromLayer.start;
            yield* Scope.close(first, Exit.void);
            expect(yield* Effect.result(fromLayer.register("late", every(1000, Effect.void)))).toMatchObject({
                _tag: "Failure",
                failure: { operation: "scheduler.closed" },
            });
        })
    ));

test("concurrent wakes serialize a pass and do not repeat its completed work", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const scheduler = yield* make(tables, passiveAlarm());
            const started = yield* Deferred.make<void>();
            const finish = yield* Deferred.make<void>();
            let attempts = 0;
            yield* install(
                scheduler,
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

test("a cold start installs all code before dispatch and disposal leaves the native wake intact", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            let at: number | null = null;
            let wake: Effect.Effect<void, RuntimeError> | undefined;
            const alarm: Alarm = {
                guarantee: "durable-best-effort",
                get: Effect.sync(() => at),
                set: (next) =>
                    Effect.sync(() => {
                        at = next;
                    }),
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
            let attempts = 0;
            const handler = every(
                1000,
                Effect.sync(() => {
                    attempts++;
                })
            );
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const scheduler = yield* make(tables, alarm);
                    yield* scheduler.register("gc", handler);
                    yield* scheduler.ensure("gc");
                    expect(at).toBeNull();
                    expect(yield* Effect.result(scheduler.runDue)).toMatchObject({ _tag: "Failure" });
                    yield* scheduler.start;
                    expect(wake).toBeDefined();
                })
            );
            expect(wake).toBeUndefined();
            expect(at).toBe(1000);
            yield* advance(1500);
            const next = yield* make(tables, alarm);
            expect(yield* next.nextDue).toBe(1000);
            yield* next.register("gc", handler);
            expect(wake).toBeUndefined();
            expect(attempts).toBe(0);
            yield* next.start;
            at = null;
            yield* wake!;
            expect(attempts).toBe(1);
            expect(at).toBe(2500);
        })
    ));

test("cancellation survives ensure and restart, explicit rescheduling resumes, forgetting allows fresh defaults", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const alarm = passiveAlarm();
            const job = every(1000, Effect.void);
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const before = yield* make(tables, alarm);
                    yield* install(before, "gc", job);
                    yield* before.cancel("gc");
                })
            );
            const after = yield* make(tables, alarm);
            const lease = yield* Scope.make();
            yield* install(after, "gc", job).pipe(Scope.provide(lease));
            expect(yield* after.nextDue).toBeNull();
            yield* after.schedule("gc", 200);
            expect(yield* Effect.result(after.schedule("gc", -1))).toMatchObject({ _tag: "Failure" });
            expect(yield* after.nextDue).toBe(200);
            expect(yield* Effect.result(after.forget("gc"))).toMatchObject({ _tag: "Failure" });
            yield* Scope.close(lease, Exit.void);
            yield* after.forget("gc");
            yield* after.register("gc", job);
            yield* after.ensure("gc");
            expect(yield* after.nextDue).toBe(1000);
        })
    ));

test("in-flight completion cannot undo an explicit cancellation or reschedule", () =>
    run(
        Effect.gen(function* () {
            for (const replacement of [null, 5000, 0]) {
                const tables = yield* Memory.make();
                yield* Effect.scoped(
                    Effect.gen(function* () {
                        const scheduler = yield* make(tables, passiveAlarm());
                        const started = yield* Deferred.make<void>();
                        const finish = yield* Deferred.make<void>();
                        yield* scheduler.register(
                            "gc",
                            every(
                                1000,
                                Deferred.succeed(started, undefined).pipe(
                                    Effect.andThen(Deferred.await(finish))
                                )
                            )
                        );
                        yield* scheduler.schedule("gc", 0);
                        yield* scheduler.start;
                        const pass = yield* Effect.forkChild(scheduler.runDue);
                        yield* Deferred.await(started);
                        if (replacement === null) yield* scheduler.cancel("gc");
                        else yield* scheduler.schedule("gc", replacement);
                        yield* Deferred.succeed(finish, undefined);
                        yield* Fiber.join(pass);
                    })
                );
                const restarted = yield* make(tables, passiveAlarm());
                expect(yield* restarted.nextDue).toBe(replacement);
            }
        })
    ));

test("an absent handler cannot cause a hot loop or starve valid work and catches up on reattachment", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const before = yield* make(tables, passiveAlarm());
                    yield* install(before, "absent", every(100, Effect.void));
                })
            );
            yield* advance(200);
            let healthy = 0;
            let recovered = 0;
            const scheduler = yield* make(tables);
            yield* install(
                scheduler,
                "healthy",
                every(
                    100,
                    Effect.sync(() => {
                        healthy++;
                    })
                )
            );
            yield* advance(100);
            expect(healthy).toBe(1);
            expect(yield* scheduler.nextDue).toBe(100);
            yield* scheduler.register(
                "absent",
                every(
                    500,
                    Effect.sync(() => {
                        recovered++;
                    })
                )
            );
            yield* settle;
            expect(recovered).toBe(1);
            expect(yield* scheduler.nextDue).toBe(400);
        })
    ));

test("a bounded wake leaves the oldest remaining deadline armed for the next pass", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            let at: number | null = null;
            const scheduler = yield* make(tables, {
                ...passiveAlarm(),
                get: Effect.sync(() => at),
                set: (time) =>
                    Effect.sync(() => {
                        at = time;
                    }),
            });
            const order: number[] = [];
            for (let i = 35; i > 0; i--) {
                yield* scheduler.register(String(i), {
                    next: () => null,
                    run: Effect.sync(() => {
                        order.push(i);
                    }),
                });
                yield* scheduler.schedule(String(i), i);
            }
            yield* scheduler.start;
            yield* advance(40);
            at = null;
            yield* scheduler.runDue;
            expect(order).toHaveLength(32);
            expect(at).toBe(33);
            yield* scheduler.runDue;
            expect(order).toEqual(Array.from({ length: 35 }, (_, i) => i + 1));
            expect(at).toBeNull();
        })
    ));

test("a platform scheduler is shared without creating a second timer or opening scheduling tables", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const shared = yield* make(tables, passiveAlarm());
            const runtime = yield* Runtime.make({
                tables,
                blobBytes: new MemoryBlobBytesStore(),
                scheduling: shared,
            }).pipe(Effect.provideService(RuntimePartition, { owner: "test", namespace: "custom" }));
            expect(runtime.scheduler).toBe(shared);
        })
    ));
