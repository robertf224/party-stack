import { Clock, Duration, Effect, FiberHandle, FiberSet, Schedule, Semaphore } from "effect";
import { RuntimeError } from "./RuntimeError.js";
import type { Scope } from "effect";

/** Wake delivery is independent of the persistence of source data. */
export type WakeGuarantee = "while-running" | "best-effort" | "at-least-once";

/** One replaceable platform wake, shared by the partition. */
export interface Alarm {
    /** get and set join this Runtime's Tables write and serialize with other alarm writers. */
    readonly transactional: boolean;
    readonly guarantee: WakeGuarantee;
    /** Epoch milliseconds. Use null to explicitly clear the pending wake. */
    readonly set: (at: number | null) => Effect.Effect<void, RuntimeError>;
    /** May be null during delivery. */
    readonly get: Effect.Effect<number | null, RuntimeError>;
}

/**
 * Bind the host's alarm entry point once. Await wake and propagate failures for retry.
 * Releasing the binding must leave a durable wake intact. Invoke only after startup.
 */
export type MakeAlarm = (
    wake: Effect.Effect<void, RuntimeError>
) => Effect.Effect<Alarm, RuntimeError, Scope.Scope>;

/**
 * A scoped in-process alarm. It forgets its slot on shutdown; Scheduler restores deadlines.
 * Failed wake handlers retry every second while registered, so transient storage failures
 * do not strand a timer. Native alarm adapters instead use their host's retry mechanism.
 */
export const makeProcessAlarm = Effect.fnUntraced(function* (wake: Effect.Effect<void, RuntimeError>) {
    const timer = yield* FiberHandle.make<void, never>();
    // A handler may replace the timer without interrupting itself.
    const wakes = yield* FiberSet.make<void, RuntimeError>();
    const setting = yield* Semaphore.make(1);
    let deadline: number | null = null;
    let generation = 0;
    const fire = (version: number) =>
        Effect.suspend(() => {
            if (generation !== version) return Effect.void;
            deadline = null;
            return FiberSet.run(
                wakes,
                wake.pipe(
                    Effect.tapError((error) => Effect.logWarning("Alarm wake failed; retrying", { error })),
                    Effect.retry({ schedule: Schedule.spaced(1_000) })
                )
            ).pipe(Effect.asVoid);
        });
    const alarm: Alarm = {
        transactional: false,
        guarantee: "while-running",
        set: (at) =>
            setting.withPermits(1)(
                Effect.gen(function* () {
                    if (at !== null && (!Number.isSafeInteger(at) || at < 0))
                        return yield* new RuntimeError({
                            operation: "alarm.set",
                            cause: new Error(
                                "An alarm deadline must be a non-negative safe integer or null."
                            ),
                        });
                    const version = ++generation;
                    deadline = at;
                    if (at === null) return yield* FiberHandle.clear(timer);
                    const now = yield* Clock.currentTimeMillis;
                    yield* FiberHandle.run(
                        timer,
                        Effect.sleep(Duration.millis(Math.max(0, at - now))).pipe(
                            Effect.andThen(fire(version)),
                            Effect.interruptible
                        )
                    );
                }).pipe(Effect.uninterruptible)
            ),
        get: Effect.sync(() => deadline),
    };
    return alarm;
});
