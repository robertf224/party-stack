import { OntologyStorageError } from "@party-stack/ontology-storage";
import { Cause, Clock, Context, Effect, Exit, Scope, Semaphore } from "effect";
import { makeProcessAlarm, type Alarm } from "./Alarm.js";
import {
    decode,
    describeSchedule,
    failure,
    keyOf,
    keyFor,
    schedules,
    writer,
    type Changes,
    type Stored,
} from "./scheduleStore.js";
import type { JobExecution, SchedulerHostService, SchedulerService, Scheduling } from "./Job.js";
import type { RuntimeError } from "./RuntimeError.js";
import type { TablesService } from "@party-stack/ontology-storage/tables";

const batchSize = 32;
const currentWriter = Context.Reference<SchedulerService | undefined>(
    "@party-stack/runtime/Scheduler/currentWriter",
    { defaultValue: () => undefined }
);
type Active = Extract<Stored, { status: "scheduled" }>;
interface Handler {
    readonly blocked: WeakSet<Active>;
    readonly prepare: (
        payload: string
    ) => Effect.Effect<(context: JobExecution) => Effect.Effect<void, unknown>, RuntimeError>;
}

/** One writer per partition. Caches the partition's schedules in memory. */
export const makeScheduler = Effect.fnUntraced(function* (
    tables: TablesService,
    native?: Alarm
): Effect.fn.Return<Scheduling, never, Scope.Scope> {
    const scope = yield* Effect.scope;
    const alarm = native ?? (yield* makeProcessAlarm());
    const state = yield* Semaphore.make(1);
    const running = yield* Semaphore.make(1);
    const handlers = new Map<string, Handler>();
    const records = new Map<string, Stored>();
    const missing = new Set<string>();
    const warnMissing = (name: string) =>
        Effect.suspend(() => {
            if (missing.has(name)) return Effect.void;
            missing.add(name);
            return Effect.logWarning("Missing scheduled handler", { name });
        });
    let loaded = false;
    let started = false;
    let closed = false;
    const check = Effect.suspend(() =>
        closed ? Effect.fail(failure("scheduler.closed")(new Error("This Runtime is closed."))) : Effect.void
    );
    // Read once, under the state lock. Unused runtimes perform no scheduling I/O.
    const load = Effect.gen(function* () {
        if (loaded) return;
        const rows = yield* tables
            .read((tx) => tx.query(schedules))
            .pipe(Effect.mapError(failure("scheduler.load")));
        for (const { key, value } of rows) {
            if (key !== keyOf(value.name, value.id))
                return yield* failure("scheduler.load")(new Error("Invalid schedule key."));
            records.set(key, value);
        }
        loaded = true;
    });
    const exclusive = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.flatMap(currentWriter, (active) =>
            active === scheduler
                ? Effect.fail(
                      failure("scheduler.transaction")(
                          new Error("Use the supplied schedule writer inside a transaction.")
                      )
                  )
                : state.withPermits(1)(check.pipe(Effect.andThen(load), Effect.andThen(effect)))
        );
    const locked = <A, E>(effect: Effect.Effect<A, E>) => exclusive(Effect.uninterruptible(effect));
    const earliest = (now?: number) => {
        let next: number | null = null;
        for (const row of records.values()) {
            if (row.status !== "scheduled") continue;
            const { name, due } = row;
            // An overdue missing handler cannot make progress until code is installed.
            if (
                now !== undefined &&
                due <= now &&
                (!handlers.has(name) || handlers.get(name)?.blocked.has(row))
            )
                continue;
            if (next === null || due < next) next = due;
        }
        return next;
    };
    const arm = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const at = earliest(now);
        if ((yield* alarm.get) !== at) yield* alarm.set(at);
    });
    const rearm = Effect.suspend(() => (started ? arm : Effect.void));
    const save = Effect.fnUntraced(function* (key: string, record: Stored) {
        yield* tables
            .transaction((tx) => tx.put(schedules, key, record))
            .pipe(Effect.mapError(failure("scheduler.save")));
        records.set(key, record);
    });

    const transaction: NonNullable<SchedulerService["transaction"]> = (body) =>
        exclusive(
            Effect.uninterruptibleMask((restore) =>
                Effect.gen(function* () {
                    const { result, changes } = yield* tables
                        .transaction((tx) => {
                            const changes: Changes = new Map();
                            return restore(body(tx, writer(tx, changes))).pipe(
                                Effect.provideService(currentWriter, scheduler),
                                Effect.map((result) => ({ result, changes }))
                            );
                        })
                        .pipe(
                            Effect.mapError((error) =>
                                error instanceof OntologyStorageError
                                    ? failure("scheduler.transaction")(error)
                                    : error
                            )
                        );
                    for (const [key, row] of changes) {
                        if (row) records.set(key, row);
                        else records.delete(key);
                    }
                    yield* rearm;
                    return result;
                })
            )
        );
    const scheduler: SchedulerService = {
        guarantee: alarm.guarantee,
        transaction,
        schedule: (job, options) => transaction((_, writes) => writes.schedule(job, options)),
        ensure: (job, options) => transaction((_, writes) => writes.ensure(job, options)),
        cancel: (job, id) => transaction((_, writes) => writes.cancel(job, id)),
        forget: (job, id) => transaction((_, writes) => writes.forget(job, id)),
        get: (job, id) =>
            locked(
                keyFor(job.name, id).pipe(Effect.flatMap((key) => describeSchedule(job, records.get(key))))
            ),
    };

    const register: SchedulerHostService["register"] = (job, run) => {
        const { name } = job;
        return Effect.acquireRelease(
            locked(
                Effect.gen(function* () {
                    if (!name || handlers.has(name))
                        return yield* failure("scheduler.register")(
                            new Error("Expected a unique nonempty job name.")
                        );
                    const entry: Handler = {
                        blocked: new WeakSet(),
                        prepare: (payload) =>
                            decode(job, payload).pipe(
                                Effect.map((value) => (context) => Effect.suspend(() => run(value, context)))
                            ),
                    };
                    handlers.set(name, entry);
                    yield* rearm.pipe(Effect.onError(() => Effect.sync(() => handlers.delete(name))));
                    missing.delete(name);
                    return entry;
                })
            ),
            (entry) =>
                state.withPermits(1)(
                    Effect.sync(() => {
                        if (handlers.get(name) === entry) handlers.delete(name);
                    })
                )
        ).pipe(Effect.asVoid);
    };

    const dispatch = Effect.fnUntraced(function* (key: string, record: Active, handler: Handler) {
        const current = (row: Active) =>
            !closed && handlers.get(row.name) === handler && records.get(key) === row;
        if (!current(record)) return;
        // Keep incompatible payloads for a corrected handler or a replacement schedule.
        const prepared = yield* Effect.result(handler.prepare(record.payload));
        if (prepared._tag === "Failure") {
            handler.blocked.add(record);
            yield* Effect.logWarning("Incompatible scheduled payload", { job: record.name });
            return;
        }
        const claimed = yield* locked(
            Effect.gen(function* () {
                if (!current(record)) return;
                const next = { ...record, attempt: record.attempt + 1 };
                yield* save(key, next);
                return next;
            })
        );
        if (!claimed || !current(claimed)) return;
        const { id, generation, due, attempt, everyMs } = claimed;
        const result = yield* Effect.exit(prepared.success({ id, generation, scheduledAt: due, attempt }));
        if (Exit.isFailure(result)) {
            if (Cause.hasInterrupts(result.cause)) return yield* Effect.interrupt;
            yield* Effect.logWarning("Scheduled job failed", { job: record.name, generation, attempt });
        }
        yield* locked(
            Effect.gen(function* () {
                if (!current(claimed)) return;
                if (everyMs === null) {
                    yield* save(key, {
                        ...claimed,
                        status: Exit.isSuccess(result) ? "completed" : "failed",
                        due: null,
                        everyMs: null,
                    });
                } else {
                    // Clock corrections must not reuse a previous occurrence key.
                    const next = Math.max(due, yield* Clock.currentTimeMillis) + everyMs;
                    if (!Number.isSafeInteger(next))
                        return yield* failure("scheduler.next")(new Error("Deadline overflow."));
                    yield* save(key, { ...claimed, attempt: 0, due: next });
                }
            })
        );
    });
    const runDue = running.withPermits(1)(
        Effect.gen(function* () {
            const ready = yield* locked(
                Effect.gen(function* () {
                    if (!started)
                        return yield* failure("scheduler.start")(
                            new Error("Start the scheduler before dispatch.")
                        );
                    const now = yield* Clock.currentTimeMillis;
                    const work = [];
                    for (const [key, record] of records) {
                        if (record.status !== "scheduled" || record.due > now) continue;
                        const handler = handlers.get(record.name);
                        if (!handler) yield* warnMissing(record.name);
                        else if (!handler.blocked.has(record)) work.push({ key, handler, record });
                    }
                    return work.sort((a, b) => a.record.due - b.record.due).slice(0, batchSize);
                })
            );
            for (const { key, record, handler } of ready) yield* dispatch(key, record, handler);
            yield* locked(arm);
        })
    );
    const start = locked(
        Effect.gen(function* () {
            if (started) return yield* arm;
            for (const record of records.values()) {
                if (record.due !== null && !handlers.has(record.name)) yield* warnMissing(record.name);
            }
            const lease = yield* Scope.fork(scope);
            yield* alarm.onWake(runDue).pipe(
                Scope.provide(lease),
                Effect.andThen(arm),
                Effect.onError(() => Scope.close(lease, Exit.void))
            );
            started = true;
        })
    );
    yield* Effect.addFinalizer(() =>
        state.withPermits(1)(
            Effect.sync(() => {
                closed = true;
                handlers.clear();
                records.clear();
                missing.clear();
                // Only explicit schedule mutations cancel durable wakes. Local timers own their fibers.
            })
        )
    );
    return {
        scheduler,
        schedulerHost: { register, start, runDue, nextDue: locked(Effect.sync(() => earliest())) },
    };
});
