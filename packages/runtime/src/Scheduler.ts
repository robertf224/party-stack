import { Table } from "@party-stack/ontology-storage/tables";
import { Clock, Context, Effect, Layer, Semaphore } from "effect";
import { makeProcessAlarm, type AlarmGuarantee } from "./Alarm.js";
import { Runtime, RuntimeError } from "./Runtime.js";
import type { Scope } from "effect";

export interface ScheduledJob {
    /** When the job should next run, as of `now` (epoch milliseconds); `null` for not scheduled. */
    readonly next: (now: number) => number | null;
    /** One bounded pass. It may run more than once for the same deadline, so it must tolerate that. */
    readonly run: Effect.Effect<void, unknown>;
}

export interface SchedulerService {
    /** What the host promises about running a deadline while it is not running. */
    readonly guarantee: AlarmGuarantee;
    /**
     * Registers a job for as long as the Scope lasts. Its deadline is kept in the runtime's
     * tables, so a deadline missed while the host was down runs when the job is registered again.
     */
    readonly register: (name: string, job: ScheduledJob) => Effect.Effect<void, RuntimeError, Scope.Scope>;
    /** Runs every due job once, then sets the alarm for the earliest deadline. Hosts call it on wake. */
    readonly runDue: Effect.Effect<void>;
    /** The earliest deadline among registered jobs. */
    readonly nextDue: Effect.Effect<number | null>;
}

const deadlines = Table.make<{ readonly due: number | null }>({ name: "party-stack:scheduler" });

/**
 * One scheduler per host. It keeps durable deadlines in the runtime's tables and multiplexes them
 * onto the runtime's single alarm, or onto a timer in this process when the runtime has none.
 * It is not a job queue: jobs are code registered at startup, and only their deadlines persist.
 */
export class Scheduler extends Context.Service<Scheduler, SchedulerService>()(
    "@party-stack/runtime/Scheduler"
) {
    static readonly make = Effect.fnUntraced(function* () {
        const runtime = yield* Runtime;
        const alarm = runtime.alarm ?? (yield* makeProcessAlarm());
        const failure = (operation: string) => (cause: unknown) => new RuntimeError({ operation, cause });
        const jobs = new Map<string, ScheduledJob>();
        const due = new Map<string, number | null>();
        const running = yield* Semaphore.make(1);

        const earliest = () => {
            let next: number | null = null;
            for (const name of jobs.keys()) {
                const at = due.get(name) ?? null;
                if (at !== null && (next === null || at < next)) next = at;
            }
            return next;
        };
        const arm = Effect.suspend(() => alarm.set(earliest()));
        const save = (name: string, at: number | null) =>
            runtime.tables
                .transaction((tx) => tx.put(deadlines, name, { due: at }))
                .pipe(
                    Effect.tap(() => Effect.sync(() => due.set(name, at))),
                    Effect.mapError(failure("scheduler.save"))
                );

        const runDue = running.withPermits(1)(
            Effect.gen(function* () {
                const now = yield* Clock.currentTimeMillis;
                for (const [name, job] of jobs) {
                    const at = due.get(name) ?? null;
                    if (at === null || at > now) continue;
                    yield* job.run.pipe(
                        Effect.catchCause((cause) =>
                            Effect.logWarning("Scheduled job failed", { job: name, cause })
                        )
                    );
                    // The job may have been unregistered while it ran.
                    if (!jobs.has(name)) continue;
                    yield* save(name, job.next(yield* Clock.currentTimeMillis));
                }
                yield* arm;
            }).pipe(
                Effect.catchCause((cause) => Effect.logWarning("Scheduler could not run due jobs", { cause }))
            )
        );
        yield* alarm.onWake(runDue);

        const register = Effect.fnUntraced(function* (name: string, job: ScheduledJob) {
            if (jobs.has(name))
                return yield* new RuntimeError({
                    operation: "scheduler.register",
                    cause: new Error(`A job named ${name} is already registered.`),
                });
            const stored = yield* runtime.tables
                .read((tx) => tx.get(deadlines, name))
                .pipe(Effect.mapError(failure("scheduler.register")));
            jobs.set(name, job);
            yield* Effect.addFinalizer(() =>
                Effect.suspend(() => {
                    if (jobs.get(name) !== job) return Effect.void;
                    jobs.delete(name);
                    due.delete(name);
                    return arm.pipe(Effect.ignore);
                })
            );
            // A stored deadline survives restarts; a past one runs on the next wake.
            if (stored) due.set(name, stored.due);
            else yield* save(name, job.next(yield* Clock.currentTimeMillis));
            yield* arm;
        });

        return Scheduler.of({
            guarantee: alarm.guarantee,
            register,
            runDue,
            nextDue: Effect.sync(earliest),
        });
    });

    /** Requires Runtime; the scheduler's timer and wake handler live in the Layer's scope. */
    static readonly layer = Layer.effect(Scheduler, Scheduler.make());
}

/** A job that runs every `intervalMs`, measured from the end of its previous run. */
export const every = (intervalMs: number, run: Effect.Effect<void, unknown>): ScheduledJob => ({
    next: (now) => now + intervalMs,
    run,
});
