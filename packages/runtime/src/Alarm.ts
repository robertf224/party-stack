import { Clock, Duration, Effect, FiberHandle, FiberSet, Schedule, Semaphore } from "effect";
import { RuntimeError } from "./RuntimeError.js";
import type { Scope } from "effect";

/** Host wake capability, not a promise of punctual or exactly-once execution. */
export type AlarmGuarantee = "durable-at-least-once" | "durable-best-effort" | "while-running";

/**
 * One wake-up slot. Delivery may be late or repeated. Only its scheduler should set it.
 * Both durable variants retain the request across host inactivity. Only
 * `durable-at-least-once` promises a delivery attempt. `durable-best-effort` may skip it.
 * `while-running` delivers only while this process and the alarm's Scope remain alive.
 */
export interface Alarm {
    readonly guarantee: AlarmGuarantee;
    /** Request a wake at epoch milliseconds. Replaces the slot; `null` clears it. */
    readonly set: (at: number | null) => Effect.Effect<void, RuntimeError>;
    /** The pending platform slot, which may be null while its handler is running. */
    readonly get: Effect.Effect<number | null, RuntimeError>;
    /**
     * Acquire the exclusive wake handler for this Scope. A second owner must fail.
     * Await its result and preserve failures so the host can retry. The handler may call set.
     * Releasing detaches the callback without cancelling a durable wake. In-flight work may finish.
     */
    readonly onWake: (
        wake: Effect.Effect<void, RuntimeError>
    ) => Effect.Effect<void, RuntimeError, Scope.Scope>;
}

/**
 * A scoped in-process alarm. It forgets its slot on shutdown; Scheduler restores deadlines.
 * Failed wake handlers retry every second while registered, so transient storage failures
 * do not strand a timer. Native alarm adapters instead use their host's retry mechanism.
 */
export const makeProcessAlarm = Effect.fnUntraced(function* () {
    const timer = yield* FiberHandle.make<void, never>();
    // A handler may replace the timer without interrupting itself.
    const wakes = yield* FiberSet.make<void, RuntimeError>();
    const setting = yield* Semaphore.make(1);
    let handler: { readonly wake: Effect.Effect<void, RuntimeError> } | undefined;
    let deadline: number | null = null;
    let generation = 0;
    const fire = (version: number) =>
        Effect.suspend(() => {
            if (generation !== version) return Effect.void;
            deadline = null;
            const lease = handler;
            if (!lease) return Effect.void;
            return FiberSet.run(
                wakes,
                Effect.suspend(() => (handler === lease ? lease.wake : Effect.void)).pipe(
                    Effect.tapError((error) => Effect.logWarning("Alarm wake failed; retrying", { error })),
                    Effect.retry({ schedule: Schedule.spaced(1_000) })
                )
            ).pipe(Effect.asVoid);
        });
    const alarm: Alarm = {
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
        onWake: (wake) =>
            Effect.acquireRelease(
                Effect.suspend(() => {
                    if (handler)
                        return Effect.fail(
                            new RuntimeError({
                                operation: "alarm.onWake",
                                cause: new Error("This alarm already has a wake handler."),
                            })
                        );
                    const lease = { wake };
                    handler = lease;
                    return Effect.succeed(lease);
                }),
                (lease) =>
                    Effect.sync(() => {
                        if (handler === lease) handler = undefined;
                    })
            ).pipe(Effect.asVoid),
    };
    return alarm;
});
