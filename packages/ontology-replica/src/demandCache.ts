import { BackendError } from "@party-stack/ontology-backend";
import { Effect, MutableHashMap, Option, RcMap, Semaphore } from "effect";
import type { attachment } from "@party-stack/ontology-spec/values";
import type { Scope } from "effect";

export interface DemandRefreshPolicy {
    /** Background polling is opt-in unless the adapter recommends it. Native watches take precedence. */
    readonly pollIntervalMs?: number | false;
    /** Maximum reuse age without a healthy live feed. Default 60 seconds; Infinity permits a quiet cache. */
    readonly maxCoverageAgeMs?: number;
    /** Stale-while-revalidate bound for sources without a change journal. A complete
     * confirmation younger than this is served immediately once it is no longer fresh
     * (past `maxCoverageAgeMs`, or due after a poll tick or `revalidate()`), and its
     * proof reports `stale: true` while a background refresh replaces it. Older or
     * invalidated coverage is never served. Default ten times `maxCoverageAgeMs`
     * (10 minutes with the default coverage age), or 0 for a one-shot replica that has
     * no background sync to revalidate it. 0 disables stale serving, for data
     * where a stale answer is wrong rather than late; Infinity serves any retained
     * confirmation while revalidating. Offline, cached data is served regardless. */
    readonly maxStaleAgeMs?: number;
}

/** Advisory counts for one generation of a pin. A refreshed graph can change the totals.
 * Check PinRecord.ready for durable availability. */
export interface PinProgress {
    readonly id: string;
    readonly generation: string;
    /** The application's count, when countResults is configured. */
    readonly results?: number;
    /** Number of distinct files this graph requires. */
    readonly files: number;
    /** Files available locally, including cache hits. */
    readonly downloaded: number;
    /** The graph was installed in a committed transaction. */
    readonly installed: boolean;
}

/** The files retained by one committed generation of a pin. */
export interface PinInstallation {
    readonly id: string;
    readonly generation: string;
    /** Attachment handles by ID. */
    readonly files: ReadonlyMap<string, attachment>;
    /** Find a retained file on this device. Undefined for files outside this installation,
     * and where the byte store has no local files. */
    readonly localUri: (attachmentId: string) => Effect.Effect<string | undefined, unknown>;
}

/** Options for the replica that owns the pins. Callbacks run synchronously and cannot undo
 * an installation by throwing. Queue expensive work separately. */
export interface PinPolicy {
    /** Remove saved pins whose names start with this nonempty prefix before resuming
     * downloads on open. Use only for retired names. Empty or absent keeps all pins. */
    readonly retirePrefix?: string;
    /** Positive integer limiting simultaneous attachment downloads across all pins.
     * Omit to keep sequential transfers within each pin, without a shared limit. */
    readonly attachmentConcurrency?: number;
    /** Count the results in a pin's projected value for onProgress. A nested projection can
     * have a different count from the set of retained entities. Runs before files download,
     * so the value need not be kept until they finish. */
    readonly countResults?: (value: Readonly<Record<string, unknown>>) => number | undefined;
    /** Reports first acquisition progress, then each installation whose counts differ from
     * the last. May restart on retry. Ignore generations you no longer observe. */
    readonly onProgress?: (event: PinProgress) => void;
    /** Reports the files of an attachments-enabled pin after it commits: once for each
     * generation, again when the replica reopens, and when a refresh changes a file. */
    readonly onInstalled?: (event: PinInstallation) => void;
}

export interface DemandPolicy {
    readonly pins?: PinPolicy;
    readonly refresh?: DemandRefreshPolicy;
    /** Keep an unused subset's upstream demand (its watch or polling, and any refresh in
     * flight) this long after its last consumer releases it, so a consumer that returns
     * reuses it. Rows stay cached either way; this only decides how long they stay live.
     * A subset whose first load has not finished is released at once instead: its fetch
     * would otherwise keep running, and keep a load slot, for rows nobody is waiting for,
     * such as a search the next keystroke replaced.
     * Default 5 seconds for live replicas and 0 for one-shot ones; zero releases at once.
     * A delivery-fed replica that restarts within this window holds its previous run's demand
     * again, so it resumes with the same view instead of dropping and re-receiving rows.
     * (Zero's query TTL and TanStack's `gcTime` default to 5 minutes, but they also
     * decide when data is dropped; here a longer value mainly keeps upstream work running.) */
    readonly idleRetentionMs?: number;
    /** Active plus idle distinct subsets; idle entries are evicted before rejecting new work. */
    readonly maxSubsets?: number;
    /**
     * Subset fetches in flight at once for backends without a change journal. Default 6.
     *
     * Six matches browsers' per-host connection limit over HTTP/1.1, beyond which extra
     * fetches only queue, and Cloudflare Workers' limit on simultaneous outbound
     * connections. Over HTTP/2 a higher value can help; the backend's own rate and
     * concurrency limits still apply. Replicas fed by a parent `source`, such as tab
     * replicas of a SharedWorker owner, do not fetch from the network and ignore it.
     */
    readonly maxConcurrentLoads?: number;
}

/** One lease owner for all replica consumers, including cached-proxy requests. */
export const makeDemandCache = Effect.fnUntraced(function* (options: {
    readonly policy?: DemandPolicy;
    readonly acquire: (key: string) => Effect.Effect<void, BackendError, Scope.Scope>;
    /** Whether a subset nobody holds any more is worth keeping for the idle window. The replica
     * keeps a subset it holds a confirmation of, in its stored coverage: there is a watch or
     * poll to keep warm. Anything else is released at once, cancelling a first load that would
     * otherwise run on for nobody. Omitted: every subset is kept. */
    readonly retainIdle?: (key: string) => Effect.Effect<boolean>;
}) {
    const idle = options.policy?.idleRetentionMs ?? 0;
    const capacity = options.policy?.maxSubsets ?? 1_024;
    if (!Number.isFinite(idle) || idle < 0 || !Number.isSafeInteger(capacity) || capacity < 1)
        return yield* new BackendError({
            operation: "replica.demand",
            kind: "InvalidConfiguration",
            message: "Invalid demand retention bounds.",
            retryable: false,
        });
    const leases = yield* RcMap.make({ lookup: options.acquire, capacity, idleTimeToLive: idle });
    const admission = yield* Semaphore.make(1);
    const full = () =>
        new BackendError({
            operation: "replica.demand",
            kind: "RateLimited",
            message: "Demand capacity reached; all subsets are active.",
            retryable: true,
            actionOutcome: "not-committed",
        });
    const entryOf = (key: string) =>
        leases.state._tag === "Open"
            ? Option.getOrUndefined(MutableHashMap.get(leases.state.map, key))
            : undefined;
    // Runs after RcMap has released the caller's reference, under the permit acquisition takes,
    // so a reference count of zero means nobody holds the subset now.
    const leave = (key: string) =>
        admission.withPermit(
            Effect.gen(function* () {
                if (idle === 0 || !options.retainIdle || entryOf(key)?.refCount !== 0) return;
                if (yield* options.retainIdle(key)) return;
                yield* RcMap.invalidate(leases, key);
            })
        );
    const lease = (key: string) =>
        admission.withPermit(
            RcMap.get(leases, key).pipe(
                Effect.catchTag("ExceededCapacityError", () =>
                    Effect.gen(function* () {
                        const idleEntries =
                            leases.state._tag === "Open"
                                ? [...leases.state.map].filter(([, entry]) => entry.refCount === 0)
                                : [];
                        idleEntries.sort((a, b) => a[1].expiresAt - b[1].expiresAt);
                        if (!idleEntries[0]) return yield* full();
                        yield* RcMap.invalidate(leases, idleEntries[0][0]);
                        return yield* RcMap.get(leases, key).pipe(
                            Effect.catchTag("ExceededCapacityError", full)
                        );
                    })
                )
            )
        );
    /** Hold `key` for the caller's scope. On release, `retainIdle` decides whether it is kept
     * for the idle window or released at once. */
    const acquire = (key: string) =>
        Effect.gen(function* () {
            let held = false;
            // Added before the lease, so it runs after RcMap has released its reference.
            yield* Effect.addFinalizer(() => (held ? leave(key) : Effect.void));
            yield* lease(key);
            held = true;
        });
    return {
        acquire,
        evictIdle: (limit = 16) =>
            admission.withPermit(
                Effect.gen(function* () {
                    const idleEntries =
                        leases.state._tag === "Open"
                            ? [...leases.state.map]
                                  .filter(([, entry]) => entry.refCount === 0)
                                  .sort((a, b) => a[1].expiresAt - b[1].expiresAt)
                                  .slice(0, limit)
                            : [];
                    for (const [key] of idleEntries) yield* RcMap.invalidate(leases, key);
                    return idleEntries.length;
                })
            ),
        state: (key: string) => {
            const entry = entryOf(key);
            return {
                references: entry?.refCount ?? 0,
                idleUntil: entry?.refCount === 0 ? entry.expiresAt : undefined,
            };
        },
    };
});
