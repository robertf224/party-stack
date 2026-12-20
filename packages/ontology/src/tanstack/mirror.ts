import { Table } from "@party-stack/ontology-storage/tables";
import { BasicIndex, whenSyncAccepted, IR } from "@tanstack/db";
import { Effect, Exit, Fiber, Scope, Stream } from "effect";
import { registerCollectionDemands, type CollectionDemandDiagnostic } from "./diagnostics.js";
import type { BoundedRead } from "./boundedReads.js";
import type { Key } from "@party-stack/ontology-storage";
import type { CollectionConfig, LoadSubsetOptions } from "@tanstack/db";

/**
 * A collection that mirrors one object type of a replica.
 *
 * The replica owns which rows exist: demand, coverage, retention and garbage collection all
 * happen there. The collection holds a copy of every row the replica makes visible for the
 * type, predictions included, and applies the replica's changes as they happen, deletions by
 * GC included. TanStack DB runs its live queries over that copy.
 *
 * A query's `loadSubset` only acquires the matching replica demand, and resolves once the
 * replica's coverage proves the subset and the mirror has applied the replica's state up to
 * that point. `unloadSubset` releases the demand; what happens to the rows afterwards is the
 * replica's decision, and reaches the collection as ordinary changes.
 */
export interface MirrorSource<A extends object> {
    readonly id: string;
    readonly getKey: (value: A) => Key;
    readonly primaryKey?: string;
    /** Every visible row of the type: a reset snapshot, then changes, each at the replica's
     * visible revision. */
    readonly rows: Stream.Stream<
        {
            readonly revision: number;
            readonly reset: boolean;
            readonly rows: readonly { readonly key: Key; readonly value: A }[];
            readonly removed: readonly Key[];
        },
        unknown
    >;
    /** The replica's visible revision now. Read after a demand is ready, the mirror holds that
     * demand's rows once it has applied this revision. */
    readonly revision: Effect.Effect<number, unknown>;
    /** Holds the replica demand for `subset` for the scope, and returns once it is ready. Work it
     * leaves running in the scope reports a later problem through `health`: the collection's
     * health shows it until it is `recovered`, and its rows stay. */
    readonly acquire: (
        subset: LoadSubsetOptions,
        read: BoundedRead,
        health: {
            readonly failing: (error: unknown) => void;
            readonly recovered: (error: unknown) => void;
        }
    ) => Effect.Effect<void, unknown, Scope.Scope>;
    /** Whether a held demand's coverage also proves `requested`. */
    readonly covers?: (requested: LoadSubsetOptions, held: LoadSubsetOptions) => boolean;
    readonly supportsOrderedWindow?: (subset: LoadSubsetOptions) => boolean;
    /** How to load `subset`, decided before any demand. Absent: every subset as it is. */
    readonly plan?: (subset: LoadSubsetOptions) => BoundedRead;
    readonly describeSubset?: (subset: LoadSubsetOptions) => Omit<CollectionDemandDiagnostic, "subscription">;
}

interface Demand {
    readonly subset: LoadSubsetOptions;
    readonly scope: Scope.Closeable;
    settled: boolean;
    release: () => void;
}

const fingerprints = Table.make<unknown>({ name: "mirror-row" });
/** A reset batch resends every row. Rows whose values did not change are not written again,
 * so a resubscribed mirror does not churn every live query over it. */
const sameRow = (previous: object, next: object) => {
    if (previous === next) return true;
    try {
        return fingerprints.encode(previous) === fingerprints.encode(next);
    } catch {
        return false;
    }
};

// A present primary-key row is a displayable answer while its demand loads; absence is not.
function lookupKeys(subset: LoadSubsetOptions, primaryKey: string | undefined): readonly Key[] | undefined {
    if (!primaryKey || subset.offset || subset.cursor || subset.where?.type !== "func") return;
    const { name, args } = subset.where;
    const field = (value: IR.BasicExpression | undefined) =>
        value?.type === "ref" &&
        IR.getPropRefPropertyPath(value).length === 1 &&
        IR.getPropRefPropertyPath(value)[0] === primaryKey;
    const key = (value: unknown): value is Key =>
        typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
    if (name === "eq") {
        const value = field(args[0]) ? args[1] : field(args[1]) ? args[0] : undefined;
        return value?.type === "val" && key(value.value) ? [value.value] : undefined;
    }
    if (name === "in" && field(args[0]) && args[1]?.type === "val") {
        const values: unknown = args[1].value;
        return Array.isArray(values) && values.every(key) ? values : undefined;
    }
    return;
}

/** Options creators are Effects: the mirror and every demand belong to the caller's scope. */
export const mirroredCollectionOptions = Effect.fnUntraced(function* <A extends object>(
    source: MirrorSource<A>
) {
    const scope = yield* Effect.scope;
    const context = yield* Effect.context<never>();
    let active = true;
    yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
            active = false;
        })
    );
    const readiness = new WeakMap<Demand, Promise<void>>();
    const waitFor = (demand: Demand) => readiness.get(demand) ?? Promise.resolve();
    const config: CollectionConfig<A, Key> = {
        id: source.id,
        getKey: source.getKey,
        defaultIndexType: BasicIndex,
        autoIndex: "eager",
        defaultStringCollation: { stringSort: "lexical" },
        syncMode: "on-demand",
        startSync: true,
        onInsert: () =>
            Promise.reject(new Error("This collection is read-only. Use ontology actions to mutate it.")),
        onUpdate: () =>
            Promise.reject(new Error("This collection is read-only. Use ontology actions to mutate it.")),
        onDelete: () =>
            Promise.reject(new Error("This collection is read-only. Use ontology actions to mutate it.")),
        sync: {
            rowUpdateMode: "full",
            supportsOrderedWindow: source.supportsOrderedWindow,
            sync: ({ begin, write, commit, markReady, fail, reportError, reportHealthy, collection }) => {
                const runScope = Effect.runSync(Scope.fork(scope));
                let alive = true;
                const installed = new Map<Key, A>();
                const demands = new Map<LoadSubsetOptions, Demand>();
                const releasing = new Set<Promise<void>>();
                // The highest replica revision the collection reflects, and the loads waiting
                // for a later one.
                let mirrored = -1;
                let waiting: { readonly revision: number; readonly resolve: () => void }[] = [];
                const reached = (revision: number) =>
                    mirrored >= revision
                        ? Promise.resolve()
                        : new Promise<void>((resolve) => {
                              waiting.push({ revision, resolve });
                          });
                const close = (owner: Scope.Closeable) => {
                    const closing = Effect.runPromise(Scope.close(owner, Exit.void));
                    releasing.add(closing);
                    void closing.finally(() => releasing.delete(closing)).catch(() => undefined);
                };
                const stop = (error: unknown) => {
                    if (!alive || !active) return;
                    alive = false;
                    fail(error);
                    for (const demand of demands.values()) demand.release();
                    close(runScope);
                };
                const releaseDiagnostics = source.describeSubset
                    ? registerCollectionDemands(collection, () =>
                          [...demands.values()].map(({ subset, settled }) => ({
                              ...source.describeSubset!(subset),
                              subscription: subset.subscription,
                              received: settled,
                              ready: settled,
                          }))
                      )
                    : undefined;
                // Batches apply one at a time, in the replica's order.
                const apply = async (batch: Stream.Success<MirrorSource<A>["rows"]>) => {
                    if (!alive || !active) return;
                    const written = new Set<Key>();
                    const writes: { readonly key: Key; readonly value: A }[] = [];
                    for (const row of batch.rows) {
                        written.add(row.key);
                        const previous = installed.get(row.key);
                        if (!previous || !sameRow(previous, row.value)) writes.push(row);
                    }
                    const deletes = new Set<Key>();
                    if (batch.reset)
                        for (const key of installed.keys()) if (!written.has(key)) deletes.add(key);
                    // An observer may report keys it never sent; only installed rows are deleted.
                    for (const key of batch.removed)
                        if (installed.has(key) && !written.has(key)) deletes.add(key);
                    if (writes.length || deletes.size) {
                        begin();
                        for (const { key, value } of writes)
                            write({ type: installed.has(key) ? "update" : "insert", value });
                        for (const key of deletes) write({ type: "delete", key });
                        await whenSyncAccepted(commit());
                        for (const { key, value } of writes) installed.set(key, value);
                        for (const key of deletes) installed.delete(key);
                    }
                    mirrored = Math.max(mirrored, batch.revision);
                    const due = waiting.filter((entry) => entry.revision <= mirrored);
                    waiting = waiting.filter((entry) => entry.revision > mirrored);
                    for (const entry of due) entry.resolve();
                };
                void Stream.runForEach(source.rows, (batch) =>
                    Effect.tryPromise({ try: () => apply(batch), catch: (cause) => cause }).pipe(
                        Effect.withSpan("Ontology.collection.mirror", {
                            attributes: {
                                collection: source.id,
                                rows: batch.rows.length,
                                removed: batch.removed.length,
                                reset: batch.reset,
                            },
                        })
                    )
                ).pipe(
                    Effect.catch((error) => Effect.sync(() => stop(error))),
                    Effect.runForkWith(context),
                    Fiber.runIn(runScope)
                );
                // On demand: a query asks for its rows through loadSubset.
                markReady();
                return {
                    loadSubset: (subset) => {
                        if (subset.signal?.aborted || !alive) return true;
                        // Before any demand or cached answer.
                        const read = source.plan?.(subset) ?? { kind: "load" };
                        if (read.kind === "nothing") return true;
                        // Each acquisition has its own options, signal and matching unload.
                        let demand = demands.get(subset);
                        const created = !demand;
                        if (!demand) {
                            const child = Effect.runSync(Scope.fork(runScope));
                            const current: Demand = {
                                subset,
                                scope: child,
                                settled: false,
                                release: () => {
                                    subset.signal?.removeEventListener("abort", current.release);
                                    if (demands.get(subset) !== current) return;
                                    demands.delete(subset);
                                    close(child);
                                },
                            };
                            demand = current;
                            demands.set(subset, current);
                            subset.signal?.addEventListener("abort", current.release, { once: true });
                        }
                        const current = demand;
                        // Displayable without waiting: rows a held, ready demand already proves,
                        // or a point read's rows already present. The demand is still acquired.
                        const keys = lookupKeys(subset, source.primaryKey);
                        // A read that can still fail for its size waits for that answer, and
                        // fails alone: the collection and its other queries keep running.
                        const cached =
                            read.kind !== "at-most" &&
                            ([...demands.values()].some(
                                (other) =>
                                    other !== current &&
                                    other.settled &&
                                    source.covers?.(subset, other.subset)
                            ) ||
                                Boolean(keys?.every((key) => collection.has(key))));
                        if (!created) return current.settled || cached ? true : waitFor(current);
                        const ready = Effect.runPromiseWith(context)(
                            Effect.gen(function* () {
                                yield* Scope.provide(
                                    source.acquire(subset, read, {
                                        failing: (error) => {
                                            if (alive && active && demands.get(subset) === current)
                                                reportError(error);
                                        },
                                        recovered: (error) => {
                                            if (alive && active) reportHealthy(error);
                                        },
                                    }),
                                    current.scope
                                );
                                return yield* source.revision;
                            }).pipe(
                                Effect.forkIn(current.scope, { startImmediately: true }),
                                Effect.flatMap(Fiber.join)
                            )
                        ).then(
                            async (revision) => {
                                await reached(revision);
                                current.settled = true;
                            },
                            (error: unknown) => {
                                // Unloaded or aborted before it was ready: nothing is waiting
                                // for this load any more, so it ends without an error.
                                if (demands.get(subset) !== current || subset.signal?.aborted) return;
                                current.release();
                                // A query already showing rows reports the failure through the
                                // collection; otherwise the load itself rejects.
                                if (cached) stop(error);
                                else throw error;
                            }
                        );
                        readiness.set(current, ready);
                        if (cached) {
                            void ready.catch(() => undefined);
                            return true;
                        }
                        return ready;
                    },
                    unloadSubset: (subset) => {
                        demands.get(subset)?.release();
                    },
                    cleanup: async () => {
                        releaseDiagnostics?.();
                        alive = false;
                        for (const entry of waiting) entry.resolve();
                        waiting = [];
                        for (const demand of demands.values())
                            demand.subset.signal?.removeEventListener("abort", demand.release);
                        demands.clear();
                        await Promise.all(releasing);
                        await Effect.runPromise(Scope.close(runScope, Exit.void));
                    },
                };
            },
        },
    };
    return config;
});
