import { Table } from "@party-stack/ontology-storage/tables";
import { Cause, Clock, Effect, Exit, Scope, Semaphore } from "effect";
import { makeProcessAlarm, type Alarm, type AlarmGuarantee } from "./Alarm.js";
import { RuntimeError } from "./RuntimeError.js";
import type { TablesService } from "@party-stack/ontology-storage/tables";

export interface ScheduledJob {
    /** Pure calculation for ensure and after each attempt. Return null to go dormant. */
    readonly next: (now: number) => number | null;
    /** One bounded, repeat-safe pass. Job failures are logged and follow the normal schedule. */
    readonly run: Effect.Effect<void, unknown>;
}

export interface SchedulerService {
    readonly guarantee: AlarmGuarantee;
    /** Bind code for this Scope. Neither binding nor detaching changes stored intent. */
    readonly register: (name: string, job: ScheduledJob) => Effect.Effect<void, RuntimeError, Scope.Scope>;
    /** Initialize from the handler's next(now) only when absent. A cancellation survives ensure. */
    readonly ensure: (name: string) => Effect.Effect<void, RuntimeError>;
    /** Replace the registered job's deadline in epoch milliseconds, including after cancellation. */
    readonly schedule: (name: string, at: number) => Effect.Effect<void, RuntimeError>;
    /** Persist a disabled schedule, even before first use. */
    readonly cancel: (name: string) => Effect.Effect<void, RuntimeError>;
    /** Delete a detached job's record. A later ensure can initialize it again. */
    readonly forget: (name: string) => Effect.Effect<void, RuntimeError>;
    /** Host startup barrier. Call after installing handlers. Safe to repeat. */
    readonly start: Effect.Effect<void, RuntimeError>;
    /** Dispatch one bounded batch, then rearm. Requires start. */
    readonly runDue: Effect.Effect<void, RuntimeError>;
    /** Earliest persisted deadline, even when its handler is detached. */
    readonly nextDue: Effect.Effect<number | null, RuntimeError>;
}

type Deadline = { readonly due: number | null };
const deadlines = Table.make<Deadline>({ name: "party-stack:scheduler" });
const batchSize = 32;
const failure = (operation: string) => (cause: unknown) => new RuntimeError({ operation, cause });
const validate = (at: number) => {
    if (!Number.isSafeInteger(at) || at < 0)
        throw new Error("A deadline must be a non-negative safe integer.");
    return at;
};

/** One writer per partition. Only the small set of maintenance schedules is cached here. */
export const makeScheduler = Effect.fnUntraced(function* (
    tables: TablesService,
    native?: Alarm
): Effect.fn.Return<SchedulerService, never, Scope.Scope> {
    const scope = yield* Effect.scope;
    const alarm = native ?? (yield* makeProcessAlarm());
    const state = yield* Semaphore.make(1);
    const running = yield* Semaphore.make(1);
    const handlers = new Map<string, { job: ScheduledJob }>();
    const records = new Map<string, Deadline>();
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
            .read((tx) => tx.query(deadlines))
            .pipe(Effect.mapError(failure("scheduler.load")));
        yield* Effect.try({
            try: () => {
                for (const { key, value } of rows) {
                    if (typeof key !== "string") throw new Error("Invalid schedule name.");
                    if (value.due !== null) validate(value.due);
                }
            },
            catch: failure("scheduler.load"),
        });
        for (const { key, value } of rows) records.set(String(key), value);
        loaded = true;
    });
    const locked = <A>(effect: Effect.Effect<A, RuntimeError>) =>
        state.withPermits(1)(
            check.pipe(Effect.andThen(load), Effect.andThen(effect), Effect.uninterruptible)
        );
    const earliest = (now?: number) => {
        let next: number | null = null;
        for (const [name, { due }] of records) {
            if (due === null) continue;
            // An overdue missing handler cannot make progress until code is installed.
            if (now !== undefined && due <= now && !handlers.has(name)) continue;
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
    const save = Effect.fnUntraced(function* (name: string, due: number | null) {
        const record = { due };
        yield* tables
            .transaction((tx) => tx.put(deadlines, name, record))
            .pipe(Effect.mapError(failure("scheduler.save")));
        records.set(name, record);
    });
    const calculate = Effect.fnUntraced(function* (job: ScheduledJob, afterRun: boolean) {
        const now = yield* Clock.currentTimeMillis;
        return yield* Effect.try({
            try: () => {
                const at = job.next(now);
                if (at === null) return null;
                if (afterRun && at <= now) throw new Error("The next deadline must advance past completion.");
                return validate(at);
            },
            catch: failure("scheduler.next"),
        });
    });
    const register: SchedulerService["register"] = (name, job) =>
        Effect.acquireRelease(
            locked(
                Effect.gen(function* () {
                    if (handlers.has(name))
                        return yield* failure("scheduler.register")(new Error(`Duplicate handler: ${name}`));
                    const entry = { job };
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
                    for (const [name, record] of records) {
                        if (record.due === null || record.due > now) continue;
                        const handler = handlers.get(name);
                        if (handler) work.push({ name, handler, record, due: record.due });
                        else yield* warnMissing(name);
                    }
                    return work.sort((a, b) => a.due - b.due).slice(0, batchSize);
                })
            );
            for (const { name, handler, record } of ready) {
                // Both identities matter: an in-flight attempt can be detached, cancelled or rescheduled.
                const current = () =>
                    !closed && handlers.get(name) === handler && records.get(name) === record;
                if (!current()) continue;
                yield* handler.job.run.pipe(
                    Effect.catchCause((cause) =>
                        Cause.hasInterrupts(cause)
                            ? Effect.interrupt
                            : Effect.logWarning("Scheduled job failed", { job: name, cause })
                    )
                );
                yield* locked(
                    Effect.gen(function* () {
                        if (current()) yield* save(name, yield* calculate(handler.job, true));
                    })
                );
            }
            yield* locked(arm);
        })
    );
    const start = locked(
        Effect.gen(function* () {
            if (started) return yield* arm;
            for (const [name, record] of records) {
                if (record.due !== null && !handlers.has(name)) yield* warnMissing(name);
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
    const requireJob = (name: string) =>
        Effect.suspend(() => {
            const entry = handlers.get(name);
            return entry
                ? Effect.succeed(entry.job)
                : Effect.fail(failure("scheduler.handler")(new Error(`Missing handler: ${name}`)));
        });
    return {
        guarantee: alarm.guarantee,
        register,
        start,
        runDue,
        nextDue: locked(Effect.sync(() => earliest())),
        ensure: (name) =>
            locked(
                Effect.gen(function* () {
                    const job = yield* requireJob(name);
                    if (!records.has(name)) yield* save(name, yield* calculate(job, false));
                    yield* rearm;
                })
            ),
        schedule: (name, at) =>
            locked(
                Effect.gen(function* () {
                    yield* requireJob(name);
                    yield* save(
                        name,
                        yield* Effect.try({ try: () => validate(at), catch: failure("scheduler.schedule") })
                    );
                    yield* rearm;
                })
            ),
        cancel: (name) => locked(save(name, null).pipe(Effect.andThen(rearm))),
        forget: (name) =>
            locked(
                Effect.gen(function* () {
                    if (handlers.has(name))
                        return yield* failure("scheduler.forget")(
                            new Error("Detach the handler before forgetting its schedule.")
                        );
                    yield* tables
                        .transaction((tx) => tx.delete(deadlines, name))
                        .pipe(Effect.mapError(failure("scheduler.forget")));
                    records.delete(name);
                    missing.delete(name);
                    yield* rearm;
                })
            ),
    };
});
