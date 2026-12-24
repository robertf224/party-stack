import { UniqueConstraint } from "@party-stack/ontology-storage";
import {
    caseInsensitiveIndex,
    scalarKey,
    storageError,
    INDEX_BACKFILL_BATCH_SIZE,
    type DriverTransaction,
    type Entry,
    type Range,
    type StoredRow,
    type StoredIndex,
    type IndexUpdate,
} from "@party-stack/ontology-storage/driver";
import { OntologyStorageError } from "@party-stack/ontology-storage/tables";
import { Effect } from "effect";

// Array-valued IDB keys keep the exact ordering of the portable entries store,
// including the ascending key suffix. Logical indexes do not require new DDL.
// The DOM declarations in this workspace predate IDBIndex.getAllRecords.
// Older engines still use native key cursors for these requests.
type RecordIndex = IDBIndex & {
    getAllRecords?(options: {
        query: IDBKeyRange;
        count: number;
        direction: "next" | "prev";
    }): IDBRequest<{ readonly key: IDBValidKey }[]>;
};
type Projection = [table: string, index: string, value: string, key: string];
interface IndexedRow extends StoredRow {
    readonly projections?: readonly Projection[];
}
const field = "projections";
// Only a positive string prefix reads the hidden folded companion. Real
// scalar keys (including absence) still participate in normal ordering.
const folded = caseInsensitiveIndex("");
const missing = scalarKey(undefined);
const redundant = (index: string, value: string) => value === missing && index.startsWith(folded);
const projections = (table: string, key: string, values: IndexUpdate["indexValues"]) => {
    const keys: Projection[] = [];
    for (const [name, value] of Object.entries(values)) {
        if (typeof value === "string") {
            if (!redundant(name, value)) keys.push([table, name, value, key]);
        } else for (const item of value) keys.push([table, name, item, key]);
    }
    return keys;
};

/** The entire conversion belongs to one IDB versionchange transaction. Feed
 * the new index in bounded batches from existing, validated entry keys.
 * Until it commits, even an interruption or quota failure leaves v1 intact.
 * Backfilling existing rows from the entries store also works for table
 * codecs that are no longer installed in the application. */
export function installMultiEntry(tx: IDBTransaction, previous: number, keyRange: typeof IDBKeyRange) {
    const rows = tx.objectStore("rows");
    if (previous === 2) return; // Inline rows are already compatible.
    rows.createIndex(field, field, { multiEntry: true });
    if (previous === 0) return;
    const entries = tx.objectStore("entries");
    // Jump once per populated index to discover the actual v1 keys, including
    // hidden companions and tables for which there is no current client codec.
    const indexes = new Map<string, string[]>();
    const list = entries.openKeyCursor();
    list.onsuccess = () => {
        const cursor = list.result;
        if (cursor) {
            const [table, index] = cursor.key as Projection;
            const names = indexes.get(table) ?? [];
            names.push(index);
            indexes.set(table, names);
            cursor.continue([table, index, []]);
            return;
        }
        next();
    };
    const tables = indexes.entries();
    const byRow = entries.index("row");
    const next = () => {
        const item = tables.next();
        if (item.done) {
            tx.db.deleteObjectStore("entries");
            return;
        }
        const [table, names] = item.value;
        // Read the existing [table, index, key] index over exactly this page.
        // Even a row with many keys is cloned once and written at most once.
        const page = (after?: string) => {
            const lower = after === undefined ? [table] : [table, after];
            const read = rows.getAll(
                keyRange.bound(lower, [table, []], true),
                INDEX_BACKFILL_BATCH_SIZE
            ) as IDBRequest<StoredRow[]>;
            read.onsuccess = () => {
                const batch = read.result;
                const end = batch.length < INDEX_BACKFILL_BATCH_SIZE ? undefined : batch.at(-1)!.key;
                const projected = new Map<string, Projection[]>(batch.map((row) => [row.key, []]));
                let remaining = names.length;
                for (const name of names) {
                    const from = after === undefined ? [table, name] : [table, name, after];
                    const range = keyRange.bound(from, [table, name, end ?? []], true);
                    const keys = byRow.getAllKeys(range);
                    keys.onsuccess = () => {
                        for (const projection of keys.result as Projection[]) {
                            const values = projected.get(projection[3]);
                            if (!values) {
                                tx.abort();
                                return;
                            }
                            if (!redundant(name, projection[2])) values.push(projection);
                        }
                        if (--remaining > 0) return;
                        for (const row of batch) {
                            const values = projected.get(row.key)!;
                            if (values.length) rows.put({ ...row, projections: values });
                        }
                        // Native request order drains the writes before reading
                        // the next page. Any failed put aborts the versionchange.
                        if (end === undefined) next();
                        else page(end);
                    };
                }
            };
        };
        page();
    };
}

// One native multiEntry index, two kinds of record. Early indexes ride on the
// row for a single-request read. Adding an index to a populated table writes
// compact records instead, so adding or dropping it never rewrites every payload.
// Array table keys cannot collide with string table names. Both record shapes
// have the same row key suffix and the same native projection order.
type Auxiliary = { table: [string, string]; key: string; projections: readonly Projection[] };
export type IndexedRecord = IndexedRow | Auxiliary;
type Definition = StoredIndex & { readonly auxiliary?: true };
type Request = <A>(body: () => IDBRequest<A>) => Effect.Effect<A, OntologyStorageError>;
export function indexOperations(
    tx: IDBTransaction,
    run: Request,
    writePage: (rows: readonly IndexedRecord[]) => Effect.Effect<void, OntologyStorageError>,
    deletePage: (keys: readonly IDBValidKey[]) => Effect.Effect<void, OntologyStorageError>,
    keyRange: typeof IDBKeyRange,
    bounds: (table: string, index: string, range: Range) => IDBKeyRange
) {
    const auxiliary = new Map<string, Map<string, "scalar" | "array">>();
    const source = (): RecordIndex => tx.objectStore("rows").index(field);
    const records = ({ table, key, data, indexValues }: StoredRow): IndexedRecord[] => {
        const items = projections(table, key, indexValues ?? {});
        const separate = auxiliary.get(table);
        if (!separate?.size) return [{ table, key, data, projections: items }];
        const inline: Projection[] = [];
        const groups = new Map<string, Projection[]>();
        for (const name of separate.keys()) groups.set(name, []);
        for (const p of items) {
            const name = p[1].startsWith(folded) ? p[1].slice(folded.length) : p[1];
            (groups.get(name) ?? inline).push(p);
        }
        const output: IndexedRecord[] = [{ table, key, data, projections: inline }];
        for (const [index, projections] of groups) output.push({ table: [table, index], key, projections });
        return output;
    };
    // Refreshes commonly replace a dense page without changing the indexed
    // fields. Compare only compact records, with one bounded read per late index.
    // Sparse and out-of-order pages can always fall back to blind writes.
    const putMany = Effect.fnUntraced(function* (rows: readonly StoredRow[]) {
        const table = rows[0]?.table;
        const indexes = table && auxiliary.get(table);
        if (
            !indexes ||
            !indexes.size ||
            rows.length < 32 ||
            !rows.every((row, i) => row.table === table && (!i || rows[i - 1]!.key < row.key))
        )
            return yield* writePage(rows.flatMap(records));
        for (let i = 0; i < rows.length; i += INDEX_BACKFILL_BATCH_SIZE) {
            const batch = rows.slice(i, i + INDEX_BACKFILL_BATCH_SIZE);
            const existing = new Map<string, Map<string, readonly Projection[]>>();
            for (const index of indexes.keys()) {
                const key = [table, index];
                const range = keyRange.bound([key, batch[0]!.key], [key, batch.at(-1)!.key]);
                const stored = yield* run(
                    () => tx.objectStore("rows").getAll(range, batch.length) as IDBRequest<Auxiliary[]>
                );
                existing.set(index, new Map(stored.map((r) => [r.key, r.projections])));
            }
            yield* writePage(
                batch.flatMap(records).filter((r) => {
                    if ("data" in r) return true;
                    const old = existing.get(r.table[1])?.get(r.key);
                    return (
                        old?.length !== r.projections.length ||
                        old.some((p, j) => p[1] !== r.projections[j]![1] || p[2] !== r.projections[j]![2])
                    );
                })
            );
        }
    });
    const erase = (table: string, key: string): IDBValidKey[] => {
        const keys: IDBValidKey[] = [[table, key]];
        for (const name of auxiliary.get(table)?.keys() ?? []) keys.push([[table, name], key]);
        return keys;
    };
    const entries: DriverTransaction["entries"] = Effect.fnUntraced(function* (
        table: string,
        index: string,
        range: Range = {}
    ) {
        if (range.limit === 0) return [];
        const equal = range.lower !== undefined && range.lower === range.upper;
        const logical = index.startsWith(folded) ? index.slice(folded.length) : index;
        const count = range.limit;
        const compact =
            count !== undefined &&
            count <= INDEX_BACKFILL_BATCH_SIZE &&
            auxiliary.get(table)?.get(logical) === "scalar";
        // A compact scalar record already contains its index value and row
        // key. An ascending getAll avoids also cloning the composite index key
        // and primary key for each result. Equality needs only primary keys.
        if (range.direction !== "desc" && (range.hydrate || (!equal && compact))) {
            // For a membership lookup the equality bound identifies the
            // matching key. Only scalar indexes can ask for an ordered window.
            const rows = yield* run(
                () => source().getAll(bounds(table, index, range), range.limit) as IDBRequest<IndexedRecord[]>
            );
            return rows.map((row): Entry => ({
                table,
                index,
                key: row.key,
                row: "data" in row ? row : undefined,
                value: equal ? range.lower! : row.projections!.find((p) => p[1] === index)![2],
            }));
        }
        if (range.direction !== "desc" && equal) {
            const keys = yield* run(() => source().getAllKeys(bounds(table, index, range), range.limit));
            return keys.map((primary): Entry => ({
                table,
                index,
                key: (primary as [IDBValidKey, string])[1],
                value: range.lower!,
            }));
        }
        // Reverse pages need direction support. Use key-only cursors for
        // inline and array indexes to avoid cloning a payload per match.
        if (compact && range.direction === "desc") {
            const dbIndex = source();
            if (typeof dbIndex.getAllRecords === "function") {
                const page = yield* run(() =>
                    dbIndex.getAllRecords!({
                        query: bounds(table, index, range),
                        count,
                        direction: "prev",
                    })
                );
                return page.map((record): Entry => {
                    const [, , value, key] = record.key as Projection;
                    return { table, index, key, value };
                });
            }
        }
        // getAllKeys returns primary keys here, not the index key we need for
        // a continuation. Key cursors also avoid cloning every candidate row.
        const result: Entry[] = [];
        let cursor = yield* run(() =>
            source().openKeyCursor(bounds(table, index, range), range.direction === "desc" ? "prev" : "next")
        );
        while (cursor) {
            const item: IDBCursor = cursor;
            const [, , value, key] = item.key as Projection;
            result.push({ table, index, value, key });
            if (result.length === range.limit) break;
            cursor = yield* run(() => {
                item.continue();
                return item.request as IDBRequest<IDBCursor | null>;
            });
        }
        return result;
    });
    // Fetch one page including its row payload. Remove the folded companion in
    // the same write. A membership row may have several entries in this page.
    const remove = Effect.fnUntraced(function* (table: string, index: string, companion?: string) {
        for (;;) {
            const rows = yield* run(
                () =>
                    source().getAll(bounds(table, index, {}), INDEX_BACKFILL_BATCH_SIZE) as IDBRequest<
                        IndexedRow[]
                    >
            );
            const unique = new Map(rows.map((row) => [row.key, row]));
            if (unique.size)
                yield* writePage(
                    Array.from(unique.values(), (row) => ({
                        ...row,
                        projections: row.projections!.filter((p) => p[1] !== index && p[1] !== companion),
                    }))
                );
            if (rows.length < INDEX_BACKFILL_BATCH_SIZE) return;
        }
    });
    const removeAuxiliary = (table: string, index: string) => {
        const key = [table, index];
        return run(() => tx.objectStore("rows").delete(keyRange.bound([key], [key, []])));
    };
    const replaceDefinition = (definition: StoredIndex) => {
        const stored: Definition = auxiliary.get(definition.table)?.has(definition.name)
            ? { ...definition, auxiliary: true }
            : definition;
        return run(() => tx.objectStore("definitions").put(stored)).pipe(Effect.asVoid);
    };
    const putIndex = Effect.fnUntraced(function* (definition: StoredIndex) {
        const { table, name: index } = definition;
        if (definition.unique) {
            let after: Range["after"];
            for (;;) {
                const page = yield* entries(table, index, { after, limit: INDEX_BACKFILL_BATCH_SIZE });
                for (const entry of page) {
                    if (after && entry.value === after.value)
                        return yield* Effect.fail(
                            new OntologyStorageError({
                                operation: "unique",
                                reason: new UniqueConstraint({
                                    table,
                                    index,
                                    message: `Duplicate value for index ${index}`,
                                }),
                            })
                        );
                    after = entry;
                }
                if (page.length < INDEX_BACKFILL_BATCH_SIZE) break;
            }
        }
        yield* replaceDefinition(definition);
    });
    return {
        nativeIndexes: true,
        nativeUnique: false,
        indexes: (table: string) =>
            run(
                () => tx.objectStore("definitions").index("table").getAll(table) as IDBRequest<Definition[]>
            ).pipe(
                Effect.tap((definitions) =>
                    Effect.sync(() => {
                        const compact = definitions.filter((d) => d.auxiliary);
                        auxiliary.set(
                            table,
                            new Map(compact.map((d) => [d.name, d.multiEntry ? "array" : "scalar"]))
                        );
                    })
                )
            ),
        put: (row) => writePage(records(row)),
        putMany,
        delete: (table, key) => deletePage(erase(table, key)),
        deleteMany: (table, keys) => deletePage(keys.flatMap((key) => erase(table, key))),
        clear: Effect.fnUntraced(function* (table: string) {
            yield* run(() => tx.objectStore("rows").delete(keyRange.bound([table], [table, []])));
            if (auxiliary.get(table)?.size)
                yield* run(() => tx.objectStore("rows").delete(keyRange.bound([[table]], [[table, []]])));
        }),
        putIndex,
        replaceDefinition,
        owners: (table, index, values) =>
            Effect.forEach(values, (value) => entries(table, index, { lower: value, upper: value }), {
                concurrency: 64,
            }).pipe(Effect.map((pages) => pages.flat())),
        backfill: (table, updates, index) => {
            auxiliary.get(table)!.set(index.name, index.multiEntry ? "array" : "scalar");
            return writePage(
                updates.map(({ key, indexValues }) => ({
                    table: [table, index.name],
                    key,
                    projections: projections(table, key, indexValues),
                }))
            );
        },
        // A failed, unpublished build only ever touched auxiliary records.
        deleteEntries: (table, index) => {
            if (!auxiliary.get(table)?.delete(index)) return Effect.void;
            return removeAuxiliary(table, index);
        },
        deleteIndex: Effect.fnUntraced(function* (table: string, name: string) {
            if (auxiliary.get(table)?.delete(name)) yield* removeAuxiliary(table, name);
            else yield* remove(table, name, caseInsensitiveIndex(name));
            yield* run(() => tx.objectStore("definitions").delete([table, name]));
        }),
        putEntry: () => Effect.fail(storageError("indexeddb", "projection", "Use native index backfill.")),
        countEntries: (table, index, range = {}) => run(() => source().count(bounds(table, index, range))),
        entries,
    } satisfies Partial<DriverTransaction>;
}
