import { OntologyStorageError, StorageError } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Table } from "@party-stack/ontology-storage/tables";
import { Deferred, Effect, Exit, Fiber, Schema, Scope } from "effect";
import { TestClock } from "effect/testing";
import { expect, test } from "vite-plus/test";
import {
    Job,
    every,
    type FixedDelay,
    type JobExecution,
    type SchedulerHostService,
    type SchedulerService,
} from "./Job.js";
import { MemoryBlobBytesStore } from "./memory/MemoryBlobBytesStore.js";
import { Runtime, RuntimeError } from "./Runtime.js";
import { RuntimePartition } from "./RuntimePartition.js";
import { Scheduler, SchedulerHost } from "./Scheduler.js";
import type { Alarm } from "./Alarm.js";
import type { TablesService } from "@party-stack/ontology-storage/tables";

const makeRuntime = (tables: TablesService, alarm?: Alarm) =>
    Runtime.make({ tables, blobBytes: new MemoryBlobBytesStore(), scheduling: alarm }).pipe(
        Effect.provideService(RuntimePartition, { owner: "test", namespace: "scheduler" })
    );

const make = (tables: TablesService, alarm?: Alarm) =>
    makeRuntime(tables, alarm).pipe(
        Effect.map((runtime) => ({ ...runtime.scheduler, ...runtime.schedulerHost }))
    );

const maintenance = (name: string) => Job.make({ name, payload: Schema.Null });
const defaults = (at: number | FixedDelay) => ({ id: "default", payload: null, at });
const periodic = (ms: number, run: Effect.Effect<void, unknown>) => ({ at: every(ms), run });
const install = Effect.fnUntraced(function* (
    scheduler: SchedulerService & SchedulerHostService,
    name: string,
    task: { at: number | FixedDelay; run: Effect.Effect<void, unknown> }
) {
    const job = maintenance(name);
    yield* scheduler.register(job, () => task.run);
    yield* scheduler.ensure(job, defaults(task.at));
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
                periodic(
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
            const job = periodic(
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
                periodic(
                    500,
                    Effect.sync(() => {
                        runs++;
                    })
                )
            );
            yield* install(scheduler, "late", periodic(2_000, Effect.void));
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
            yield* install(scheduler, "broken", periodic(1_000, Effect.fail(new Error("boom"))));
            yield* install(
                scheduler,
                "working",
                periodic(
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
                periodic(
                    1_000,
                    Effect.sync(() => {
                        runs++;
                    })
                )
            ).pipe(Scope.provide(scope));
            expect(
                yield* Effect.result(install(scheduler, "sweep", periodic(1_000, Effect.void)))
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
                periodic(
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
                    periodic(50, tick % 2 ? Effect.fail(new Error("churn")) : Effect.sleep(30))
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
                Effect.result(install(scheduler, "same", periodic(1000, Effect.void)))
            );
            yield* Deferred.await(reading);
            const second = yield* Effect.forkChild(
                Effect.result(install(scheduler, "same", periodic(2000, Effect.void)))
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
                periodic(
                    1000,
                    Effect.sync(() => {
                        attempts++;
                        if (attempts === 1) failWrites = true;
                    })
                )
            );
            yield* advance(1000);
            armed = null;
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
                periodic(
                    1000,
                    Effect.sync(() => {
                        attempts++;
                        if (attempts === 1) failWrites = true;
                    })
                )
            );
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
            const job = periodic(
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
            yield* scheduler.register(maintenance("sweep"), () => Effect.void);
            yield* scheduler.ensure(maintenance("sweep"), defaults(every(1000)));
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
                periodic(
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

test("an interrupted occurrence keeps its identity across restart and a replacement gets a new one", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const job = maintenance("sweep");
            const attempts: JobExecution[] = [];
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const first = yield* make(tables, passiveAlarm());
                    const started = yield* Deferred.make<void>();
                    yield* first.register(job, (_, context) => {
                        attempts.push(context);
                        return Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never));
                    });
                    yield* first.schedule(job, defaults(every(1000)));
                    yield* first.start;
                    yield* advance(1000);
                    const pass = yield* Effect.forkChild(first.runDue);
                    yield* Deferred.await(started);
                    yield* Fiber.interrupt(pass);
                    expect(yield* first.nextDue).toBe(1000);
                })
            );

            const after = yield* make(tables, passiveAlarm());
            yield* after.register(job, (_, context) =>
                Effect.sync(() => {
                    attempts.push(context);
                })
            );
            yield* after.start;
            yield* after.runDue;
            expect(attempts[0]).toMatchObject({ id: "default", scheduledAt: 1000, attempt: 1 });
            expect(attempts[1]).toEqual({ ...attempts[0], attempt: 2 });
            expect(yield* after.nextDue).toBe(2000);
            expect(yield* after.get(job, "default")).toMatchObject({ attempt: 0 });
            yield* after.schedule(job, defaults(1000));
            yield* after.runDue;
            expect(attempts[2]).toMatchObject({ scheduledAt: 1000, attempt: 1 });
            expect(attempts[2]!.generation).not.toBe(attempts[0]!.generation);
        })
    ));

test("refuses invalid intervals and deadlines without creating a schedule", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const scheduler = yield* make(tables, passiveAlarm());
            for (const interval of [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
                expect(
                    yield* Effect.result(
                        Effect.scoped(install(scheduler, "invalid", periodic(interval, Effect.void)))
                    )
                ).toMatchObject({ _tag: "Failure" });
            }
            expect(
                yield* Effect.result(install(scheduler, "invalid", { at: NaN, run: Effect.void }))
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
                at: 1000,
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
            const host = yield* SchedulerHost.pipe(
                Effect.provide(SchedulerHost.layer),
                Effect.provideService(Runtime, runtime)
            );
            expect(host).toBe(runtime.schedulerHost);
            expect(yield* Effect.result(host.start)).toMatchObject({ _tag: "Failure" });
            refuse = false;
            yield* host.start;
            yield* Scope.close(first, Exit.void);
            expect(yield* Effect.result(host.register(maintenance("late"), () => Effect.void))).toMatchObject(
                {
                    _tag: "Failure",
                    failure: { operation: "scheduler.closed" },
                }
            );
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
                periodic(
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
            const handler = periodic(
                1000,
                Effect.sync(() => {
                    attempts++;
                })
            );
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const scheduler = yield* make(tables, alarm);
                    yield* scheduler.register(maintenance("gc"), () => handler.run);
                    yield* scheduler.ensure(maintenance("gc"), defaults(every(1000)));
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
            yield* next.register(maintenance("gc"), () => handler.run);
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
            const job = periodic(1000, Effect.void);
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const before = yield* make(tables, alarm);
                    yield* install(before, "gc", job);
                    yield* before.cancel(maintenance("gc"), "default");
                })
            );
            const after = yield* make(tables, alarm);
            const lease = yield* Scope.make();
            yield* install(after, "gc", job).pipe(Scope.provide(lease));
            expect(yield* after.nextDue).toBeNull();
            yield* after.schedule(maintenance("gc"), defaults(200));
            expect(yield* Effect.result(after.schedule(maintenance("gc"), defaults(-1)))).toMatchObject({
                _tag: "Failure",
            });
            expect(yield* after.nextDue).toBe(200);

            yield* Scope.close(lease, Exit.void);
            yield* after.forget(maintenance("gc"), "default");
            yield* after.register(maintenance("gc"), () => job.run);
            yield* after.ensure(maintenance("gc"), defaults(every(1000)));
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
                        yield* scheduler.register(maintenance("gc"), () =>
                            Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finish)))
                        );
                        yield* scheduler.schedule(maintenance("gc"), defaults(0));
                        yield* scheduler.start;
                        const pass = yield* Effect.forkChild(scheduler.runDue);
                        yield* Deferred.await(started);
                        if (replacement === null) yield* scheduler.cancel(maintenance("gc"), "default");
                        else yield* scheduler.schedule(maintenance("gc"), defaults(replacement));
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
                    yield* install(before, "absent", periodic(100, Effect.void));
                })
            );
            yield* advance(200);
            let healthy = 0;
            let recovered = 0;
            const scheduler = yield* make(tables);
            yield* install(
                scheduler,
                "healthy",
                periodic(
                    100,
                    Effect.sync(() => {
                        healthy++;
                    })
                )
            );
            yield* advance(100);
            expect(healthy).toBe(1);
            expect(yield* scheduler.nextDue).toBe(100);
            yield* scheduler.register(maintenance("absent"), () =>
                Effect.sync(() => {
                    recovered++;
                })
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
            const batch = Job.make({ name: "batch", payload: Schema.Int });
            yield* scheduler.register(batch, (value) =>
                Effect.sync(() => {
                    order.push(value);
                })
            );
            for (let i = 35; i > 0; i--)
                yield* scheduler.schedule(batch, { id: String(i), payload: i, at: i });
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
            const shared = yield* makeRuntime(tables, passiveAlarm());
            const runtime = yield* Runtime.make({
                tables,
                blobBytes: new MemoryBlobBytesStore(),
                scheduling: shared,
            }).pipe(Effect.provideService(RuntimePartition, { owner: "test", namespace: "custom" }));
            expect(runtime.scheduler).toBe(shared.scheduler);
            expect(runtime.schedulerHost).toBe(shared.schedulerHost);
        })
    ));

const automation = Job.make({
    name: "automation.dispatch.v1",
    payload: Schema.Struct({ automationId: Schema.NonEmptyString, revision: Schema.Int }),
});

test("a new host dispatches stored automations through one handler and skips stale or disabled definitions", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const definitions = Table.make<{ revision: number; enabled: boolean }>({ name: "automations" });
            const runs = Table.make<string>({ name: "runs" });
            const payload = { automationId: "report", revision: 1 };
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const { scheduler } = yield* makeRuntime(tables, passiveAlarm());
                    const transact = scheduler.transaction;
                    if (!transact) throw new Error("Expected a transactional scheduler");
                    yield* transact((tx, writes) =>
                        Effect.gen(function* () {
                            for (const id of ["report", "edited", "disabled"]) {
                                yield* tx.put(definitions, id, { revision: 1, enabled: true });
                                yield* writes.schedule(automation, {
                                    id,
                                    at: 50,
                                    payload: { ...payload, automationId: id },
                                });
                            }
                        })
                    );
                    const edit = transact((tx, writes) =>
                        Effect.gen(function* () {
                            yield* tx.put(definitions, "report", { revision: 2, enabled: true });
                            yield* writes.schedule(automation, {
                                id: "report",
                                at: 80,
                                payload: { ...payload, revision: 2 },
                            });
                            expect(yield* writes.get(automation, "report")).toMatchObject({ due: 80 });
                            return yield* Effect.fail("abort");
                        })
                    );
                    expect(yield* Effect.result(edit)).toMatchObject({ _tag: "Failure", failure: "abort" });
                    expect(yield* scheduler.get(automation, "report")).toMatchObject({ due: 50, payload });
                    yield* tables.put(definitions, "edited", { revision: 2, enabled: true });
                    yield* tables.put(definitions, "disabled", { revision: 1, enabled: false });
                })
            );

            yield* advance(100);
            const { scheduler, schedulerHost } = yield* makeRuntime(tables, passiveAlarm());
            yield* schedulerHost.register(automation, ({ automationId, revision }, execution) =>
                tables
                    .transaction((tx) =>
                        Effect.gen(function* () {
                            const current = yield* tx.get(definitions, automationId);
                            if (!current?.enabled || current.revision !== revision) return;
                            const key = JSON.stringify([
                                automation.name,
                                execution.id,
                                execution.generation,
                                execution.scheduledAt,
                            ]);
                            if (!(yield* tx.get(runs, key))) yield* tx.put(runs, key, automationId);
                        })
                    )
                    .pipe(
                        // Simulate a lost acknowledgement between queuing the run and finishing the schedule.
                        Effect.andThen(
                            automationId === "report" && execution.attempt === 1
                                ? Effect.interrupt
                                : Effect.void
                        )
                    )
            );
            yield* schedulerHost.start;
            const pass = yield* Effect.forkChild(schedulerHost.runDue);
            expect(Exit.isFailure(yield* Fiber.await(pass))).toBe(true);
            expect(yield* scheduler.get(automation, "report")).toMatchObject({
                status: "scheduled",
                attempt: 1,
            });
            yield* schedulerHost.runDue;
            expect((yield* tables.query(runs)).map((row) => row.value)).toEqual(["report"]);
            expect(yield* scheduler.get(automation, "report")).toMatchObject({
                status: "completed",
                payload,
                attempt: 2,
            });
        })
    ));

test("stored payloads are checked in both directions and incompatible code cannot consume a schedule", () =>
    run(
        Effect.gen(function* () {
            const scheduler = yield* make(yield* Memory.make(), passiveAlarm());
            const payload = { automationId: "report", revision: 1 };
            const options = { id: "morning", payload, at: 0 };
            yield* scheduler.schedule(automation, options);
            const rejected = yield* Effect.result(
                scheduler.schedule(automation, {
                    ...options,
                    payload: { ...payload, automationId: "" },
                })
            );
            expect(rejected._tag).toBe("Failure");
            const incompatible = maintenance(automation.name);
            const deliveries: string[] = [];
            const other = maintenance("other");
            yield* scheduler.register(other, () => Effect.fail("failed job"));
            yield* scheduler.schedule(other, defaults(0));
            yield* Effect.scoped(
                Effect.gen(function* () {
                    yield* scheduler.register(incompatible, () =>
                        Effect.sync(() => {
                            deliveries.push("wrong");
                        })
                    );
                    yield* scheduler.start;
                    yield* scheduler.runDue;
                    expect(yield* scheduler.get(other, "default")).toMatchObject({ status: "failed" });
                    expect((yield* Effect.result(scheduler.get(incompatible, options.id)))._tag).toBe(
                        "Failure"
                    );
                    expect(yield* scheduler.get(automation, options.id)).toMatchObject({
                        status: "scheduled",
                        payload,
                        attempt: 0,
                    });
                })
            );
            yield* scheduler.register(automation, (ref) =>
                Effect.sync(() => {
                    deliveries.push(ref.automationId);
                })
            );
            yield* scheduler.runDue;
            expect(deliveries).toEqual(["report"]);
        })
    ));

test("cancellation and deletion affect only the exact job name and instance ID", () =>
    run(
        Effect.gen(function* () {
            const scheduler = yield* make(yield* Memory.make(), passiveAlarm());
            const first = maintenance("a:b");
            const second = maintenance("a");
            const seen: string[] = [];
            for (const job of [first, second]) {
                yield* scheduler.register(job, (_, { id }) =>
                    Effect.sync(() => {
                        seen.push(id);
                    })
                );
                for (const id of ["c", "b:c"]) yield* scheduler.schedule(job, { id, payload: null, at: 0 });
            }
            yield* scheduler.cancel(first, "c");
            yield* scheduler.forget(first, "b:c");
            yield* scheduler.start;
            yield* scheduler.runDue;
            expect(seen.sort()).toEqual(["b:c", "c"]);
            expect(yield* scheduler.get(first, "c")).toEqual({ status: "cancelled" });
            expect(yield* scheduler.get(first, "b:c")).toBeUndefined();
            expect(yield* scheduler.get(second, "b:c")).toMatchObject({ status: "completed" });
        })
    ));

test("interrupting an edit rolls it back and releases the scheduler for the next edit", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const scheduler = yield* make(tables, passiveAlarm());
            const transaction = scheduler.transaction;
            if (!transaction) throw new Error("Expected a transactional scheduler");
            const job = maintenance("edit");
            const staged = yield* Deferred.make<void>();
            const edit = yield* Effect.forkChild(
                transaction((_, writes) =>
                    Effect.gen(function* () {
                        yield* writes.schedule(job, defaults(1));
                        yield* Deferred.succeed(staged, undefined);
                        yield* Effect.never;
                    })
                )
            );
            yield* Deferred.await(staged);
            yield* Fiber.interrupt(edit);
            expect(yield* scheduler.get(job, "default")).toBeUndefined();
            // Reject a nested scheduler call before waiting on our own lock.
            expect((yield* Effect.result(transaction(() => scheduler.cancel(job, "default"))))._tag).toBe(
                "Failure"
            );
            yield* scheduler.ensure(job, defaults(2));
            expect(yield* scheduler.nextDue).toBe(2);
        })
    ));
