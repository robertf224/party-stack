import { Clock, Duration, Effect, FiberHandle, FiberSet, Ref } from "effect";
import type { RuntimeError } from "./Runtime.js";
import type { Scope } from "effect";

/**
 * What a host promises about waking when it isn't running:
 * - `wakes-host`: the platform starts the host to run it (a Durable Object alarm).
 * - `best-effort`: the platform may run it in the background, late or not at all (mobile).
 * - `while-running`: it runs only while this process is alive; a host sweeps on start.
 */
export type AlarmGuarantee = "wakes-host" | "best-effort" | "while-running";

/**
 * One wake-up slot for a host: "wake no later than this time". Storage only remembers
 * deadlines; the alarm is how the platform comes back for them. A scheduler multiplexes
 * many deadlines onto it.
 */
export interface Alarm {
    readonly guarantee: AlarmGuarantee;
    /** Wake no later than `at` (epoch milliseconds). A later call replaces it; `null` clears it. */
    readonly set: (at: number | null) => Effect.Effect<void, RuntimeError>;
    readonly get: Effect.Effect<number | null, RuntimeError>;
    /**
     * Runs `wake` each time the alarm fires, for as long as the Scope lasts. One handler at a
     * time: the host's scheduler installs it. A handler may call `set`.
     */
    readonly onWake: (wake: Effect.Effect<void>) => Effect.Effect<void, never, Scope.Scope>;
}

/**
 * An alarm kept by a timer in this process (`while-running`). The timer lives in the Scope;
 * a deadline set while nothing is running is not remembered across restarts, so its owner
 * keeps deadlines durably and sets the alarm again on start.
 */
export const makeProcessAlarm = Effect.fnUntraced(function* () {
    const timer = yield* FiberHandle.make<void, never>();
    // Wake handlers run outside the timer fiber, so a handler that sets the alarm again
    // doesn't interrupt itself.
    const wakes = yield* FiberSet.make<void, never>();
    const handler = yield* Ref.make<Effect.Effect<void> | undefined>(undefined);
    const deadline = yield* Ref.make<number | null>(null);
    const fire = Effect.gen(function* () {
        yield* Ref.set(deadline, null);
        const wake = yield* Ref.get(handler);
        if (wake) yield* FiberSet.run(wakes, wake);
    });
    const alarm: Alarm = {
        guarantee: "while-running",
        set: (at) =>
            Effect.gen(function* () {
                yield* Ref.set(deadline, at);
                if (at === null) return yield* FiberHandle.clear(timer);
                const now = yield* Clock.currentTimeMillis;
                yield* FiberHandle.run(
                    timer,
                    Effect.sleep(Duration.millis(Math.max(0, at - now))).pipe(Effect.andThen(fire))
                );
            }),
        get: Ref.get(deadline),
        onWake: (wake) =>
            Effect.acquireRelease(Ref.set(handler, wake), () => Ref.set(handler, undefined)).pipe(
                Effect.asVoid
            ),
    };
    return alarm;
});
