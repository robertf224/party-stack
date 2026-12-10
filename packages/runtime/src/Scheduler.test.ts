import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import { expect, test } from "vite-plus/test";
import { MemoryBlobBytesStore } from "./memory/MemoryBlobBytesStore.js";
import { Runtime } from "./Runtime.js";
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
            let wake: Effect.Effect<void> | undefined;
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
