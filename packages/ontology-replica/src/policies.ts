import type { Effect } from "effect";
/** Worker-local scheduling for one replica's speculative delivery. */
export interface DeliveryCaptureScheduler {
    /** Wrap a page read in the platform's asynchronous driver. Transaction commands
     * remain synchronous and the page completes before its transaction closes. */
    readonly read: <A, E, R>(query: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    /** Yield to queued worker messages after this many milliseconds of synchronous work. */
    readonly sliceMs: number;
    /** Advance this version when a replacement selection is imminent. This is an
     * advisory signal. Only a real view update can replace the current selection. */
    readonly selectionVersion?: () => number;
}
export interface ActionWaitOptions {
    /** Accepted by the immediate parent, or committed upstream and reconciled locally. */
    readonly until?: "accepted" | "confirmed";
}
export interface ReplicaOutboxPolicy {
    /** Additional automatic attempts after the first dispatch. Defaults to 3. */
    readonly maxRetries?: number;
    /** Exponential retry delay, capped at 60 seconds. Defaults to 1 second. */
    readonly retryDelayMs?: number;
    /** How long one attempt to send an action may take, attachment uploads included, in
     * milliseconds. Defaults to 30 seconds; Infinity disables it. An action's own `timeoutMs`
     * overrides it. A timeout has an unknown outcome and follows the retry and failure policies. */
    readonly timeoutMs?: number;
    /** @internal Extra time added to `timeoutMs` for an action without its own `timeoutMs`,
     * such as for the attachment bytes it still has to upload. */
    readonly timeoutAllowanceMs?: (
        invocation: import("@party-stack/ontology-backend").ActionRequest
    ) => Effect.Effect<number>;
    /** Abandon pending intent on terminal failure, including unknown remote outcomes. */
    readonly failureStrategy?: "pause" | "discard-all";
    /** See ReplicaConfiguration.outbox.prediction. */
    readonly prediction?: "local" | "source";
}
export interface ObjectCacheSweepOptions {
    /** Minimum time since a row was last accessed before it can be considered. Defaults to 10
     * minutes. Active demand, pending actions and explicit pins still protect older rows. A replica
     * with durable storage that should keep an offline cache longer sets this explicitly. */
    readonly minUnusedAgeMs?: number;
    /** Maximum candidates examined, including protected rows. Defaults to 100; maximum 10,000. */
    readonly maxCandidates?: number;
}
export interface ObjectCacheGcPolicy extends ObjectCacheSweepOptions {
    readonly maxBytes?: number;
    readonly targetBytes?: number;
    /** Time between automatic bounded sweeps. Defaults to 60 seconds. */
    readonly sweepIntervalMs?: number;
}

export interface ObjectCachePolicy extends ObjectCacheGcPolicy {
    /** Persist the broader fulfilled subset's objects and coverage. Defaults to false.
     * Extra rows are ordinary evictable cache data, not additional demand roots.
     */
    readonly storeBroaderSubsets?: boolean;
}
