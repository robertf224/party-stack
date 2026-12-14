import { Cause, Clock, Context, Effect, Exit, Layer, Schema } from "effect";
import { JobDefinition } from "./JobDefinition.js";
import { Runtime } from "./Runtime.js";
import { RuntimeError } from "./RuntimeError.js";
import type { SchedulerHostService, SchedulerService } from "./JobDefinition.js";

export class Scheduler extends Context.Service<Scheduler, SchedulerService>()(
    "@party-stack/runtime/Scheduler"
) {
    static readonly layer = Layer.effect(
        Scheduler,
        Effect.map(Runtime, (runtime) => runtime.scheduler)
    );

    /** Fixed delay for singleton maintenance. Startup preserves an existing deadline. */
    static readonly periodic = Effect.fnUntraced(function* (options: {
        readonly name: string;
        readonly everyMs: number;
        readonly run: Effect.Effect<void, unknown>;
    }) {
        const { name, everyMs, run } = options;
        const scheduler = yield* Scheduler;
        const host = yield* SchedulerHost;
        const job = JobDefinition.make({ name, payload: Schema.Null });
        const at = (yield* Clock.currentTimeMillis) + everyMs;
        if (!Number.isSafeInteger(everyMs) || everyMs <= 0 || !Number.isSafeInteger(at))
            return yield* new RuntimeError({
                operation: "scheduler.periodic",
                cause: new Error("Invalid interval."),
            });
        yield* host.register(job, (_, execution) =>
            Effect.gen(function* () {
                const result = yield* Effect.exit(run);
                if (Exit.isFailure(result)) {
                    if (Cause.hasInterrupts(result.cause)) return yield* Effect.interrupt;
                    yield* Effect.logWarning("Periodic maintenance failed", { name });
                }
                return { nextAt: Math.max(execution.scheduledAt, yield* Clock.currentTimeMillis) + everyMs };
            })
        );
        yield* scheduler.schedule(job, { id: "default", payload: null, at, ifAbsent: true });
    });
}

export class SchedulerHost extends Context.Service<SchedulerHost, SchedulerHostService>()(
    "@party-stack/runtime/SchedulerHost"
) {
    static readonly layer = Layer.effect(
        SchedulerHost,
        Effect.map(Runtime, (runtime) => runtime.schedulerHost)
    );
}
