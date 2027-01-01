import {
    committedQuery,
    localProgress,
    maintainedResults,
    mergeWrites,
    type QueryReader,
    type LiveQueryBatch,
    type QueryWrites,
} from "@party-stack/ontology-backend/query";
import { getVisible, getVisibleMany } from "@party-stack/ontology-storage/overlay";
import { afterCursor, compileFilter, windowChanges } from "@party-stack/ontology-storage/query";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect, PubSub, Stream } from "effect";
import type { BackendError } from "@party-stack/ontology-backend";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";
import type { Key, Query, Row } from "@party-stack/ontology-storage";
import type { Overlay } from "@party-stack/ontology-storage/overlay";
import type { ReadTransaction, Transaction } from "@party-stack/ontology-storage/tables";
import type { Scope } from "effect";

type Value = Record<string, unknown>;
export interface VisibleCommit {
    readonly revision: number;
    readonly previous: number;
    readonly reset: boolean;
    readonly changes: readonly { objectType: string; key: Key; value?: Value }[];
}
export interface ReplicaRowsBatch {
    /** Global local-visible revision represented by these rows and membership.
     * This is independent of upstream revisions and coverage readiness.
     */
    readonly revision: number;
    readonly reset: boolean;
    readonly rows: readonly Row<Value>[];
    readonly removed: readonly Key[];
}
const codec = Table.make<Value>({ name: "visible-row" });

// Each table's object type, per set of views: every transaction tracks the same views, and a
// large Ontology has thousands of tables.
const tableTypeCache = new WeakMap<
    ReadonlyMap<string, Overlay<Value>>,
    { size: number; types: Map<string, string> }
>();
const typesByTable = (views: ReadonlyMap<string, Overlay<Value>>) => {
    const cached = tableTypeCache.get(views);
    if (cached?.size === views.size) return cached.types;
    const types = new Map<string, string>();
    for (const [type, view] of views)
        for (const table of [view.base, view.inherited, view.overrides])
            if (table) types.set(table.name, type);
    tableTypeCache.set(views, { size: views.size, types });
    return types;
};

/** Capture before/after composed rows inside the write transaction. A large
 * transaction produces a reset hint instead of an unbounded in-memory event.
 */
export function trackVisible(
    tx: Transaction,
    views: ReadonlyMap<string, Overlay<Value>>,
    coverage: string,
    write: (table: string, key?: Key, value?: unknown) => void
) {
    let proofChanged = false;
    const before = new Map<string, { objectType: string; key: Key; encoded: string | undefined }>();
    const tableTypes = typesByTable(views);
    let reset = false;
    let bytes = 0;
    const remember = (objectType: string, key: Key, value: Value | undefined) => {
        const id = JSON.stringify([objectType, key]);
        if (reset || before.has(id)) return;
        const encoded = value === undefined ? undefined : codec.encode(value);
        bytes += new TextEncoder().encode(encoded ?? "").length;
        if (before.size >= 4096 || bytes > 1024 * 1024) {
            reset = true;
            before.clear();
        } else before.set(id, { objectType, key, encoded });
    };
    const touch = Effect.fnUntraced(function* (table: Table<unknown>, key: Key, value?: unknown) {
        write(table.name, key, value);
        if (table.name === coverage) proofChanged = true;
        const objectType = tableTypes.get(table.name);
        if (reset || !objectType || before.has(JSON.stringify([objectType, key]))) return;
        remember(objectType, key, yield* getVisible(tx, views.get(objectType)!, key));
    });
    const touchMany = Effect.fnUntraced(function* (
        table: Table<unknown>,
        candidates: readonly Key[],
        rows?: readonly Row<unknown>[]
    ) {
        for (let i = 0; i < candidates.length; i++) write(table.name, candidates[i], rows?.[i]?.value);
        if (table.name === coverage) proofChanged = true;
        const objectType = tableTypes.get(table.name);
        if (reset || !objectType) return;
        const keys = candidates.filter((key) => !before.has(JSON.stringify([objectType, key])));
        if (!keys.length) return;
        const values = yield* getVisibleMany(tx, views.get(objectType)!, keys);
        for (const key of keys) {
            if (reset) break;
            remember(objectType, key, values.get(key));
        }
    });
    // A local transaction may refer to a base table by name, without the
    // engine's table object. Apply the same post-codec key check on that path.
    const writable = <A>(table: Table<A>): Table<A> => {
        const type = tableTypes.get(table.name);
        if (!type) return table;
        const base = views.get(type)!.base;
        return table.name === base.name && base.keyField !== undefined && table.keyField !== base.keyField
            ? { ...table, keyField: base.keyField }
            : table;
    };
    const wrapped: Transaction & { readonly resetVisible: () => void } = {
        ...tx,
        // A definition reset clears rows written under another schema; they cannot be read
        // back with the new codecs, so report a full reset instead of per-row changes.
        resetVisible: () => {
            reset = true;
            before.clear();
        },
        insert: (table, key, value) =>
            touch(table as Table<unknown>, key, value).pipe(
                Effect.andThen(tx.insert(writable(table), key, value))
            ),
        put: (table, key, value) =>
            touch(table as Table<unknown>, key, value).pipe(
                Effect.andThen(tx.put(writable(table), key, value))
            ),
        putMany: (table, rows) =>
            touchMany(
                table as Table<unknown>,
                rows.map((row) => row.key),
                rows
            ).pipe(Effect.andThen(tx.putMany(writable(table), rows))),
        ...(tx.deleteMany && {
            deleteMany: <A>(table: Table<A>, keys: readonly Key[]) =>
                touchMany(table as Table<unknown>, keys).pipe(Effect.andThen(tx.deleteMany!(table, keys))),
        }),
        delete: (table, key) =>
            touch(table as Table<unknown>, key).pipe(Effect.andThen(tx.delete(table, key))),
        clear: (table) =>
            Effect.gen(function* () {
                write(table.name);
                if (table.name === coverage) proofChanged = true;
                if (tableTypes.has(table.name) && !reset) {
                    // Only sparse overlays normally use clear. Bound this read as well.
                    const rows = yield* tx.query(table, { limit: 4097 });
                    if (rows.length > 4096) {
                        reset = true;
                        before.clear();
                    } else for (const row of rows) yield* touch(table as Table<unknown>, row.key);
                }
                yield* tx.clear(table);
            }),
    };
    return {
        tx: wrapped,
        // A caller that already composed the preimage can avoid a second read.
        remember,
        finish: Effect.gen(function* () {
            const changes: VisibleCommit["changes"][number][] = [];
            const keys = new Map<string, Key[]>();
            for (const entry of before.values()) {
                const group = keys.get(entry.objectType) ?? [];
                group.push(entry.key);
                keys.set(entry.objectType, group);
            }
            const after = new Map<string, Map<Key, Value | undefined>>();
            for (const [objectType, ids] of keys)
                after.set(objectType, yield* getVisibleMany(tx, views.get(objectType)!, ids));
            for (const entry of before.values()) {
                const value = after.get(entry.objectType)?.get(entry.key);
                const encoded = value === undefined ? undefined : codec.encode(value);
                if (encoded !== entry.encoded) {
                    bytes += new TextEncoder().encode(encoded ?? "").length;
                    if (bytes > 1024 * 1024) {
                        reset = true;
                        break;
                    }
                    changes.push({ objectType: entry.objectType, key: entry.key, value });
                }
            }
            return { reset, changes: reset ? [] : changes, ...(proofChanged ? { proofChanged: true } : {}) };
        }).pipe(Effect.withSpan("Replica.visible.finish")),
    };
}

/** Subscribe before the initial read. Lost/coalesced notifications repair from a
 * local snapshot. Ordinary commits recheck only the edited keys and refill
 * any holes that open in a leading window.
 */
export function observeRows(options: {
    objectType: string;
    query?: Query;
    changes: Effect.Effect<Stream.Stream<VisibleCommit>, BackendError, Scope.Scope>;
    read: (
        body: (
            tx: ReadTransaction
        ) => Effect.Effect<
            { revision: number; rows: readonly Row<Value>[] },
            import("@party-stack/ontology-storage").OntologyStorageError
        >
    ) => Effect.Effect<{ revision: number; rows: readonly Row<Value>[] }, BackendError>;
    snapshot: (
        tx: ReadTransaction,
        scan: Query,
        initial: boolean
    ) => Effect.Effect<
        { revision: number; rows: readonly Row<Value>[] },
        import("@party-stack/ontology-storage").OntologyStorageError
    >;
}): Stream.Stream<ReplicaRowsBatch, BackendError> {
    return Stream.unwrap(
        Effect.gen(function* () {
            const changes = yield* options.changes;
            const query = options.query ?? {};
            // Don't turn an arbitrary deep offset into an unbounded allocation.
            const deep = (query.offset ?? 0) > 4096;
            const window =
                !deep && (query.limit !== undefined || query.offset)
                    ? windowChanges<Value>(query)
                    : undefined;
            const test = compileFilter(query.where);
            const read = (
                reason: "initial" | "reset" | "gap" | "offset" | "refill",
                scan = window?.scan ?? query
            ) =>
                options
                    .read((tx) => options.snapshot(tx, scan, reason === "initial"))
                    .pipe(
                        Effect.tap((result) => Effect.annotateCurrentSpan({ rows: result.rows.length })),
                        Effect.withSpan("Replica.observe.read", {
                            attributes: { objectType: options.objectType, reason },
                        })
                    );
            const initial = yield* read("initial");
            let revision = initial.revision;
            const restore = (rows: readonly Row<Value>[]) => ({
                revision,
                reset: true,
                rows: window ? window.start(rows) : rows,
                removed: [],
            });
            const repair = Effect.fnUntraced(function* (reason: "reset" | "gap" | "offset") {
                const next = yield* read(reason);
                revision = next.revision;
                return restore(next.rows);
            });
            return Stream.concat(
                Stream.make(restore(initial.rows)),
                changes.pipe(
                    Stream.mapEffect((commit) =>
                        Effect.gen(function* () {
                            if (commit.revision <= revision)
                                return { revision, reset: false, rows: [], removed: [] };
                            const own = commit.changes.filter((row) => row.objectType === options.objectType);
                            if (commit.reset || commit.previous !== revision)
                                return yield* repair(commit.reset ? "reset" : "gap");
                            if (deep && own.length) return yield* repair("offset");
                            revision = commit.revision;
                            if (!own.length) return { revision, reset: false, rows: [], removed: [] };
                            if (window) {
                                const update = window.update(own);
                                const extra = update.refill
                                    ? yield* read("refill", update.refill)
                                    : undefined;
                                if (extra && extra.revision !== revision) return yield* repair("gap");
                                return { revision, reset: false, ...update.finish(extra?.rows ?? []) };
                            }
                            const rows: Row<Value>[] = [];
                            const removed: Key[] = [];
                            for (const { key, value } of own) {
                                if (value !== undefined && test(value) && afterCursor({ key, value }, query))
                                    rows.push({ key, value });
                                else removed.push(key);
                            }
                            return { revision, reset: false, rows, removed };
                        })
                    )
                )
            );
        })
    );
}

/** A resident view and a server view share the same reducers. The replica
 * has a different snapshot fence and can include unconfirmed local edits.
 * Attach before reading, then fall back to a fresh snapshot on any gap. */
export function residentQuery(source: {
    readonly ir: OntologyIR;
    readonly context?: Record<string, unknown>;
    readonly changes: Effect.Effect<PubSub.Subscription<VisibleCommit>, BackendError, Scope.Scope>;
    readonly checkpoint?: (
        document: QueryDocument,
        inputs?: Record<string, unknown>
    ) => Effect.Effect<{ batch: LiveQueryBatch; next?: number } | undefined, BackendError>;
    readonly snapshot: <A>(
        read: (revision: number, reader: QueryReader) => Effect.Effect<A, BackendError>
    ) => Effect.Effect<A, BackendError>;
}) {
    return (document: QueryDocument, inputs?: Record<string, unknown>, checkpoint = false) =>
        Stream.unwrap(
            Effect.gen(function* () {
                const changes = yield* source.changes;
                const maintain = committedQuery(source, document, inputs);
                let revision: number | undefined;
                let pending: QueryWrites | null = null;
                const wait = Effect.gen(function* () {
                    for (;;) {
                        let updated = false;
                        for (const commit of yield* PubSub.takeAll(changes)) {
                            if (revision !== undefined && commit.revision <= revision) continue;
                            updated = true;
                            pending =
                                commit.reset || commit.previous !== revision
                                    ? null
                                    : (mergeWrites(pending, commit.changes) ?? null);
                            revision = commit.revision;
                        }
                        if (updated) return;
                    }
                });
                const read =
                    checkpoint && source.checkpoint
                        ? Effect.map(source.checkpoint(document, inputs), (tick) => {
                              revision = tick?.batch.revision;
                              pending = [];
                              return tick;
                          })
                        : source.snapshot((current, reader) =>
                              Effect.gen(function* () {
                                  const tick = yield* maintain(reader, revision === current ? pending : null);
                                  revision = current;
                                  pending = [];
                                  if (tick)
                                      return {
                                          next: tick.next,
                                          batch: { ...tick.batch, ...localProgress, revision: current },
                                      };
                              })
                          );
                return maintainedResults(wait, read);
            })
        );
}
