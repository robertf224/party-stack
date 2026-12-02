import { BackendError } from "@party-stack/ontology-backend";
import { Effect, MutableHashMap, Option, RcMap, Semaphore } from "effect";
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

export interface DemandPolicy {
    readonly refresh?: DemandRefreshPolicy;
    /** Keep an unused subset's upstream demand (its watch or polling, and any load in
     * flight) this long after its last consumer releases it, so a consumer that returns
     * reuses it. Rows stay cached either way; this only decides how long they stay live.
     * Default 5 seconds for live replicas and 0 for one-shot ones; zero releases at once.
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
    /**
     * How long a demand for one object (a primary-key lookup) waits for an earlier load of its
     * type that may return that object, before fetching its own row alongside it. Default 300 ms.
     *
     * Loads of one type run in order so that a list which lands covers the objects asked for
     * with it, without a request each. But a long list should not hold up one object: past
     * this wait its row is fetched as well, and whichever answers first settles the demand.
     * Zero fetches at once; `Infinity` always waits for the earlier load.
     */
    readonly lookupWaitMs?: number;
    /**
     * How many rows after an ordered, limited subset are loaded with it. Default: an eighth of
     * its limit, at least 4 and at most 32.
     *
     * A source that answers such a subset with only that window leaves the rows after it out
     * of the cache. With headroom, a row that leaves the window (removed, or changed so that it
     * sorts later) is replaced at once by a row the source returned, and the window is loaded
     * again only after that many rows have left. Zero loads exactly the window, and loads it
     * again whenever one of its rows leaves.
     */
    readonly windowHeadroom?: number;
}

/** One lease owner for all replica consumers, including cached-proxy requests. */
export const makeDemandCache = Effect.fnUntraced(function* (options: {
    readonly policy?: DemandPolicy;
    readonly acquire: (key: string) => Effect.Effect<void, BackendError, Scope.Scope>;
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
    const acquire = (key: string) =>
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
            const entry =
                leases.state._tag === "Open"
                    ? Option.getOrUndefined(MutableHashMap.get(leases.state.map, key))
                    : undefined;
            return {
                references: entry?.refCount ?? 0,
                idleUntil: entry?.refCount === 0 ? entry.expiresAt : undefined,
            };
        },
    };
});
