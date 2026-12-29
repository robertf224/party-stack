import { Context, Effect, Layer } from "effect";
import { Runtime } from "./Runtime.js";
import { waitUntil } from "./scheduling.js";
import type { RuntimeError } from "./RuntimeError.js";
import type { Scope } from "effect";

/** A subsystem that owns its deadlines, progress and recovery state. */
export interface DeadlineSource {
    /** Read the earliest deadline in epoch milliseconds, or null for no work.
     * May join an active writer. Read scheduling data without relying on request identity. */
    readonly next: Effect.Effect<number | null, unknown>;
    /** Recheck eligibility and make one bounded pass. Safe on late or repeated delivery.
     * Uses the registered services and the delivery clock, independent of who woke the host. */
    readonly runDue: Effect.Effect<void, unknown>;
}

export interface SchedulerService {
    /** Attach for this scope. Detaching leaves the source's durable state intact. */
    readonly register: (
        name: string,
        source: DeadlineSource
    ) => Effect.Effect<void, RuntimeError, Scope.Scope>;
    /** Notify after changing a deadline. Coalesced per transaction. A failed alarm update aborts the write. */
    readonly refresh: Effect.Effect<void>;
    /** Bind the partition's alarm after installing its sources. Safe to repeat. */
    readonly start: Effect.Effect<void, RuntimeError>;
    /** Await in a host's alarm handler after startup. Dispatch due sources and rearm for the next deadline. */
    readonly wake: Effect.Effect<void, RuntimeError>;
}

export class Scheduler extends Context.Service<Scheduler, SchedulerService>()(
    "@party-stack/runtime/Scheduler"
) {
    /** Run a delivery after its durable claim. Wakes await that work outside
     * the dispatch lock. Closing the source or the wake interrupts the work.
     * A direct call without a scheduler waits inline. */
    static readonly waitUntil = waitUntil;
    static readonly layer = Layer.effect(
        Scheduler,
        Effect.map(Runtime, (runtime) => runtime.scheduler)
    );
}
