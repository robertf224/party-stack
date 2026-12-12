import { Context, Effect, Layer } from "effect";
import { Runtime } from "./Runtime.js";
import type { ScheduledJob, SchedulerService } from "./scheduling.js";

export type { ScheduledJob, SchedulerService } from "./scheduling.js";

/** Expose the partition's scheduler to consumers that only require scheduling. */
export class Scheduler extends Context.Service<Scheduler, SchedulerService>()(
    "@party-stack/runtime/Scheduler"
) {
    static readonly layer = Layer.effect(
        Scheduler,
        Effect.map(Runtime, (runtime) => runtime.scheduler)
    );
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
