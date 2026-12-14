import {
    makeOntologyStorage,
    makeStorageModel,
    OntologyStorageError,
    StorageError,
} from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Table, type TablesService } from "@party-stack/ontology-storage/tables";
import { Clock, Deferred, Effect, Exit, Fiber, Layer, Schema, Scope } from "effect";
import { TestClock } from "effect/testing";
import { expect, test } from "vite-plus/test";
import { JobDefinition, type JobExecution } from "./JobDefinition.js";
import { MemoryBlobBytesStore } from "./memory/MemoryBlobBytesStore.js";
import { Runtime, RuntimeError, type RuntimeService } from "./Runtime.js";
import { RuntimePartition } from "./RuntimePartition.js";
import { Scheduler, SchedulerHost } from "./Scheduler.js";
import type { MakeAlarm } from "./Alarm.js";
import type { RuntimeOptions } from "./types.js";

const make = (tables: TablesService, scheduling?: RuntimeOptions["scheduling"]) =>
    Runtime.make({ tables, blobBytes: new MemoryBlobBytesStore(), scheduling }).pipe(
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
const periodic = (
    runtime: RuntimeService,
    name: string,
    everyMs: number,
    work: Effect.Effect<void, unknown>
) =>
    Scheduler.periodic({ name, everyMs, run: work }).pipe(
        Effect.provideService(Scheduler, runtime.scheduler),
        Effect.provideService(SchedulerHost, runtime.schedulerHost)
    );
const task = JobDefinition.make({ name: "work", payload: Schema.Null });
const defaults = (at: number) => ({ id: "default", payload: null, at });
const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));
const advance = (ms: number) => TestClock.adjust(ms).pipe(Effect.andThen(settle));
const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
    Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(TestClock.layer())));

test("maintenance retains its first deadline across restart, catches up once and continues after failure", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const times: number[] = [];
            const install = Effect.gen(function* () {
                const runtime = yield* make(tables);
                yield* periodic(
                    runtime,
                    "gc",
                    1000,
                    Effect.gen(function* () {
                        times.push(yield* Clock.currentTimeMillis);
                        if (times.length === 1) yield* Effect.fail("transient");
                    })
                );
                yield* runtime.schedulerHost.start;
            });
            yield* Effect.scoped(install);
            yield* advance(6000);
            expect(times).toEqual([]);
            yield* install;
            yield* settle;
            expect(times).toEqual([6000]);
            yield* advance(999);
            expect(times).toHaveLength(1);
            yield* advance(1);
            expect(times).toEqual([6000, 7000]);
        })
    ));

test("a steady job progresses while other jobs arrive, sleep and fail", () =>
    run(
        Effect.gen(function* () {
            const runtime = yield* make(yield* Memory.make());
            const times: number[] = [];
            yield* periodic(
                runtime,
                "steady",
                1000,
                Effect.gen(function* () {
                    times.push(yield* Clock.currentTimeMillis);
                })
            );
            yield* runtime.schedulerHost.register(task, (_, { id }) =>
                Number(id) % 2 ? Effect.fail("churn") : Effect.sleep(30)
            );
            yield* runtime.schedulerHost.start;
            for (let tick = 1; tick <= 100; tick++) {
                yield* runtime.scheduler.schedule(task, { ...defaults(tick * 100 - 50), id: String(tick) });
                yield* advance(100);
                expect(times.length).toBe(Math.floor(tick / 10));
            }
            expect(times.slice(0, 3)).toEqual([1000, 2000, 3000]);
        })
    ));

test("startup binds once after registration, retries arm failure and preserves a durable wake across eviction", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const { state, bind, fire } = platform();
            let calls = 0;
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const { scheduler, schedulerHost } = yield* make(tables, bind);
                    yield* scheduler.schedule(task, defaults(100));
                    yield* schedulerHost.register(task, () => Effect.void);
                    expect(state.binds).toBe(0);
                    state.fail = true;
                    expect((yield* Effect.result(schedulerHost.start))._tag).toBe("Failure");
                    state.fail = false;
                    yield* schedulerHost.start;
                    yield* schedulerHost.start;
                    expect(state.binds).toBe(1);
                    expect(state.at).toBe(100);
                })
            );
            yield* advance(200);
            expect(state.at).toBe(100);
            const { scheduler, schedulerHost } = yield* make(tables, bind);
            yield* schedulerHost.register(task, () =>
                Effect.sync(() => {
                    calls++;
                })
            );
            yield* schedulerHost.start;
            expect(state.writes).toBe(1);
            yield* fire;
            yield* fire;
            expect(calls).toBe(1);
            expect(yield* scheduler.get(task, "default")).toBeUndefined();
            expect(state.at).toBeNull();
        })
    ));

test("detached overdue work does not hot loop or block another handler and catches up when rebound", () =>
    run(
        Effect.gen(function* () {
            const { bind, fire, state } = platform();
            const { scheduler, schedulerHost } = yield* make(yield* Memory.make(), bind);
            const other = JobDefinition.make({ name: "other", payload: Schema.Null });
            const seen: string[] = [];
            yield* Effect.scoped(schedulerHost.register(task, () => Effect.void));
            yield* schedulerHost.register(other, () =>
                Effect.sync(() => {
                    seen.push("other");
                })
            );
            yield* scheduler.schedule(task, defaults(1));
            yield* scheduler.schedule(other, defaults(2));
            yield* schedulerHost.start;
            yield* advance(1);
            yield* fire;
            expect(state.at).toBe(2);
            yield* advance(1);
            yield* fire;
            expect(state.at).toBeNull();
            yield* schedulerHost.register(task, () =>
                Effect.sync(() => {
                    seen.push("task");
                })
            );
            expect(state.at).toBe(1);
            yield* fire;
            expect(seen).toEqual(["other", "task"]);
        })
    ));

test("concurrent registrations have a single owner and closing it permits a new binding", () =>
    run(
        Effect.gen(function* () {
            const { schedulerHost } = yield* make(yield* Memory.make());
            const install = schedulerHost.register(task, () => Effect.void);
            const results = yield* Effect.scoped(
                Effect.all([Effect.result(install), Effect.result(install)], { concurrency: 2 })
            );
            expect(results.map((r) => r._tag).sort()).toEqual(["Failure", "Success"]);
            yield* install;
        })
    ));

test("a completion or returned next deadline cannot overwrite an edit, cancellation or new handler", () =>
    run(
        Effect.gen(function* () {
            for (const replacement of ["cancel", "edit", "same", "handler"] as const) {
                const tables = yield* Memory.make();
                const { bind, fire, state } = platform();
                const { scheduler, schedulerHost } = yield* make(tables, bind);
                const started = yield* Deferred.make<void>();
                const finish = yield* Deferred.make<void>();
                const lease = yield* Scope.fork(yield* Effect.scope);
                yield* schedulerHost
                    .register(task, () =>
                        Effect.gen(function* () {
                            yield* Deferred.succeed(started, undefined);
                            yield* Deferred.await(finish);
                            return { nextAt: 1000 };
                        })
                    )
                    .pipe(Scope.provide(lease));
                yield* scheduler.schedule(task, defaults(0));
                yield* schedulerHost.start;
                const pass = yield* Effect.forkChild(fire);
                yield* Deferred.await(started);
                if (replacement === "handler") {
                    yield* Scope.close(lease, Exit.void);
                    yield* schedulerHost.register(task, () => Effect.void);
                } else if (replacement === "cancel") yield* scheduler.cancel(task, "default");
                else yield* scheduler.schedule(task, defaults(replacement === "edit" ? 5000 : 0));
                yield* Deferred.succeed(finish, undefined);
                yield* Fiber.join(pass);
                const expected = replacement === "cancel" ? null : replacement === "edit" ? 5000 : 0;
                expect(state.at).toBe(expected);
                expect((yield* scheduler.get(task, "default"))?.at ?? null).toBe(expected);
            }
        })
    ));

test("concurrent wakes serialize and a missed rearm does not repeat completed work", () =>
    run(
        Effect.gen(function* () {
            const { bind, fire, state } = platform();
            const { scheduler, schedulerHost } = yield* make(yield* Memory.make(), bind);
            const started = yield* Deferred.make<void>();
            const finish = yield* Deferred.make<void>();
            let calls = 0;
            yield* schedulerHost.register(task, () =>
                Effect.gen(function* () {
                    calls++;
                    yield* Deferred.succeed(started, undefined);
                    yield* Deferred.await(finish);
                })
            );
            yield* scheduler.schedule(task, defaults(0));
            yield* scheduler.schedule(task, { ...defaults(500), id: "later" });
            yield* schedulerHost.start;
            const pass = yield* Effect.forkChild(Effect.result(fire));
            yield* Deferred.await(started);
            const again = yield* Effect.forkChild(Effect.result(fire));
            state.fail = true;
            yield* Deferred.succeed(finish, undefined);
            expect((yield* Fiber.join(pass))._tag).toBe("Failure");
            expect((yield* Fiber.join(again))._tag).toBe("Failure");
            state.fail = false;
            yield* fire;
            expect(calls).toBe(1);
            expect(state.at).toBe(500);
        })
    ));

test("a bounded wake leaves the oldest remaining deadline armed", () =>
    run(
        Effect.gen(function* () {
            const { bind, fire, state } = platform();
            const { scheduler, schedulerHost } = yield* make(yield* Memory.make(), bind);
            const order: number[] = [];
            const batch = JobDefinition.make({ name: "batch", payload: Schema.Int });
            yield* schedulerHost.register(batch, (value) =>
                Effect.sync(() => {
                    order.push(value);
                })
            );
            for (let i = 35; i > 0; i--)
                yield* scheduler.schedule(batch, { id: String(i), payload: i, at: i });
            yield* schedulerHost.start;
            yield* advance(40);
            yield* fire;
            expect(order).toHaveLength(32);
            expect(state.at).toBe(33);
            yield* fire;
            expect(order).toEqual(Array.from({ length: 35 }, (_, i) => i + 1));
            expect(state.at).toBeNull();
        })
    ));

const automation = JobDefinition.make({
    name: "automation.dispatch.v1",
    payload: Schema.Struct({ automationId: Schema.NonEmptyString, revision: Schema.Int }),
});
const report = { id: "morning", payload: { automationId: "report", revision: 1 }, at: 50 };

test("a trigger joins the application's table transaction and only committed changes can arm the alarm", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const { state, bind } = platform();
            const { scheduler, schedulerHost } = yield* make(tables, bind);
            const model = yield* makeStorageModel({
                namespace: "triggers",
                ir: {
                    types: [],
                    functions: [],
                    linkTypes: [],
                    actionTypes: [],
                    objectTypes: [
                        {
                            name: "Automation",
                            displayName: "Automation",
                            pluralDisplayName: "Automations",
                            primaryKey: "id",
                            properties: [
                                { name: "id", displayName: "ID", type: { kind: "string", value: {} } },
                                {
                                    name: "revision",
                                    displayName: "Revision",
                                    type: { kind: "integer", value: {} },
                                },
                            ],
                        },
                    ],
                },
            });
            const storage = makeOntologyStorage(model, tables);
            const definitions = model.objects.Automation!;
            yield* schedulerHost.start;
            const edit = (revision: number, at: number) =>
                Effect.gen(function* () {
                    yield* storage.put(definitions, { id: "report", revision });
                    yield* scheduler.schedule(automation, {
                        ...report,
                        payload: { ...report.payload, revision },
                        at,
                    });
                    expect(yield* scheduler.get(automation, report.id)).toMatchObject({
                        at,
                        payload: { revision },
                    });
                });
            yield* storage.transaction(() =>
                edit(1, 50).pipe(
                    Effect.tap(() =>
                        Effect.sync(() => {
                            expect(state.at).toBeNull();
                        })
                    )
                )
            );
            expect(state.at).toBe(50);
            const abort = edit(2, 10).pipe(Effect.andThen(Effect.fail("abort")));
            expect(yield* Effect.flip(storage.withTransaction(abort))).toBe("abort");
            expect(state.writes).toBe(1);
            expect(yield* storage.get(definitions, "report")).toEqual({ id: "report", revision: 1 });
            expect(yield* scheduler.get(automation, report.id)).toEqual(report);
            const staged = yield* Deferred.make<void>();
            const fiber = yield* Effect.forkChild(
                tables.withTransaction(
                    scheduler
                        .cancel(automation, report.id)
                        .pipe(
                            Effect.andThen(Deferred.succeed(staged, undefined)),
                            Effect.andThen(Effect.never)
                        )
                )
            );
            yield* Deferred.await(staged);
            yield* Fiber.interrupt(fiber);
            expect(yield* scheduler.get(automation, report.id)).toEqual(report);
            expect(state.at).toBe(50);
            yield* tables.transaction(() => scheduler.cancel(automation, report.id));
            expect(state.at).toBeNull();
        })
    ));

test("an alarm outage after commit retries arming without replaying a business write", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const { state, bind } = platform();
            const { scheduler, schedulerHost } = yield* make(tables, bind);
            yield* schedulerHost.start;
            state.fail = true;
            yield* tables.withTransaction(scheduler.schedule(task, defaults(5000)));
            expect(yield* scheduler.get(task, "default")).toEqual(defaults(5000));
            expect(state.at).toBeNull();
            state.fail = false;
            yield* advance(1000);
            expect(state.at).toBe(5000);
        })
    ));

test("a new host dispatches stored triggers, skips disabled and stale definitions and deduplicates interrupted runs", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const definitions = Table.make<{ revision: number; enabled: boolean }>({ name: "definitions" });
            const runs = Table.make<string>({ name: "runs" });
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const { scheduler } = yield* make(tables);
                    for (const id of ["report", "edited", "disabled"]) {
                        yield* tables.withTransaction(
                            Effect.gen(function* () {
                                yield* tables.put(definitions, id, { revision: 1, enabled: true });
                                yield* scheduler.schedule(automation, {
                                    id,
                                    at: 50,
                                    payload: { automationId: id, revision: 1 },
                                });
                            })
                        );
                    }
                    yield* tables.put(definitions, "edited", { revision: 2, enabled: true });
                    yield* tables.put(definitions, "disabled", { revision: 1, enabled: false });
                })
            );
            yield* advance(100);
            const { bind, fire } = platform();
            const deliveries: JobExecution[] = [];
            const install = Effect.gen(function* () {
                const { schedulerHost, scheduler } = yield* make(tables, bind);
                yield* schedulerHost.register(automation, ({ automationId, revision }, execution) =>
                    Effect.gen(function* () {
                        const inserted = yield* tables.transaction((tx) =>
                            Effect.gen(function* () {
                                const current = yield* tx.get(definitions, automationId);
                                if (!current?.enabled || current.revision !== revision) return false;
                                deliveries.push(execution);
                                return yield* tx.insert(runs, execution.occurrenceId, automationId);
                            })
                        );
                        // The first process dies after the queue commit, before acknowledging delivery.
                        if (inserted && execution.attempt === 1 && deliveries.length === 1)
                            yield* Effect.interrupt;
                    })
                );
                yield* schedulerHost.start;
                return scheduler;
            });
            yield* Effect.scoped(
                Effect.gen(function* () {
                    yield* install;
                    const pass = yield* Effect.forkChild(fire);
                    expect(Exit.isFailure(yield* Fiber.await(pass))).toBe(true);
                })
            );
            const scheduler = yield* install;
            yield* fire;
            expect((yield* tables.query(runs)).map((row) => row.value)).toEqual(["report"]);
            expect(deliveries[0]).toMatchObject({ id: "report", scheduledAt: 50, attempt: 1 });
            expect(deliveries[1]).toEqual({ ...deliveries[0], attempt: 2 });
            expect(yield* scheduler.get(automation, "report")).toBeUndefined();
            yield* scheduler.schedule(automation, { ...report, id: "report" });
            yield* fire;
            expect(deliveries[2]!.occurrenceId).not.toBe(deliveries[0]!.occurrenceId);
            expect(deliveries[2]!.attempt).toBe(1);
        })
    ));

test("mismatched payloads cannot replace or consume an existing schedule", () =>
    run(
        Effect.gen(function* () {
            const { bind, fire, state } = platform();
            const { scheduler, schedulerHost } = yield* make(yield* Memory.make(), bind);
            yield* scheduler.schedule(automation, report);
            const invalid = { ...report, payload: { ...report.payload, automationId: "" } };
            expect((yield* Effect.result(scheduler.schedule(automation, invalid)))._tag).toBe("Failure");
            const incompatible = JobDefinition.make({ name: automation.name, payload: Schema.Null });
            let calls = 0;
            yield* Effect.scoped(
                Effect.gen(function* () {
                    yield* schedulerHost.register(incompatible, () =>
                        Effect.sync(() => {
                            calls++;
                        })
                    );
                    yield* schedulerHost.start;
                    yield* advance(50);
                    yield* fire;
                    expect(state.at).toBeNull();
                    expect((yield* Effect.result(scheduler.get(incompatible, report.id)))._tag).toBe(
                        "Failure"
                    );
                    expect(yield* scheduler.get(automation, report.id)).toEqual(report);
                })
            );
            yield* schedulerHost.register(automation, () =>
                Effect.sync(() => {
                    calls++;
                })
            );
            expect(state.at).toBe(50);
            yield* fire;
            expect(calls).toBe(1);
        })
    ));

test("only the exact job and instance pair is replaced or deleted", () =>
    run(
        Effect.gen(function* () {
            const { scheduler } = yield* make(yield* Memory.make());
            const a = JobDefinition.make({ name: "a:b", payload: Schema.Null });
            const b = JobDefinition.make({ name: "a", payload: Schema.Null });
            for (const job of [a, b])
                for (const id of ["c", "b:c"]) yield* scheduler.schedule(job, { id, at: 100, payload: null });
            yield* scheduler.cancel(a, "c");
            yield* scheduler.schedule(a, { id: "b:c", payload: null, at: 200 });
            expect(yield* scheduler.get(a, "c")).toBeUndefined();
            expect((yield* scheduler.get(a, "b:c"))?.at).toBe(200);
            expect((yield* scheduler.get(b, "b:c"))?.at).toBe(100);
            expect((yield* scheduler.get(b, "c"))?.at).toBe(100);
        })
    ));

test("invalid intervals and deadlines cannot replace pending work", () =>
    run(
        Effect.gen(function* () {
            const runtime = yield* make(yield* Memory.make());
            yield* runtime.scheduler.schedule(task, defaults(500));
            for (const ms of [-1, 0.5, NaN, Infinity]) {
                expect((yield* Effect.result(runtime.scheduler.schedule(task, defaults(ms))))._tag).toBe(
                    "Failure"
                );
                expect((yield* Effect.result(periodic(runtime, "gc", ms, Effect.void)))._tag).toBe("Failure");
            }
            expect((yield* Effect.result(periodic(runtime, "gc", 0, Effect.void)))._tag).toBe("Failure");
            expect((yield* runtime.scheduler.get(task, "default"))?.at).toBe(500);
        })
    ));

test("both service layers share the acquired platform scheduler", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const platformRuntime = yield* make(tables);
            const runtime = yield* make(tables, platformRuntime);
            const services = Layer.merge(Scheduler.layer, SchedulerHost.layer).pipe(
                Layer.provide(Layer.succeed(Runtime, runtime))
            );
            yield* Effect.gen(function* () {
                expect(yield* Scheduler).toBe(platformRuntime.scheduler);
                expect(yield* SchedulerHost).toBe(platformRuntime.schedulerHost);
            }).pipe(Effect.provide(services));
        })
    ));

test("a lost completion reaches native wake retry and the process timer retries it automatically", () =>
    run(
        Effect.gen(function* () {
            for (const native of [true, false])
                yield* Effect.scoped(
                    Effect.gen(function* () {
                        const memory = yield* Memory.make();
                        let fail = false;
                        const tables: TablesService = {
                            ...memory,
                            transaction: (body) =>
                                Effect.suspend(() =>
                                    fail
                                        ? Effect.fail(
                                              new OntologyStorageError({
                                                  operation: "test",
                                                  reason: new StorageError({
                                                      backend: "sql",
                                                      message: "offline",
                                                      retryable: true,
                                                  }),
                                              })
                                          )
                                        : memory.transaction(body)
                                ),
                        };
                        const { bind, fire } = platform();
                        const { scheduler, schedulerHost } = yield* make(tables, native ? bind : undefined);
                        const calls: JobExecution[] = [];
                        yield* schedulerHost.register(task, (_, execution) =>
                            Effect.sync(() => {
                                calls.push(execution);
                                fail = calls.length === 1;
                            })
                        );
                        yield* scheduler.schedule(task, defaults((yield* Clock.currentTimeMillis) + 100));
                        yield* schedulerHost.start;
                        yield* advance(100);
                        const result = native ? yield* Effect.result(fire) : undefined;
                        expect(result?._tag).toBe(native ? "Failure" : undefined);
                        expect(calls).toHaveLength(1);
                        fail = false;
                        if (native) yield* fire;
                        else yield* advance(1000);
                        expect(yield* scheduler.get(task, "default")).toBeUndefined();
                        expect(calls[1]).toEqual({ ...calls[0], attempt: 2 });
                    })
                );
        })
    ));
