import { afterCommit, type TablesService } from "@party-stack/ontology-storage/tables";
import { Clock, Duration, Effect, FiberHandle, FiberSet, Schedule, Semaphore } from "effect";
import { RuntimeError } from "./RuntimeError.js";
import type { Scope } from "effect";

/** Wake delivery is independent of the persistence of source data. */
export type WakeGuarantee = "while-running" | "best-effort" | "at-least-once";

/** One replaceable platform wake, shared by the partition. */
export interface Alarm {
    readonly guarantee: WakeGuarantee;
    /** Replace the logical deadline in the current Tables write. Epoch ms, null to clear.
     * Repeating the same deadline must be safe. Rollback must leave the old wake intact. */
    readonly set: (at: number | null) => Effect.Effect<void, RuntimeError>;
    /** May be null during delivery. */
    readonly get: Effect.Effect<number | null, RuntimeError>;
}

/**
 * Bind one alarm. Callback-based adapters receive scheduler.wake here. Platforms
 * with their own event handler can await scheduler.wake directly after startup.
 * Releasing the binding must leave a durable wake intact.
 */
export type MakeAlarm = (
    wake: Effect.Effect<void, RuntimeError>,
    tables: TablesService
) => Effect.Effect<Alarm, RuntimeError, Scope.Scope>;

/**
 * A scoped in-process alarm. It forgets its slot on shutdown; Scheduler restores deadlines.
 * Failed wake handlers retry every second while registered, so transient storage failures
 * do not strand a timer. Native alarm adapters instead use their host's retry mechanism.
 */
export const makeProcessAlarm = Effect.fnUntraced(function* (
    wake: Effect.Effect<void, RuntimeError>,
    tables?: TablesService
) {
    // Long-lived timers must not retain a request's credentials or scope.
    const owner = yield* Effect.context<never>();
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
    // The driver releases its locks before notifications run. An older
    // notification may resume after a newer commit, including a cancellation.
    let issued = 0;
    let applied = 0;
    const install = (at: number | null, order: number) =>
        setting.withPermits(1)(
            Effect.gen(function* () {
                if (order <= applied) return;
                applied = order;
                if (deadline === at) return;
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
        );
    const alarm: Alarm = {
        guarantee: "while-running",
        set: (at) =>
            Effect.gen(function* () {
                if (at !== null && (!Number.isSafeInteger(at) || at < 0))
                    return yield* new RuntimeError({
                        operation: "alarm.set",
                        cause: new Error("An alarm deadline must be a non-negative safe integer or null."),
                    });
                const apply: Effect.Effect<void> = Effect.updateContext(install(at, ++issued), () => owner);
                yield* tables ? afterCommit(tables, apply) : apply;
            }),
        get: Effect.sync(() => deadline),
    };
    return alarm;
});
