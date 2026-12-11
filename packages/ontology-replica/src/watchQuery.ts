/**
 * A query document kept live by the replica, evaluated against the replica's own store.
 *
 * Each evaluation runs the document in one local transaction over visible state (base plus the
 * predictions of pending actions), one root at a time. Every subset a root reads that the
 * replica doesn't cover yet is recorded, and that root is reported as pending. A primary-key
 * lookup whose row is already local doesn't hold its root back (the row is right; coverage only
 * adds that it stays fresh), so a screen opened from a list renders that row at once.
 *
 * Uncovered subsets are acquired: the watch holds demand for them, syncs them, and evaluates
 * again. Where they come from depends on the replica:
 *
 * - A replica with its own source discovers them a level per pass (correlated reads, such as the
 *   comments of the issues just read, appear once their parents are local, as pins discover
 *   theirs). The shared executor reads a correlated row with one equality lookup per parent row
 *   (`Person where personId = p` for each issue), so a pass groups those lookups by type and
 *   field into one `in` subset, and counts each lookup as covered by it.
 * - A child of a replica served over RPC asks its parent once per document for a plan
 *   (`watchQueryPlans`). The parent evaluates the document over its own store, syncing from its
 *   source as above, and answers once its evaluation is complete, again whenever the plan
 *   changes. A root that read few rows is planned as its subsets: the child holds and syncs
 *   them over its ordinary delivery stream, so the rows land in the child's own store, later
 *   changes arrive as row patches, and the child evaluates the root itself. A root that read
 *   more than `LOCAL_ROW_LIMIT` rows (an aggregate over a whole type) is planned as its value,
 *   which the child takes as is. Anything the child still misses after that (its own
 *   predictions reading rows the parent hasn't seen) it acquires itself.
 *
 * After that, a visible change evaluates the document again, in one transaction and without a
 * round trip, only if it could change the result: a changed row the last evaluation read, or one
 * whose new value matches a filter it read through. Changes that arrive during an evaluation are
 * coalesced into the next one, and a result equal to the previous one isn't emitted again.
 *
 * The watch holds its demand for as long as the stream runs; closing the stream releases it.
 */
import { BackendError, classifyBackendFailure } from "@party-stack/ontology-backend";
import { executeQuery } from "@party-stack/ontology-backend/query";
import { matches } from "@party-stack/ontology-storage/query";
import { Table } from "@party-stack/ontology-storage/tables";
import { Cause, Effect, Exit, Queue, Scope, Stream } from "effect";
import { primaryKeyLookup } from "./coverage.js";
import type { ReplicaService } from "./engine.js";
import type { CompiledSubset } from "@party-stack/ontology-backend/subset";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";
import type { Query } from "@party-stack/ontology-storage";

export interface WatchQueryOptions {
    readonly inputs?: Record<string, unknown>;
}
/** One evaluation of a watched document. */
export interface WatchQueryResult {
    /** Each root's value. */
    readonly values: Record<string, unknown>;
    /** Roots whose value isn't known to be complete yet: they read rows the replica is still
     * syncing, and hold what is local so far. A root that was complete keeps its last complete
     * value while it waits again, so it never regresses to a partial one. */
    readonly pending: readonly string[];
}
/**
 * How a parent replica answers a document for a child: the subsets whose rows the child syncs and
 * evaluates over, and the values of the roots that read too many rows to send (an aggregate over a
 * whole type), which the parent evaluates itself.
 */
export interface WatchQueryPlan {
    readonly subsets: readonly CompiledSubset[];
    readonly values: Readonly<Record<string, unknown>>;
}
/** A document's plan, from a replica that keeps it live: again whenever it changes. */
export type WatchQueryPlans = (
    document: QueryDocument,
    settings?: WatchQueryOptions
) => Stream.Stream<WatchQueryPlan, BackendError>;

/** A root that reads more rows than this is answered with its value instead of its rows. */
export const LOCAL_ROW_LIMIT = 200;

/** How many discovery passes an evaluation makes before it reports the document as unsatisfiable. */
const MAX_PASSES = 16;
const subsetKeys = Table.make<CompiledSubset>({ name: "scan" });
/** What an evaluation read of one object type: the rows it saw, and the filters it read through
 * (`true` for the whole type). */
interface Reads {
    readonly keys: Set<string>;
    readonly filters: (Query["where"] | true)[];
}
/** Changes this close together are evaluated once. */
const SETTLE_MS = 4;

/** An equality lookup on one field, with nothing else in its query: `field = literal`. */
interface Lookup {
    readonly objectType: string;
    /** The field reference, as the query reads it. */
    readonly field: unknown;
    readonly value: unknown;
}
type Where = {
    kind?: string;
    value?: { left?: unknown; right?: { kind?: string; value?: { value?: unknown } } };
};
const lookupOf = (subset: CompiledSubset): Lookup | undefined => {
    const query = subset.query;
    // A window over the lookup (`first()`, a page) is covered once every matching row is local.
    if (!query || Object.keys(query).some((key) => !["where", "limit", "offset", "orderBy"].includes(key)))
        return undefined;
    const where = query.where as Where | undefined;
    if (where?.kind !== "eq" || where.value?.right?.kind !== "literal") return undefined;
    const value = where.value.right.value?.value;
    if (value === null || value === undefined || typeof value === "object") return undefined;
    return { objectType: subset.objectType, field: where.value.left, value };
};
/** The lookups an `in` subset loads at once, as `batchOf` makes them. */
const batchLookups = (subset: CompiledSubset): { field: unknown; values: readonly unknown[] } | undefined => {
    const query = subset.query;
    if (!query || Object.keys(query).some((key) => key !== "where")) return undefined;
    const where = query.where as Where | undefined;
    const values = where?.value?.right?.value?.value;
    if (where?.kind !== "in" || where.value?.right?.kind !== "literal" || !Array.isArray(values))
        return undefined;
    return { field: where.value.left, values };
};
const lookupGroup = (objectType: string, field: unknown) => JSON.stringify([objectType, field]);
/** One subset for several lookups on the same field: `field in [values]`. */
const batchOf = (lookups: readonly Lookup[]): CompiledSubset => ({
    objectType: lookups[0]!.objectType,
    query: {
        where: {
            kind: "in",
            value: {
                left: lookups[0]!.field,
                right: {
                    kind: "literal",
                    value: { value: [...new Set(lookups.map((lookup) => lookup.value))] },
                },
            },
        },
    } as Query,
});

/** A document's roots, each as a document of its own, so each reports its own completeness. */
const rootsCache = new WeakMap<QueryDocument, readonly { name: string; document: QueryDocument }[]>();
const rootsOf = (document: QueryDocument) => {
    let roots = rootsCache.get(document);
    if (!roots) {
        const named = document.select.every((selection) => selection.kind === "sub");
        roots = named
            ? document.select.map((selection) => ({
                  name: (selection.value as { name: string }).name,
                  document: { ...document, select: [selection] },
              }))
            : [{ name: "", document }];
        rootsCache.set(document, roots);
    }
    return roots;
};

interface Evaluation {
    readonly values: Record<string, unknown>;
    readonly pending: readonly string[];
    /** Subsets read without coverage, to acquire. */
    readonly missing: Map<string, CompiledSubset>;
    /** Each root evaluated here: the covering subsets its covered reads went through, and how
     * many rows it read. */
    readonly roots: Map<string, { readonly used: Map<string, CompiledSubset>; readonly rows: number }>;
}

export const makeWatchQuery = (options: {
    readonly engine: ReplicaService;
    readonly ir: OntologyIR;
    readonly context?: Record<string, unknown>;
    /** The parent's plan for a document, when this replica syncs from a replica that offers one. */
    readonly plans?: WatchQueryPlans;
}) => {
    const { engine, ir } = options;
    const primaryKeys = new Map(ir.objectTypes.map((type) => [type.name, type.primaryKey]));

    /** Keeps a document evaluated: `emit` gets every evaluation, complete or not. */
    const watch = (
        document: QueryDocument,
        settings: WatchQueryOptions | undefined,
        emit: (evaluation: Evaluation) => Effect.Effect<void>
    ) =>
        Effect.gen(function* () {
            const scope = yield* Effect.scope;
            // Subscribe before the first read, so no change between them is lost.
            const changes = yield* engine.visibleChangedRows;
            /** What the last evaluation read, by object type. A change elsewhere can't affect it. */
            let read = new Map<string, Reads>();
            /** The visible revision the last evaluation read; commits up to it are already in it. */
            let evaluated = -1;
            const affects = (change: { objectType: string; key: unknown; value?: unknown }) => {
                const reads = read.get(change.objectType);
                if (!reads) return false;
                if (reads.keys.has(JSON.stringify(change.key))) return true;
                return (
                    change.value !== undefined &&
                    reads.filters.some((filter) => filter === true || matches(change.value, filter))
                );
            };
            /** Roots the parent answers with their values; this replica doesn't evaluate them. */
            const remote = new Map<string, unknown>();
            /** Subsets this watch holds demand for: its own, and its parent's (released when the
             * parent stops reading them). */
            const held = new Map<string, { subset: CompiledSubset; scope?: Scope.Closeable }>();
            /** Held batches by lookup group: the values each one loads. */
            const batches = new Map<
                string,
                { key: string; subset: CompiledSubset; values: Set<unknown> }[]
            >();
            const addBatch = (
                key: string,
                subset: CompiledSubset,
                field: unknown,
                values: Iterable<unknown>
            ) => {
                const group = lookupGroup(subset.objectType, field);
                if (!batches.has(group)) batches.set(group, []);
                batches.get(group)!.push({ key, subset, values: new Set(values) });
            };
            const dropBatch = (key: string) => {
                for (const [group, list] of batches) {
                    const kept = list.filter((batch) => batch.key !== key);
                    if (kept.length) batches.set(group, kept);
                    else batches.delete(group);
                }
            };

            const evaluateLocally = engine.localTransaction((tx, reader) =>
                Effect.gen(function* () {
                    const missing = new Map<string, CompiledSubset>();
                    const roots: Evaluation["roots"] = new Map();
                    const reads = new Map<string, Reads>();
                    const values: Record<string, unknown> = {};
                    const pending: string[] = [];
                    for (const root of rootsOf(document)) {
                        if (remote.has(root.name)) {
                            values[root.name] = remote.get(root.name);
                            continue;
                        }
                        let complete = true;
                        let rowCount = 0;
                        const used = new Map<string, CompiledSubset>();
                        const result = yield* executeQuery(root.document, {
                            reader: {
                                ir,
                                loadSubset: (objectType, query) =>
                                    Effect.gen(function* () {
                                        const subset: CompiledSubset = { objectType, query };
                                        const key = subsetKeys.encode(subset);
                                        const lookup = lookupOf(subset);
                                        const covering = (lookup
                                            ? batches
                                                  .get(lookupGroup(objectType, lookup.field))
                                                  ?.find((candidate) => candidate.values.has(lookup.value))
                                            : undefined) ?? { key, subset };
                                        const covered =
                                            held.has(covering.key) &&
                                            (yield* engine.hasCoverage(tx, covering.subset));
                                        const rows = yield* reader.loadSubset(objectType, query);
                                        rowCount += rows.length;
                                        if (covered) used.set(covering.key, covering.subset);
                                        else {
                                            missing.set(key, subset);
                                            // A local row answers a lookup of its own key.
                                            const primaryKey = primaryKeys.get(objectType);
                                            const ownRow =
                                                rows.length > 0 &&
                                                primaryKey !== undefined &&
                                                primaryKeyLookup(query, primaryKey) !== undefined;
                                            if (!ownRow) complete = false;
                                        }
                                        let typeReads = reads.get(objectType);
                                        if (!typeReads)
                                            reads.set(
                                                objectType,
                                                (typeReads = { keys: new Set(), filters: [] })
                                            );
                                        typeReads.filters.push(query?.where ?? true);
                                        for (const row of rows) typeReads.keys.add(JSON.stringify(row.key));
                                        return rows;
                                    }).pipe(
                                        Effect.mapError((cause) =>
                                            classifyBackendFailure("replica.watchQuery", cause)
                                        )
                                    ),
                            },
                            inputs: settings?.inputs,
                            context: options.context,
                            mode: "projection",
                        });
                        Object.assign(values, result.value as Record<string, unknown>);
                        if (!complete) pending.push(root.name);
                        roots.set(root.name, { used, rows: rowCount });
                    }
                    read = reads;
                    evaluated = yield* engine.visibleRevision(tx);
                    return { values, pending, missing, roots } satisfies Evaluation;
                })
            );

            /** Hold demand for a subset (in `release` when given, else for the watch) and sync it. */
            const hold = (key: string, subset: CompiledSubset, release?: Scope.Closeable) =>
                Effect.gen(function* () {
                    if (!held.has(key)) {
                        held.set(key, { subset, ...(release ? { scope: release } : {}) });
                        yield* Scope.provide(engine.demand(subset), release ?? scope);
                    }
                    yield* engine.syncSubset(subset, { resultType: "complete" });
                });

            /** Acquire what an evaluation missed. Lookups on one field load as one batch. */
            const acquire = (missing: Map<string, CompiledSubset>) => {
                const grouped = new Map<string, { key: string; subset: CompiledSubset; lookup: Lookup }[]>();
                const subsets: [string, CompiledSubset][] = [];
                for (const [key, subset] of missing) {
                    const lookup = lookupOf(subset);
                    if (!lookup) {
                        subsets.push([key, subset]);
                        continue;
                    }
                    const group = lookupGroup(lookup.objectType, lookup.field);
                    if (!grouped.has(group)) grouped.set(group, []);
                    grouped.get(group)!.push({ key, subset, lookup });
                }
                for (const members of grouped.values()) {
                    if (members.length === 1) {
                        subsets.push([members[0]!.key, members[0]!.subset]);
                        continue;
                    }
                    const lookups = members.map((member) => member.lookup);
                    const subset = batchOf(lookups);
                    const key = subsetKeys.encode(subset);
                    addBatch(
                        key,
                        subset,
                        lookups[0]!.field,
                        lookups.map((lookup) => lookup.value)
                    );
                    subsets.push([key, subset]);
                }
                return Effect.forEach(subsets, ([key, subset]) => hold(key, subset), {
                    concurrency: "unbounded",
                    discard: true,
                });
            };

            /** Whether this watch acquires what it misses itself, or still waits for its parent's subsets. */
            let discovers = !options.plans;

            /** Evaluate, emitting each pass, and acquire what's missing until nothing is (or until
             * the parent's plan is due). */
            const evaluate = Effect.gen(function* () {
                for (let pass = 0; pass < MAX_PASSES; pass++) {
                    const evaluation = yield* evaluateLocally;
                    yield* emit(evaluation);
                    if (!evaluation.missing.size || !discovers) return;
                    yield* acquire(evaluation.missing);
                }
                return yield* new BackendError({
                    operation: "replica.watchQuery",
                    kind: "Unavailable",
                    retryable: true,
                    message: "The query kept discovering subsets it doesn't cover.",
                });
            }).pipe(Effect.withSpan("Replica.watchQuery.evaluate"));

            // Coalesce: while an evaluation runs, any number of triggers leave one pending.
            const triggers = yield* Queue.sliding<void>(1);
            yield* changes.pipe(
                // A commit the last evaluation already read (its own syncs, say) can't change it.
                Stream.filter(
                    (commit) =>
                        commit.revision > evaluated &&
                        (commit.changes === undefined || commit.changes.some(affects))
                ),
                Stream.runForEach(() => Queue.offer(triggers, undefined)),
                Effect.forkIn(scope)
            );

            if (options.plans) {
                // Take the parent's values; hold its subsets, and release the ones it stops reading.
                const parent = options.plans(document, settings).pipe(
                    Stream.runForEach((plan) =>
                        Effect.gen(function* () {
                            remote.clear();
                            for (const [root, value] of Object.entries(plan.values)) remote.set(root, value);
                            const next = new Map(
                                plan.subsets.map((subset) => [subsetKeys.encode(subset), subset])
                            );
                            for (const [key, entry] of held)
                                if (entry.scope && !next.has(key)) {
                                    held.delete(key);
                                    dropBatch(key);
                                    yield* Scope.close(entry.scope, Exit.void);
                                }
                            yield* Effect.forEach(
                                [...next].filter(([key]) => !held.has(key)),
                                ([key, subset]) =>
                                    Effect.gen(function* () {
                                        const batch = batchLookups(subset);
                                        if (batch) addBatch(key, subset, batch.field, batch.values);
                                        yield* hold(key, subset, yield* Scope.fork(scope));
                                    }),
                                { concurrency: "unbounded", discard: true }
                            );
                            discovers = true;
                            yield* Queue.offer(triggers, undefined);
                        })
                    ),
                    // Without the parent's plan, find the subsets a level at a time.
                    Effect.catchCause((cause) =>
                        Cause.hasInterruptsOnly(cause)
                            ? Effect.failCause(cause)
                            : Effect.sync(() => {
                                  discovers = true;
                              }).pipe(Effect.andThen(Queue.offer(triggers, undefined)))
                    )
                );
                yield* Effect.forkIn(parent, scope);
            }

            yield* evaluate;
            while (true) {
                yield* Queue.take(triggers);
                // Let a burst of changes (a sync installing several subsets) settle first.
                yield* Effect.sleep(SETTLE_MS);
                yield* Queue.poll(triggers);
                yield* evaluate;
            }
        }).pipe(Effect.mapError((cause) => classifyBackendFailure("replica.watchQuery", cause)));

    /** Runs `watch` as a stream of what `select` makes of each evaluation, without repeats. */
    const stream = <A>(
        document: QueryDocument,
        settings: WatchQueryOptions | undefined,
        select: (evaluation: Evaluation) => A | undefined
    ): Stream.Stream<A, BackendError> =>
        Stream.callback<A, BackendError>((queue) =>
            Effect.gen(function* () {
                let previous: string | undefined;
                yield* watch(document, settings, (evaluation) => {
                    const value = select(evaluation);
                    if (value === undefined) return Effect.void;
                    let encoded: string | undefined;
                    try {
                        encoded = JSON.stringify(value);
                    } catch {
                        // Values JSON can't encode (bigints) are always emitted.
                    }
                    if (encoded !== undefined && encoded === previous) return Effect.void;
                    previous = encoded;
                    return Queue.offer(queue, value).pipe(Effect.asVoid);
                }).pipe(
                    Effect.scoped,
                    Effect.catchCause((cause) => Queue.failCause(queue, cause)),
                    Effect.forkScoped
                );
            })
        );

    return {
        /** The document's result on each evaluation, with the roots still pending. */
        watchQuery: (document: QueryDocument, settings?: WatchQueryOptions) => {
            const complete = new Map<string, unknown>();
            return stream<WatchQueryResult>(document, settings, (evaluation) => {
                const values = { ...evaluation.values };
                const pending: string[] = [];
                const waiting = new Set(evaluation.pending);
                for (const root of rootsOf(document)) {
                    for (const name of root.name ? [root.name] : Object.keys(values)) {
                        if (!waiting.has(root.name)) complete.set(name, values[name]);
                        else if (complete.has(name)) values[name] = complete.get(name);
                        else pending.push(name);
                    }
                }
                return { values, pending };
            });
        },
        /** A child's plan for the document, once an evaluation reads only covered subsets, and
         * again whenever it changes: the subsets of the roots that read few rows, and the values
         * of the rest. The watch holds the subsets for as long as the stream runs. */
        watchQueryPlans: ((document, settings) =>
            stream<WatchQueryPlan>(document, settings, (evaluation) => {
                if (evaluation.missing.size) return undefined;
                const subsets = new Map<string, CompiledSubset>();
                const values: Record<string, unknown> = {};
                for (const root of rootsOf(document)) {
                    const evaluated = evaluation.roots.get(root.name);
                    // Roots this replica's own parent answers stay answered by value.
                    if (!evaluated || (root.name && evaluated.rows > LOCAL_ROW_LIMIT))
                        values[root.name] = evaluation.values[root.name];
                    else for (const [key, subset] of evaluated.used) subsets.set(key, subset);
                }
                return {
                    subsets: [...subsets]
                        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                        .map(([, subset]) => subset),
                    values,
                };
            })) satisfies WatchQueryPlans,
    };
};
