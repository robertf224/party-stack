import { Table } from "@party-stack/ontology-storage/tables";
import { Cause, Clock, Context, Effect, Exit, Layer, Scope, Semaphore } from "effect";
import { makeProcessAlarm, type AlarmGuarantee } from "./Alarm.js";
import { Runtime, RuntimeError } from "./Runtime.js";
import type { RuntimeService } from "./Runtime.js";

export interface ScheduledJob {
    /**
     * Pure calculation at registration, then after each attempt, in epoch milliseconds.
     * `null` pauses the job. After an attempt, return a time strictly after `now` or null.
     * A persisted deadline takes precedence on registration, including persisted null.
     */
    readonly next: (now: number) => number | null;
    /** A bounded, repeat-safe pass. Failures are logged and the next deadline is computed. */
    readonly run: Effect.Effect<void, unknown>;
}

export interface SchedulerService {
    readonly guarantee: AlarmGuarantee;
    /**
     * Exclusive stable name within this runtime's tables. Closing the Scope removes the live
     * registration, retaining its deadline for restart. In-flight work may finish, but cannot
     * update a removed or replaced registration. Failed acquisition leaves no live registration.
     */
    readonly register: (name: string, job: ScheduledJob) => Effect.Effect<void, RuntimeError, Scope.Scope>;
    /**
     * One serialized pass over jobs due when the pass starts, then rearm. Infrastructure
     * failures propagate to the host for retry; interruption never advances the interrupted job.
     */
    readonly runDue: Effect.Effect<void, RuntimeError>;
    /** Earliest deadline among live registrations; this is not the platform alarm's get. */
    readonly nextDue: Effect.Effect<number | null>;
}

const deadlines = Table.make<{ readonly due: number | null }>({ name: "party-stack:scheduler" });
const owners = new WeakSet<RuntimeService>();
const failure = (operation: string) => (cause: unknown) => new RuntimeError({ operation, cause });
const validateDeadline = (at: number | null) => {
    if (at !== null && (!Number.isSafeInteger(at) || at < 0))
        throw new Error("A scheduled deadline must be a non-negative safe integer or null.");
    return at;
};

/**
 * One scheduler per Runtime/storage partition. Code registers jobs at startup; tables persist
 * only deadlines. Missed deadlines catch up once, not once per missed interval. Jobs must
 * tolerate repeated execution because work and deadline persistence are not one transaction.
 */
export class Scheduler extends Context.Service<Scheduler, SchedulerService>()(
    "@party-stack/runtime/Scheduler"
) {
    static readonly make = Effect.fnUntraced(function* () {
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer((exit) => Scope.close(scope, exit));
        return yield* Effect.gen(function* () {
            const runtime = yield* Runtime;
            yield* Effect.acquireRelease(
                Effect.suspend(() => {
                    if (owners.has(runtime))
                        return Effect.fail(
                            failure("scheduler.make")(new Error("This Runtime already has a scheduler."))
                        );
                    owners.add(runtime);
                    return Effect.void;
                }),
                () => Effect.sync(() => owners.delete(runtime))
            );
            const alarm = runtime.alarm ?? (yield* makeProcessAlarm());
            type Registration = { readonly job: ScheduledJob; due: number | null };
            const jobs = new Map<string, Registration>();
            // State operations are serialized, but user work never holds this lock.
            const state = yield* Semaphore.make(1);
            const running = yield* Semaphore.make(1);
            let closed = false;
            const earliest = () => {
                let next: number | null = null;
                for (const entry of jobs.values()) {
                    if (entry.due !== null && (next === null || entry.due < next)) next = entry.due;
                }
                return next;
            };
            const arm = Effect.suspend(() => alarm.set(earliest()));
            const ensureOpen = Effect.suspend(() =>
                closed
                    ? Effect.fail(failure("scheduler.closed")(new Error("The scheduler's Scope is closed.")))
                    : Effect.void
            );
            const save = (name: string, at: number | null) =>
                runtime.tables
                    .transaction((tx) => tx.put(deadlines, name, { due: at }))
                    .pipe(Effect.mapError(failure("scheduler.save")));
            const nextDeadline = (job: ScheduledJob, afterRun: boolean) =>
                Effect.gen(function* () {
                    const now = yield* Clock.currentTimeMillis;
                    return yield* Effect.try({
                        try: () => {
                            const at = validateDeadline(job.next(now));
                            if (afterRun && at !== null && at <= now)
                                throw new Error(
                                    "A job's next deadline must advance past its completion time."
                                );
                            return at;
                        },
                        catch: failure("scheduler.next"),
                    });
                });

            const runDue = running.withPermits(1)(
                Effect.gen(function* () {
                    const ready = yield* state.withPermits(1)(
                        Effect.gen(function* () {
                            yield* ensureOpen;
                            const now = yield* Clock.currentTimeMillis;
                            return [...jobs].filter(([, entry]) => entry.due !== null && entry.due <= now);
                        })
                    );
                    for (const [name, entry] of ready) {
                        if (closed || jobs.get(name) !== entry) continue;
                        yield* entry.job.run.pipe(
                            Effect.catchCause((cause) =>
                                Cause.hasInterrupts(cause)
                                    ? Effect.interrupt
                                    : Effect.logWarning("Scheduled job failed", { job: name, cause })
                            )
                        );
                        yield* state.withPermits(1)(
                            Effect.gen(function* () {
                                if (closed || jobs.get(name) !== entry) return;
                                const at = yield* nextDeadline(entry.job, true);
                                yield* save(name, at);
                                entry.due = at;
                            }).pipe(Effect.uninterruptible)
                        );
                    }
                    yield* state.withPermits(1)(
                        Effect.gen(function* () {
                            yield* ensureOpen;
                            yield* arm;
                        })
                    );
                })
            );
            yield* alarm.onWake(runDue);
            yield* Effect.addFinalizer(() =>
                state.withPermits(1)(
                    Effect.gen(function* () {
                        closed = true;
                        jobs.clear();
                        yield* alarm.set(null).pipe(Effect.orDie);
                    })
                )
            );

            const register = (name: string, job: ScheduledJob) =>
                Effect.acquireRelease(
                    state.withPermits(1)(
                        Effect.gen(function* () {
                            yield* ensureOpen;
                            if (jobs.has(name))
                                return yield* failure("scheduler.register")(
                                    new Error(`A job named ${name} is already registered.`)
                                );
                            const stored = yield* runtime.tables
                                .read((tx) => tx.get(deadlines, name))
                                .pipe(Effect.mapError(failure("scheduler.register")));
                            const initial = yield* nextDeadline(job, false);
                            const at = stored
                                ? yield* Effect.try({
                                      try: () => validateDeadline(stored.due),
                                      catch: failure("scheduler.register"),
                                  })
                                : initial;
                            if (!stored) yield* save(name, at);
                            const entry: Registration = { job, due: at };
                            jobs.set(name, entry);
                            yield* arm.pipe(
                                Effect.onError(() =>
                                    Effect.sync(() => {
                                        if (jobs.get(name) === entry) jobs.delete(name);
                                    })
                                )
                            );
                            return entry;
                        })
                    ),
                    (entry) =>
                        state.withPermits(1)(
                            Effect.suspend(() => {
                                if (jobs.get(name) !== entry) return Effect.void;
                                jobs.delete(name);
                                return arm.pipe(Effect.orDie);
                            })
                        )
                ).pipe(Effect.asVoid);

            return Scheduler.of({
                guarantee: alarm.guarantee,
                register,
                runDue,
                nextDue: Effect.sync(earliest),
            });
        }).pipe(
            Scope.provide(scope),
            Effect.onError(() => Scope.close(scope, Exit.void))
        );
    });

    /** Requires Runtime; owns its wake handler and fallback timer in the Layer's Scope. */
    static readonly layer = Layer.effect(Scheduler, Scheduler.make());
}

/** Fixed delay after each attempt (including failure). Invalid intervals fail registration. */
export const every = (intervalMs: number, run: Effect.Effect<void, unknown>): ScheduledJob => ({
    next: (now) => {
        if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0)
            throw new Error("A periodic interval must be a positive safe integer.");
        return now + intervalMs;
    },
    run,
});
