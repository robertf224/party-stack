import { UniqueConstraint } from "@party-stack/ontology-storage";
import {
    caseInsensitiveIndex,
    INDEX_BACKFILL_BATCH_SIZE,
    storageError,
    type DriverTransaction,
    type Entry,
    type Range,
    type StoredRow,
    type StoredIndex,
    type IndexUpdate,
} from "@party-stack/ontology-storage/driver";
import { queryRows } from "@party-stack/ontology-storage/planner";
import { OntologyStorageError } from "@party-stack/ontology-storage/tables";
import { Effect } from "effect";

// Array-valued IDB keys keep the exact ordering of the portable entries store,
// including the ascending key suffix. Logical indexes do not require new DDL.
type Projection = [table: string, index: string, value: string, key: string];
interface IndexedRow extends StoredRow {
    readonly projections?: readonly Projection[];
}
const field = "projections";
const projections = (table: string, key: string, values: IndexUpdate["indexValues"]) => {
    const keys: Projection[] = [];
    for (const [name, value] of Object.entries(values)) {
        if (typeof value === "string") keys.push([table, name, value, key]);
        else for (const item of value) keys.push([table, name, item, key]);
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
    rows.createIndex(field, field, { multiEntry: true });
    if (previous === 0) return;
    const entries = tx.objectStore("entries");
    const next = (after?: Projection) => {
        const page = entries.getAllKeys(after && keyRange.lowerBound(after, true), INDEX_BACKFILL_BATCH_SIZE);
        page.onsuccess = () => {
            const keys = page.result as Projection[];
            const batch = new Map<string, Projection[]>();
            for (const projection of keys) {
                const [table, , , key] = projection;
                const id = JSON.stringify([table, key]);
                let group = batch.get(id);
                if (!group) batch.set(id, (group = []));
                group.push(projection);
            }
            let remaining = batch.size;
            if (!remaining) {
                entries.clear();
                return;
            }
            for (const group of batch.values()) {
                const [table, , , key] = group[0]!;
                const read = rows.get([table, key]) as IDBRequest<IndexedRow | undefined>;
                read.onsuccess = () => {
                    const row = read.result;
                    if (!row) {
                        tx.abort();
                        return;
                    }
                    const write = rows.put({ ...row, projections: [...(row.projections ?? []), ...group] });
                    write.onsuccess = () => {
                        if (--remaining === 0) next(keys.at(-1));
                    };
                };
            }
        };
    };
    next();
}

type Request = <A>(body: () => IDBRequest<A>) => Effect.Effect<A, OntologyStorageError>;
export function withMultiEntry(
    base: DriverTransaction,
    tx: IDBTransaction,
    run: Request,
    bounds: (table: string, index: string, range: Range) => IDBKeyRange
): DriverTransaction {
    const source = () => tx.objectStore("rows").index(field);
    const get = (table: string, key: string) =>
        run(() => tx.objectStore("rows").get([table, key]) as IDBRequest<IndexedRow | undefined>);
    const write = (row: IndexedRow) => run(() => tx.objectStore("rows").put(row)).pipe(Effect.asVoid);
    const put = ({ table, key, data, indexValues }: StoredRow) =>
        write({ table, key, data, projections: projections(table, key, indexValues ?? {}) });
    const entries: DriverTransaction["entries"] = Effect.fnUntraced(function* (
        table: string,
        index: string,
        range: Range = {}
    ) {
        if (range.limit === 0) return [];
        const equal = range.lower !== undefined && range.lower === range.upper;
        if (range.direction !== "desc" && range.hydrate) {
            // For a membership lookup the equality bound identifies the
            // matching key. Only scalar indexes can ask for an ordered window.
            const rows = yield* run(
                () => source().getAll(bounds(table, index, range), range.limit) as IDBRequest<IndexedRow[]>
            );
            return rows.map((row): Entry => ({
                table,
                index,
                key: row.key,
                row,
                value: equal ? range.lower! : row.projections!.find((p) => p[1] === index)![2],
            }));
        }
        if (range.direction !== "desc" && equal) {
            const keys = yield* run(() => source().getAllKeys(bounds(table, index, range), range.limit));
            return keys.map((primary): Entry => ({
                table,
                index,
                key: (primary as [string, string])[1],
                value: range.lower!,
            }));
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
    const update = Effect.fnUntraced(function* (
        table: string,
        key: string,
        transform: (existing: readonly Projection[]) => readonly Projection[]
    ) {
        const row = yield* get(table, key);
        if (!row)
            return yield* Effect.fail(storageError("indexeddb", "projection", "Missing row during backfill"));
        yield* write({ ...row, projections: transform(row.projections ?? []) });
    });
    const deleteEntries = Effect.fnUntraced(function* (table: string, index: string, key?: string) {
        const remove = (items: readonly Projection[]) => items.filter((p) => p[1] !== index);
        if (key !== undefined) {
            const row = yield* get(table, key);
            if (row) yield* write({ ...row, projections: remove(row.projections ?? []) });
            return;
        }
        for (;;) {
            const keys = yield* run(() =>
                source().getAllKeys(bounds(table, index, {}), INDEX_BACKFILL_BATCH_SIZE)
            );
            const distinct = new Set(keys.map((primary) => (primary as [string, string])[1]));
            yield* Effect.forEach(distinct, (id) => update(table, id, remove), {
                concurrency: 32,
                discard: true,
            });
            if (keys.length < INDEX_BACKFILL_BATCH_SIZE) break;
        }
    });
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
        yield* base.putIndex(definition);
    });
    const raw: DriverTransaction = {
        ...base,
        nativeIndexes: true,
        nativeUnique: false,
        query: (table, indexes, query) => queryRows(raw, table, indexes, query),
        put,
        putIndex,
        putMany: (rows) => Effect.forEach(rows, put, { concurrency: 64, discard: true }),
        owners: (table, index, values) =>
            Effect.forEach(values, (value) => entries(table, index, { lower: value, upper: value }), {
                concurrency: 64,
            }).pipe(Effect.map((pages) => pages.flat())),
        backfill: (table, updates) =>
            Effect.forEach(
                updates,
                ({ key, indexValues }) =>
                    update(table, key, (current) => [...current, ...projections(table, key, indexValues)]),
                { concurrency: 32, discard: true }
            ),
        deleteEntries,
        deleteIndex: Effect.fnUntraced(function* (table: string, name: string) {
            yield* deleteEntries(table, name);
            yield* deleteEntries(table, caseInsensitiveIndex(name));
            yield* base.deleteIndex(table, name);
        }),
        countEntries: (table, index, range = {}) => run(() => source().count(bounds(table, index, range))),
        entries,
    };
    return raw;
}
