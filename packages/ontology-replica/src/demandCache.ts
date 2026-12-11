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
    /** Whether a subset nobody holds is worth keeping for the idle window. The replica keeps
     * subsets that have loaded or that a reader still waits for: an unfinished first load
     * is cancelled rather than left running for nobody. Omitted: every subset is kept. */
    readonly retainIdle?: (key: string) => boolean;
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
    // Consumers per key. RcMap counts its own references, but has no hook for the moment the
    // last one leaves; the idle window starts then.
    const consumers = new Map<string, number>();
    /** Ends `key`'s idle window now unless the replica still wants it. Callers hold `admission`. */
    const releaseIfUnwanted = (key: string) =>
        Effect.gen(function* () {
            if (idle === 0 || consumers.has(key) || (options.retainIdle?.(key) ?? true)) return;
            const entry =
                leases.state._tag === "Open"
                    ? Option.getOrUndefined(MutableHashMap.get(leases.state.map, key))
                    : undefined;
            if (entry?.refCount === 0) yield* RcMap.invalidate(leases, key);
        });
    const leave = (key: string, keepIdle: () => boolean) =>
        admission.withPermit(
            Effect.gen(function* () {
                const remaining = (consumers.get(key) ?? 1) - 1;
                if (remaining > 0) return void consumers.set(key, remaining);
                consumers.delete(key);
                // RcMap released its reference before this runs, and acquisition takes the same
                // permit, so no consumer holds the subset now.
                if (!keepIdle()) yield* releaseIfUnwanted(key);
            })
        );
    const lease = (key: string, held: () => void) =>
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
                ),
                // Counted under the permit `leave` takes, so a departing consumer sees this one.
                Effect.tap(() =>
                    Effect.sync(() => {
                        consumers.set(key, (consumers.get(key) ?? 0) + 1);
                        held();
                    })
                )
            )
        );
    /** Hold `key` for the caller's scope. `keepIdle`, asked when the caller releases it, keeps
     * the subset for the idle window even if it never loaded: for demand that bridges a gap,
     * such as a restart or a delivery subscription that is about to be opened again. */
    const acquire = (key: string, settings?: { readonly keepIdle?: () => boolean }) =>
        Effect.gen(function* () {
            let held = false;
            const keepIdle = settings?.keepIdle ?? (() => false);
            // Added before the lease, so it runs after RcMap has released its reference.
            yield* Effect.addFinalizer(() => (held ? leave(key, keepIdle) : Effect.void));
            yield* lease(key, () => {
                held = true;
            });
        });
    return {
        acquire,
        /** The replica stopped wanting `key` for its own reasons (its last waiting reader left):
         * end its idle window now if no consumer holds it and `retainIdle` agrees. */
        releaseIfUnwanted: (key: string) => admission.withPermit(releaseIfUnwanted(key)),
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
