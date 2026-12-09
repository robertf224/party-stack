/**
 * A query document kept live by the replica: one request for a whole document, answered from
 * the replica's own store.
 *
 * Each evaluation runs the document in one local transaction over visible state (base plus the
 * predictions of pending actions). Every subset it reads that the replica doesn't cover yet is
 * recorded; the watch then holds demand for those subsets, syncs them, and evaluates again,
 * until one evaluation reads only covered subsets (correlated reads, such as the comments of
 * the issues just read, are discovered a level per pass, as pins discover theirs). The shared
 * executor reads a correlated row with one equality lookup per parent row (`Person where
 * personId = p` for each issue), so a pass groups those lookups by type and field into one
 * `in` subset, holds and syncs that, and counts each lookup as covered by it: one load per link
 * per pass instead of one per row. A pass acquires its subsets concurrently. After that, a
 * visible change evaluates the document again, in one transaction and without a round trip,
 * only if it could change the result: a changed row the last evaluation read, or one whose new
 * value matches a filter it read through.
 * Changes that arrive during an evaluation are coalesced into the next one, and a result equal
 * to the previous one isn't emitted again.
 *
 * The watch holds its demand for as long as the stream runs; closing the stream releases it.
 */
import { BackendError, classifyBackendFailure } from "@party-stack/ontology-backend";
import { executeQuery } from "@party-stack/ontology-backend/query";
import { matches } from "@party-stack/ontology-storage/query";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect, Queue, Scope, Stream } from "effect";
import type { ReplicaService } from "./engine.js";
import type { CompiledSubset } from "@party-stack/ontology-backend/subset";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";
import type { Query } from "@party-stack/ontology-storage";

export interface WatchQueryOptions {
    readonly inputs?: Record<string, unknown>;
}

/** How many discovery passes a watch makes before it reports the document as unsatisfiable. */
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
const lookupOf = (subset: CompiledSubset): Lookup | undefined => {
    const query = subset.query;
    // A window over the lookup (`first()`, a page) is covered once every matching row is local.
    if (!query || Object.keys(query).some((key) => !["where", "limit", "offset", "orderBy"].includes(key)))
        return undefined;
    const where = query.where as
        | {
              kind?: string;
              value?: { left?: unknown; right?: { kind?: string; value?: { value?: unknown } } };
          }
        | undefined;
    if (where?.kind !== "eq" || where.value?.right?.kind !== "literal") return undefined;
    const value = where.value.right.value?.value;
    if (value === null || value === undefined || typeof value === "object") return undefined;
    return { objectType: subset.objectType, field: where.value.left, value };
};
const lookupGroup = (lookup: Lookup) => JSON.stringify([lookup.objectType, lookup.field]);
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

export const makeWatchQuery =
    (options: {
        readonly engine: ReplicaService;
        readonly ir: OntologyIR;
        readonly context?: Record<string, unknown>;
    }) =>
    (
        document: QueryDocument,
        settings?: WatchQueryOptions
    ): Stream.Stream<Record<string, unknown>, BackendError> =>
        Stream.unwrap(
            Effect.gen(function* () {
                const { engine, ir } = options;
                const scope = yield* Effect.scope;
                // Subscribe before the first read, so no change between them is lost.
                const changes = yield* engine.visibleChangedRows;
                /** What the last evaluation read, by object type: the rows it saw, and the filters it
                 * read through (`true` for a whole type). A change elsewhere can't affect it. */
                let read = new Map<string, Reads>();
                const affects = (change: { objectType: string; key: unknown; value?: unknown }) => {
                    const reads = read.get(change.objectType);
                    if (!reads) return false;
                    if (reads.keys.has(JSON.stringify(change.key))) return true;
                    return (
                        change.value !== undefined &&
                        reads.filters.some((filter) => filter === true || matches(change.value, filter))
                    );
                };
                const held = new Map<string, CompiledSubset>();
                /** Held batches by lookup group: the values each one loads. */
                const batches = new Map<string, { subset: CompiledSubset; values: Set<unknown> }[]>();

                /** One evaluation in a local transaction: the result, and the subsets it read without coverage. */
                const evaluateLocally = engine.localTransaction((tx, reader) =>
                    Effect.gen(function* () {
                        const missing = new Map<string, CompiledSubset>();
                        const reads = new Map<string, Reads>();
                        const result = yield* executeQuery(document, {
                            reader: {
                                ir,
                                loadSubset: (objectType, query) =>
                                    Effect.gen(function* () {
                                        const subset: CompiledSubset = { objectType, query };
                                        const key = subsetKeys.encode(subset);
                                        const lookup = lookupOf(subset);
                                        const batch = lookup
                                            ? batches
                                                  .get(lookupGroup(lookup))
                                                  ?.find((candidate) => candidate.values.has(lookup.value))
                                            : undefined;
                                        const covered = batch
                                            ? yield* engine.hasCoverage(tx, batch.subset)
                                            : held.has(key) && (yield* engine.hasCoverage(tx, subset));
                                        if (!covered) missing.set(key, subset);
                                        const rows = yield* reader.loadSubset(objectType, query);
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
                        read = reads;
                        return { values: result.value as Record<string, unknown>, missing };
                    })
                );

                /** Evaluate until every subset the document reads is held and covered. */
                const evaluate = Effect.gen(function* () {
                    for (let pass = 0; pass < MAX_PASSES; pass++) {
                        const { values, missing } = yield* evaluateLocally;
                        if (!missing.size) return values;
                        // Lookups on the same field load as one batch; the rest load as read.
                        const grouped = new Map<
                            string,
                            { key: string; subset: CompiledSubset; lookup: Lookup }[]
                        >();
                        const acquire: [string, CompiledSubset][] = [];
                        for (const [key, subset] of missing) {
                            const lookup = lookupOf(subset);
                            if (!lookup) {
                                acquire.push([key, subset]);
                                continue;
                            }
                            const group = lookupGroup(lookup);
                            if (!grouped.has(group)) grouped.set(group, []);
                            grouped.get(group)!.push({ key, subset, lookup });
                        }
                        for (const [group, members] of grouped) {
                            if (members.length === 1) {
                                acquire.push([members[0]!.key, members[0]!.subset]);
                                continue;
                            }
                            const lookups = members.map((member) => member.lookup);
                            const subset = batchOf(lookups);
                            if (!batches.has(group)) batches.set(group, []);
                            batches
                                .get(group)!
                                .push({ subset, values: new Set(lookups.map((lookup) => lookup.value)) });
                            acquire.push([subsetKeys.encode(subset), subset]);
                        }
                        yield* Effect.forEach(
                            acquire,
                            ([key, subset]) =>
                                Effect.gen(function* () {
                                    if (!held.has(key)) {
                                        yield* Scope.provide(engine.demand(subset), scope);
                                        held.set(key, subset);
                                    }
                                    yield* engine.syncSubset(subset, { resultType: "complete" });
                                }),
                            { concurrency: "unbounded", discard: true }
                        );
                    }
                    return yield* new BackendError({
                        operation: "replica.watchQuery",
                        kind: "Unavailable",
                        retryable: true,
                        message: "The query kept discovering subsets it doesn't cover.",
                    });
                }).pipe(Effect.withSpan("Replica.watchQuery.evaluate"));

                // Coalesce: while an evaluation runs, any number of changes leave one pending.
                const pending = yield* Queue.sliding<void>(1);
                yield* changes.pipe(
                    Stream.filter((changed) => changed === undefined || changed.some(affects)),
                    Stream.runForEach(() => Queue.offer(pending, undefined)),
                    Effect.forkIn(scope)
                );
                let previous: string | undefined;
                const distinct = (values: Record<string, unknown>) => {
                    let encoded: string | undefined;
                    try {
                        encoded = JSON.stringify(values);
                    } catch {
                        // Values JSON can't encode (bigints) are always emitted.
                    }
                    if (encoded !== undefined && encoded === previous) return [];
                    previous = encoded;
                    return [values];
                };
                return Stream.concat(
                    Stream.fromEffect(evaluate),
                    Stream.fromQueue(pending).pipe(
                        // Let a burst of changes (a sync installing several subsets) settle first.
                        Stream.mapEffect(() =>
                            Effect.sleep(SETTLE_MS).pipe(
                                Effect.andThen(Queue.poll(pending)),
                                Effect.andThen(evaluate)
                            )
                        )
                    )
                ).pipe(Stream.flatMap((values) => Stream.fromIterable(distinct(values))));
            }).pipe(Effect.mapError((cause) => classifyBackendFailure("replica.watchQuery", cause)))
        );
