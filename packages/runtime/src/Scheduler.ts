import { Context, Effect, Layer } from "effect";
import { Runtime } from "./Runtime.js";
import type { SchedulerHostService, SchedulerService } from "./Job.js";

export class Scheduler extends Context.Service<Scheduler, SchedulerService>()(
    "@party-stack/runtime/Scheduler"
) {
    static readonly layer = Layer.effect(
        Scheduler,
        Effect.map(Runtime, (runtime) => runtime.scheduler)
    );
}

export class SchedulerHost extends Context.Service<SchedulerHost, SchedulerHostService>()(
    "@party-stack/runtime/SchedulerHost"
) {
    static readonly layer = Layer.effect(
        SchedulerHost,
        Effect.map(Runtime, (runtime) => runtime.schedulerHost)
    );
}
