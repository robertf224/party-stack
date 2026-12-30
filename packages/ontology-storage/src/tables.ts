import { Clock, Cause, Context, Effect, Exit, Schema, Semaphore, Stream } from "effect";
import {
    codecError,
    indexError,
    queryError,
    transactionError,
    UniqueConstraint,
    SchemaMismatch,
} from "./errors.js";
import { indexActivity, defaultIndexIdleMs, type IndexInfo, type IndexMaintenance } from "./indexUsage.js";
import {
    field,
    OntologyStorageError,
    type AggregateQuery,
    type AggregateResult,
    type Index,
    type Key,
    type Query,
    type Row,
    type Table,
    type ReadTable,
    type Field,
} from "./model.js";
import {
    caseInsensitiveIndex,
    applyQuery,
    cursorOf,
    decodeKey,
    fieldIndex,
    sizeKey,
    keyCode,
    compileFilter,
    readField,
    sameField,
    scalarKey,
    validateQuery,
} from "./query/evaluate.js";
import { executeQuery } from "./query/execute.js";
import { candidateKeys } from "./query/filter.js";
import { primaryKeyOrder } from "./query/primaryKeyOrder.js";
import { FieldSchema, IndexSchema } from "./query/schema.js";
import { StoredIndexSchema } from "./storage/schema.js";
import { utf8Bytes } from "./storage/values.js";
import { CurrentTransactions, provideTransaction, TransactionIdentity } from "./transactionContext.js";
import type {
    Driver,
    DriverQueryResult,
    ScalarProjection,
    DriverTransaction,
    IndexUpdate,
    JoinTarget,
    Entry,
    StoredIndex,
    StoredRow,
} from "./driver/index.js";
import type { QueryDocument, OntologyIR } from "@party-stack/ontology-spec";

export interface TableQueryOptions {
    readonly sources: Readonly<Record<string, ReadTable<Record<string, unknown>>>>;
    readonly inputs?: Record<string, unknown>;
    readonly context?: Record<string, unknown>;
}
export interface TableQuery {
    (
        document: QueryDocument,
        options: TableQueryOptions
    ): Effect.Effect<Record<string, unknown>, OntologyStorageError>;
    <A>(table: ReadTable<A>, scan?: Query): Effect.Effect<Row<A>[], OntologyStorageError>;
}
const untypedIR: OntologyIR = {
    types: [],
    objectTypes: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
};
export interface TableKeysOptions {
    /** Exclusive cursor in the table's portable primary-key order. */
    readonly after?: Key;
    readonly limit?: number;
}
export interface ReadTransaction {
    readonly get: <A>(table: Table<A>, key: Key) => Effect.Effect<A | undefined, OntologyStorageError>;
    /** Read keys in input order, omitting missing rows. One consistent
     * transaction read; independent native requests may run in bounded batches.
     */
    readonly getMany: <A>(
        table: Table<A>,
        keys: readonly Key[]
    ) => Effect.Effect<Row<A>[], OntologyStorageError>;
    /** Enumerate primary keys in portable order. Native drivers avoid reading
     * row values; custom drivers may use the ordinary query fallback. The same
     * table version and transaction checks apply as for other reads. */
    readonly keys: <A>(
        table: ReadTable<A>,
        options?: TableKeysOptions
    ) => Effect.Effect<Key[], OntologyStorageError>;
    /** Upper bound for a forward copy in this snapshot. Includes tables
     * without a key field, such as replica overrides and tombstones. */
    readonly lastKey: <A>(table: ReadTable<A>) => Effect.Effect<Key | undefined, OntologyStorageError>;
    readonly query: TableQuery;
    readonly projectRows?: (
        table: ReadTable<unknown>,
        scan: Query,
        fields: readonly ScalarProjection[]
    ) => Effect.Effect<readonly Row<Record<string, unknown>>[] | undefined, OntologyStorageError>;
    readonly semijoin?: <A>(
        table: ReadTable<A>,
        scan: Query,
        targets: readonly JoinTarget[]
    ) => Effect.Effect<Row<A>[] | undefined, OntologyStorageError>;
    /** Optional exact aggregation over the encoded properties of a module table. */
    readonly aggregate?: (
        table: ReadTable<unknown>,
        query: AggregateQuery
    ) => Effect.Effect<AggregateResult | undefined, OntologyStorageError>;
    /** Optional exact grouped scan for query execution; undefined requests fallback. */
    readonly queryGrouped?: <A>(
        table: ReadTable<A>,
        partition: Field,
        query: Query
    ) => Effect.Effect<Row<A>[] | undefined, OntologyStorageError>;
    /** Compare opaque tokens for the same table in the same store. Equal defined
     * tokens mean the contents are unchanged. A write transaction opts the table
     * into tracking on first use. Undefined requires an ordinary read. Intended
     * for rarely changed data such as schema definitions, since every subsequent
     * write must also update the token. */
    readonly changeToken?: (
        table: ReadTable<unknown>
    ) => Effect.Effect<string | undefined, OntologyStorageError>;
    /** The table's current index definitions, as passed to `ensureIndex`, in no particular order. */
    readonly indexes: <A>(table: ReadTable<A>) => Effect.Effect<IndexInfo[], OntologyStorageError>;
    /** UTF-8 bytes of each table's rows as stored, keyed by table name (0 for an empty table).
     * Rows are sized where they are stored, never decoded, so this costs far less than reading
     * them; native drivers sum in the store. For usage inspection and cache budgets. */
    readonly storedBytes: (
        tables: readonly ReadTable<unknown>[]
    ) => Effect.Effect<Record<string, number>, OntologyStorageError>;
}
export interface Transaction extends ReadTransaction {
    /** Request write intent before reading to avoid shared-lock upgrade deadlocks. */
    readonly get: <A>(
        table: Table<A>,
        key: Key,
        options?: { readonly forUpdate?: boolean }
    ) => Effect.Effect<A | undefined, OntologyStorageError>;
    /** Insert without replacement; false means a key or unique-index conflict. */
    readonly insert: <A>(
        table: Table<A>,
        key: Key,
        value: NoInfer<A>
    ) => Effect.Effect<boolean, OntologyStorageError>;
    /** Allocate a monotonically increasing publication revision, holding coordination
     * through commit. Call after business writes; callbacks may be retried by SQL.
     * Revisions may have gaps and must not be used as a count of commits. */
    readonly allocateRevision: (
        stream: string,
        minimum?: number
    ) => Effect.Effect<number, OntologyStorageError>;
    readonly put: <A>(
        table: Table<A>,
        key: Key,
        value: NoInfer<A>
    ) => Effect.Effect<void, OntologyStorageError>;
    /** Validate the batch before writing. Independent rows may write concurrently;
     * duplicate keys and dependent unique claims retain sequential write order.
     * All changes belong to the caller's transaction.
     */
    readonly putMany: <A>(
        table: Table<A>,
        rows: readonly Row<NoInfer<A>>[]
    ) => Effect.Effect<void, OntologyStorageError>;
    readonly delete: <A>(table: Table<A>, key: Key) => Effect.Effect<void, OntologyStorageError>;
    /** Available inside transactions with a batch-capable driver. Validates every key
     * before deleting any rows. Otherwise callers can use individual deletes. */
    readonly deleteMany?: <A>(
        table: Table<A>,
        keys: readonly Key[]
    ) => Effect.Effect<void, OntologyStorageError>;
    readonly clear: <A>(table: Table<A>) => Effect.Effect<void, OntologyStorageError>;
    readonly ensureIndex: <A>(
        table: Table<A>,
        index: Index,
        options?: { readonly automatic?: boolean }
    ) => Effect.Effect<void, OntologyStorageError>;
    /** Checkpoint observations and drop at most the requested number of idle
     * automatic indexes. Returns their names. */
    readonly maintainIndexes: (
        table: ReadTable<unknown>,
        options?: IndexMaintenance
    ) => Effect.Effect<string[], OntologyStorageError>;
    /** Module installation only, while holding the layout fence. */
    readonly prepareColumns?: DriverTransaction["prepareColumns"];
    readonly dropColumns?: DriverTransaction["dropColumns"];
    /** Optional batch registration for concurrent writers. Only inserts missing
     * schema records. An actual read or write still validates the table version. */
    readonly prepareTables?: (
        tables: readonly ReadTable<unknown>[]
    ) => Effect.Effect<void, OntologyStorageError>;
    /** Remove an index with its entries in this transaction; a missing name is a no-op.
     * The same name may then be ensured with a different definition. */
    readonly dropIndex: <A>(table: Table<A>, name: string) => Effect.Effect<void, OntologyStorageError>;
}
export interface TablesService extends Transaction {
    readonly [TransactionIdentity]?: symbol;
    /** Drivers with a blocking default can run a page read asynchronously on the
     * same connection. Await the native operation before closing its transaction. */
    readonly withAsyncPageRead?: <A, E, R>(query: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    /** Effect-style transaction combinators. Service operations reuse the contextual transaction. */
    readonly withTransaction: <A, E, R>(
        effect: Effect.Effect<A, E, R>
    ) => Effect.Effect<A, E | OntologyStorageError, R>;
    readonly withReadTransaction: <A, E, R>(
        effect: Effect.Effect<A, E, R>
    ) => Effect.Effect<A, E | OntologyStorageError, R>;
    readonly transaction: <A, E, R>(
        body: (tx: Transaction) => Effect.Effect<A, E, R>
    ) => Effect.Effect<A, E | OntologyStorageError, R>;
    readonly read: <A, E, R>(
        body: (tx: ReadTransaction) => Effect.Effect<A, E, R>
    ) => Effect.Effect<A, E | OntologyStorageError, R>;
}
export class Tables extends Context.Service<Tables, TablesService>()(
    "@party-stack/ontology-storage/Tables"
) {}
const attempt = <A>(operation: string, body: () => A): Effect.Effect<A, OntologyStorageError> =>
    Effect.try({ try: body, catch: (cause) => queryError(operation, cause) });
const codec = <A>(direction: "encode" | "decode", body: () => A): Effect.Effect<A, OntologyStorageError> =>
    Effect.try({ try: body, catch: (cause) => codecError(direction, cause) });
// Only explicitly classified storage failures cross the typed error boundary.
// Unexpected throws from caller-owned row access retain defect semantics.
class PreparationFailure {
    constructor(readonly error: OntologyStorageError) {}
}
const preparation = <A>(body: () => A): Effect.Effect<A, OntologyStorageError> =>
    Effect.suspend(() => {
        try {
            return Effect.succeed(body());
        } catch (cause) {
            return cause instanceof PreparationFailure ? Effect.fail(cause.error) : Effect.die(cause);
        }
    });
// Pure preparation retains the same tagged failure at each storage boundary.
// Bulk callers run this work in bounded synchronous units; single writes reuse it.
const prepareValue = <A>(table: Table<A>, key: Key, value: A) => {
    let code: string;
    let data: string;
    let canonical: A;
    try {
        code = keyCode(key);
    } catch (cause) {
        throw new PreparationFailure(queryError("key", cause));
    }
    try {
        data = table.encode(value);
    } catch (cause) {
        throw new PreparationFailure(codecError("encode", cause));
    }
    try {
        canonical = table.decode(data);
    } catch (cause) {
        throw new PreparationFailure(codecError("decode", cause));
    }
    if (
        table.keyField !== undefined &&
        (canonical as Record<string, unknown> | null)?.[table.keyField] !== key
    )
        throw new PreparationFailure(
            queryError("key", new Error("The decoded key field must equal the storage key."))
        );
    return { code, data, canonical };
};
const indexCodes = (index: StoredIndex, value: unknown) => {
    const fieldValue = readField(value, index.field);
    if (index.size) return [scalarKey(sizeKey(fieldValue))];
    return index.multiEntry
        ? [...new Set((Array.isArray(fieldValue) ? fieldValue : []).map(scalarKey))]
        : [scalarKey(fieldValue)];
};
const prepareIndexPlan = <A>(value: ReturnType<typeof prepareValue<A>>, indexes: readonly StoredIndex[]) => {
    try {
        return {
            code: value.code,
            data: value.data,
            canonical: value.canonical,
            indexes,
            codes: indexes.map((index) => indexCodes(index, value.canonical)),
        };
    } catch (cause) {
        throw new PreparationFailure(indexError("Index values must be queryable scalars", cause));
    }
};
const previousValue = <A>(table: Table<A>, previous: StoredRow | undefined): A | undefined => {
    if (!previous) return undefined;
    try {
        return table.decode(previous.data);
    } catch (cause) {
        throw new PreparationFailure(codecError("decode", cause));
    }
};
const indexDifference = (
    index: StoredIndex,
    codes: readonly string[],
    previous: unknown,
    hasPrevious: boolean
) => {
    let previousCodes: string[] | undefined;
    if (hasPrevious) {
        try {
            previousCodes = indexCodes(index, previous);
        } catch (cause) {
            throw new PreparationFailure(indexError("Index values must be queryable scalars", cause));
        }
    }
    const prior = previousCodes;
    const unchanged = prior && codes.length === prior.length && codes.every((value) => prior.includes(value));
    return { codes, previousCodes, unchanged };
};
const indexEntry = (index: StoredIndex, key: string, value: string): Entry => ({
    table: index.table,
    index: index.name,
    key,
    value,
    ...(index.multiEntry ? { multiEntry: true } : {}),
});
interface EntryChanges {
    readonly entries: Entry[];
    readonly removedEntries: Entry[];
    readonly changedIndexes: StoredIndex[];
}
const bulkSpan = <A, E, R>(
    enabled: boolean,
    name: string,
    effect: Effect.Effect<A, E, R>,
    attributes: Record<string, string | number | boolean> = {}
) => (enabled ? effect.pipe(Effect.withSpan(name, { attributes })) : effect);
const bulkAttributes = (enabled: boolean, attributes: Record<string, string | number | boolean>) =>
    enabled ? Effect.annotateCurrentSpan(attributes) : Effect.void;
function transaction(
    raw: DriverTransaction,
    writable: boolean,
    isOpen: () => boolean,
    identity: symbol,
    activity: ReturnType<typeof indexActivity>,
    instance?: string
): Transaction {
    const gate = Semaphore.makeUnsafe(1);
    const guarded = <A>(effect: Effect.Effect<A, OntologyStorageError>) =>
        gate.withPermits(1)(
            Effect.suspend(() =>
                isOpen() ? effect : Effect.fail(transactionError("Closed", "Transaction is closed."))
            )
        );
    const decodeIndexes = Schema.decodeUnknownSync(Schema.Array(StoredIndexSchema));
    const decodeField = Schema.decodeUnknownSync(FieldSchema);
    const knownDefinitions = new Map<string, readonly StoredIndex[]>();
    const schemaIndex = "__party_tables_schema__";
    const get = Effect.fnUntraced(function* <A>(
        table: Table<A>,
        key: Key,
        options?: { readonly forUpdate?: boolean }
    ) {
        if (options?.forUpdate) yield* assertWrite();
        yield* definitions(table);
        const encoded = yield* attempt("key", () => keyCode(key));
        const row = yield* raw.get(table.name, encoded, options?.forUpdate);
        return row ? yield* codec("decode", () => table.decode(row.data)) : undefined;
    });
    const definitions = Effect.fnUntraced(function* <A>(
        table: ReadTable<A>,
        access: "read" | "write" | "track" | "inspect" = "read"
    ) {
        const cached = knownDefinitions.get(table.name);
        const stored = cached ?? (yield* raw.indexes(table.name));
        const indexes =
            cached ??
            (yield* Effect.try({
                try: () => decodeIndexes(stored),
                catch: (cause) => indexError("Invalid persisted index metadata", cause),
            }));
        knownDefinitions.set(table.name, indexes);
        if (indexes.some((index) => index.version !== table.version))
            return yield* Effect.fail(
                new OntologyStorageError({
                    operation: "schema",
                    reason: new SchemaMismatch({
                        table: table.name,
                        expected: table.version,
                        actual: indexes.find((i) => i.version !== table.version)!.version,
                        message:
                            "Table version differs from storage. Use a new table namespace or migrate explicitly.",
                    }),
                })
            );
        const prior = indexes.find((index) => index.name === schemaIndex);
        if (writable && !prior && access !== "inspect") {
            const stamp: StoredIndex = {
                ...(access === "track" && raw.replaceDefinition ? { changeToken: crypto.randomUUID() } : {}),
                table: table.name,
                name: schemaIndex,
                field: field(),
                version: table.version,
            };
            yield* raw.putIndex(stamp);
            knownDefinitions.set(table.name, [...indexes, stamp]);
        } else if (
            writable &&
            prior &&
            raw.replaceDefinition &&
            ((access === "track" && !prior.changeToken) || (access === "write" && prior.changeToken))
        ) {
            // A write can use any alias for the table, including a pre-migration
            // handle. Invalidate within the write transaction. An unsuccessful
            // insert may conservatively invalidate too. Rollback undoes both.
            const stamp = { ...prior, changeToken: crypto.randomUUID() };
            yield* raw.replaceDefinition(stamp);
            knownDefinitions.set(
                table.name,
                indexes.map((index) => (index === prior ? stamp : index))
            );
        }
        return indexes.filter((index) => index.name !== schemaIndex);
    });
    const readMany = (table: string, codes: readonly string[]) =>
        raw.getMany
            ? raw.getMany(table, codes)
            : Effect.forEach(codes, (code) => raw.get(table, code), { concurrency: 128 });
    const getMany = Effect.fnUntraced(function* <A>(table: ReadTable<A>, keys: readonly Key[]) {
        if (!keys.length) return [];
        const codes = yield* attempt("key", () => keys.map(keyCode));
        yield* definitions(table);
        const rows = yield* readMany(table.name, codes);
        return yield* codec("decode", () =>
            rows.flatMap((row, i) => (row ? [{ key: keys[i]!, value: table.decode(row.data) }] : []))
        );
    });
    const lastKey: ReadTransaction["lastKey"] = Effect.fnUntraced(function* <A>(table: ReadTable<A>) {
        if (!raw.lastKey) return (yield* keys(table)).at(-1);
        yield* definitions(table);
        const key = yield* raw.lastKey(table.name);
        if (key !== undefined) return yield* attempt("key", () => decodeKey(key));
    });
    const scan = Effect.fnUntraced(function* <A>(table: ReadTable<A>, query: Query = {}) {
        yield* attempt("query", () => validateQuery(query));
        if (query.limit === 0) return [];
        if (table.keyField !== undefined) {
            query = primaryKeyOrder(query, table.keyField);
            const order = query.orderBy?.[0];
            if (
                raw.lastKey &&
                query.limit === 1 &&
                !query.where &&
                !query.after &&
                !query.offset &&
                query.orderBy?.length === 1 &&
                order?.direction === "desc" &&
                order.field.path.length === 1 &&
                order.field.path[0] === table.keyField
            ) {
                const key = yield* lastKey(table);
                return key === undefined ? [] : yield* getMany(table, [key]);
            }
            const keys = candidateKeys(query.where, table.keyField);
            if (keys) {
                // Use the native row key even before any secondary index exists.
                // Preserve version checks for empty / impossible predicates too.
                if (!keys.length) yield* definitions(table);
                const rows = yield* getMany(table, keys);
                return yield* attempt("query", () => applyQuery(rows, query));
            }
        }
        const indexes = yield* definitions(table);
        const decode = (result: DriverQueryResult<A>) =>
            result.decodedRows
                ? Effect.succeed([...result.decodedRows])
                : codec("decode", () =>
                      result.rows.map((row) => ({ key: decodeKey(row.key), value: table.decode(row.data) }))
                  );
        const observation = activity.observations(indexes);
        const read = (scan: Query) => {
            const result = raw.query(table, indexes, scan, observation?.use);
            return observation
                ? result.pipe(Effect.tap((page) => observation.record(page.rows.length)))
                : result;
        };
        let result = yield* read(query);
        if (result.complete) return yield* decode(result);
        if (!result.orderedBatch || query.limit === undefined) {
            const decoded = yield* decode(result);
            return yield* attempt("query", () => applyQuery(decoded, query));
        }
        // The driver orders the candidates natively but cannot apply the whole filter. Filter its
        // ordered batches until the window is full, instead of reading every candidate.
        const wanted = (query.offset ?? 0) + query.limit;
        const test = compileFilter(query.where);
        const matched: Row<A>[] = [];
        for (;;) {
            const candidates = yield* decode(result);
            for (const row of candidates) if (test(row.value)) matched.push(row);
            if (
                matched.length >= wanted ||
                !candidates.length ||
                !result.orderedBatch ||
                result.orderedBatch.exhausted
            )
                break;
            result = yield* read({
                ...query,
                after: cursorOf(candidates.at(-1)!, query),
            });
        }
        return yield* attempt("query", () => applyQuery(matched, query));
    });
    const keys = Effect.fnUntraced(function* <A>(table: ReadTable<A>, options: TableKeysOptions = {}) {
        const query: Query = {
            after: options.after === undefined ? undefined : { key: options.after, values: [] },
            limit: options.limit,
        };
        yield* attempt("query", () => validateQuery(query));
        if (options.limit === 0) return [];
        if (!raw.keys) return (yield* scan(table, query)).map((row) => row.key);
        yield* definitions(table);
        const encoded = yield* raw.keys(table.name, {
            after: options.after === undefined ? undefined : keyCode(options.after),
            limit: options.limit,
        });
        return yield* attempt("key", () => encoded.map(decodeKey));
    });
    const projectRows = Effect.fnUntraced(function* (
        table: ReadTable<unknown>,
        query: Query,
        fields: readonly ScalarProjection[]
    ) {
        yield* attempt("query", () => validateQuery(query));
        const indexes = yield* definitions(table);
        const observation = activity.observations(indexes);
        const scan = table.keyField === undefined ? query : primaryKeyOrder(query, table.keyField);
        const rows = yield* raw.projectRows!(table, indexes, scan, fields, observation?.use);
        if (observation && rows) yield* observation.record(rows.length);
        return rows;
    });
    const semijoin = Effect.fnUntraced(function* <A>(
        table: ReadTable<A>,
        query: Query,
        targets: readonly JoinTarget[]
    ) {
        yield* attempt("query", () => {
            validateQuery(query);
            for (const target of targets) validateQuery({ where: target.where });
        });
        const indexes = yield* definitions(table);
        const root = activity.observations(indexes);
        const sources = yield* Effect.forEach(targets, (target) =>
            Effect.map(definitions(target.table), (indexes) => {
                const observation = activity.observations(indexes);
                return { ...target, indexes, useIndex: observation?.use, observation };
            })
        );
        const rows = yield* raw.semijoin!(table, indexes, query, sources, root?.use);
        if (rows === undefined) return;
        if (root) yield* root.record(rows.length);
        // Inner probes contribute to the result, but their candidate counts
        // are unavailable without running a separate query.
        for (const source of sources) if (source.observation) yield* source.observation.record(0);
        return yield* codec("decode", () =>
            rows.map((row) => ({ key: decodeKey(row.key), value: table.decode(row.data) }))
        );
    });
    const aggregate = Effect.fnUntraced(function* (table: ReadTable<unknown>, query: AggregateQuery) {
        yield* attempt("query", () => validateQuery({ where: query.where }));
        const indexes = yield* definitions(table);
        const observation = activity.observations(indexes);
        const result = yield* raw.aggregate!(table, indexes, query, observation?.use);
        if (observation && result) yield* observation.record(result.rows.length);
        return result;
    });
    const scanGrouped = Effect.fnUntraced(function* <A>(table: ReadTable<A>, partition: Field, query: Query) {
        yield* attempt("query", () => {
            validateQuery(query);
            decodeField(partition);
        });
        const indexes = yield* definitions(table);
        if (query.limit === 0) return [];
        if (table.keyField !== undefined) query = primaryKeyOrder(query, table.keyField);
        const observation = activity.observations(indexes);
        const result = yield* raw.queryGrouped!(table, indexes, partition, query, observation?.use);
        if (observation && result) yield* observation.record(result.length);
        return result === undefined
            ? undefined
            : yield* codec("decode", () =>
                  result.map((row) => ({ key: decodeKey(row.key), value: table.decode(row.data) }))
              );
    });
    function query(
        document: QueryDocument,
        options: TableQueryOptions
    ): Effect.Effect<Record<string, unknown>, OntologyStorageError>;
    function query<A>(table: ReadTable<A>, scan?: Query): Effect.Effect<Row<A>[], OntologyStorageError>;
    function query<A>(request: QueryDocument | ReadTable<A>, options: TableQueryOptions | Query = {}) {
        if (!("select" in request)) return scan(request, options as Query);
        const bindings = options as TableQueryOptions;
        return Effect.gen(function* () {
            if (!bindings.sources)
                return yield* queryError("query", "Table queries require source bindings.");
            const result = yield* executeQuery(request, {
                inputs: bindings.inputs,
                context: bindings.context,
                error: (failure) => queryError("query", new Error(failure.message, { cause: failure })),
                reader: {
                    ir: untypedIR,
                    untypedSources: new Set(Object.keys(bindings.sources)),
                    loadSubset: (name, query) => {
                        const table = Object.hasOwn(bindings.sources, name)
                            ? bindings.sources[name]
                            : undefined;
                        return table
                            ? scan(table, query)
                            : Effect.fail(queryError("query", `Unknown table source: ${name}`));
                    },
                    ...(raw.queryGrouped
                        ? {
                              loadGroupedSubset: (name: string, partition: Field, query: Query) => {
                                  const table = Object.hasOwn(bindings.sources, name)
                                      ? bindings.sources[name]
                                      : undefined;
                                  return table
                                      ? scanGrouped(table, partition, query)
                                      : Effect.fail(queryError("query", `Unknown table source: ${name}`));
                              },
                          }
                        : {}),
                },
            });
            return result.value;
        });
    }
    const assertWrite = () =>
        writable ? Effect.void : Effect.fail(transactionError("ReadOnly", "Read-only transaction"));
    const deleteRow = Effect.fnUntraced(function* <A>(table: Table<A>, key: Key) {
        yield* assertWrite();
        const code = yield* attempt("key", () => keyCode(key));
        const indexes = yield* definitions(table, "write");
        if (!raw.nativeIndexes)
            for (const index of indexes) {
                yield* raw.deleteEntries(table.name, index.name, code);
                yield* raw.deleteEntries(table.name, caseInsensitiveIndex(index.name), code);
            }
        yield* raw.delete(table.name, code);
    });
    const deleteMany = Effect.fnUntraced(function* <A>(table: Table<A>, keys: readonly Key[]) {
        yield* assertWrite();
        if (!keys.length) return;
        const codes = yield* attempt("key", () => keys.map(keyCode));
        yield* definitions(table, "write");
        yield* raw.deleteMany!(table.name, codes);
    });
    const entryCodes = (index: StoredIndex, value: unknown) =>
        Effect.try({
            try: () => indexCodes(index, value),
            catch: (cause) => indexError("Index values must be queryable scalars", cause),
        });
    const makeEntries = Effect.fnUntraced(function* (
        index: StoredIndex,
        key: string,
        value: unknown,
        providedCodes?: readonly string[]
    ) {
        const codes = providedCodes ?? (yield* entryCodes(index, value));
        const entries: Entry[] = [];
        for (const code of codes) {
            if (index.unique) {
                const conflicts = yield* raw.entries(index.table, index.name, {
                    lower: code,
                    upper: code,
                    limit: 2,
                });
                if (conflicts.some((entry) => entry.key !== key))
                    return yield* Effect.fail(
                        new OntologyStorageError({
                            operation: "unique",
                            reason: new UniqueConstraint({
                                table: index.table,
                                index: index.name,
                                message: `Duplicate value for index ${index.name}`,
                            }),
                        })
                    );
            }
            entries.push(indexEntry(index, key, code));
        }
        return entries;
    });
    const foldedEntry = (entry: Entry, value: unknown, index: Index): Entry => {
        const scalar = readField(value, index.field);
        return {
            ...entry,
            index: caseInsensitiveIndex(entry.index),
            value: scalarKey(typeof scalar === "string" ? scalar.toLowerCase() : undefined),
        };
    };
    const prepareWrite = Effect.fnUntraced(function* <A>(table: Table<A>, key: Key, value: A) {
        yield* assertWrite();
        // Preserve key/codec validation before the first definition check.
        const prepared = yield* preparation(() => prepareValue(table, key, value));
        const indexes = yield* definitions(table, "write");
        return yield* preparation(() => prepareIndexPlan(prepared, indexes));
    });
    const prepareBatch = Effect.fnUntraced(function* <A>(table: Table<A>, rows: readonly Row<A>[]) {
        if (!rows.length) return [];
        const first = yield* prepareWrite(table, rows[0]!.key, rows[0]!.value);
        const plans = [first];
        for (let offset = 1; offset < rows.length; offset += 128) {
            const end = Math.min(offset + 128, rows.length);
            yield* preparation(() => {
                for (let index = offset; index < end; index++) {
                    const row = rows[index]!;
                    plans.push(prepareIndexPlan(prepareValue(table, row.key, row.value), first.indexes));
                }
            });
            if (end < rows.length) yield* Effect.yieldNow;
        }
        return plans;
    });
    type PreparedWrite<A> = Effect.Success<ReturnType<typeof prepareWrite<A>>>;
    // Shared pure append keeps portable-index changes identical in both paths.
    // The normal path performs unique probes before reaching this stage.
    const appendEntryChanges = <A>(
        result: EntryChanges,
        table: Table<A>,
        index: StoredIndex,
        plan: PreparedWrite<A>,
        previous: StoredRow | undefined,
        before: A | undefined,
        difference: ReturnType<typeof indexDifference>,
        indexed: readonly Entry[]
    ) => {
        if (difference.unchanged && !raw.nativeIndexes) return;
        result.changedIndexes.push(index);
        if (raw.writeRow && previous && !raw.nativeIndexes)
            for (const value of difference.previousCodes!) {
                const entry = { table: table.name, index: index.name, key: plan.code, value };
                result.removedEntries.push(entry);
                if (fieldIndex(index)) result.removedEntries.push(foldedEntry(entry, before, index));
            }
        result.entries.push(...indexed);
        // Only positive string-prefix ILIKE plans read this hidden index.
        // Non-strings never match; indexing an undefined placeholder for each
        // boolean/date/number doubles writes without supplying query candidates.
        // Keep legacy placeholder removal above when replacing an older row.
        // Native SQL projections still need the placeholder: SQL NULL would
        // change negated text predicates through three-valued logic.
        if (
            fieldIndex(index) &&
            (raw.nativeIndexes || typeof readField(plan.canonical, index.field) === "string")
        )
            result.entries.push(foldedEntry(indexed[0]!, plan.canonical, index));
    };
    const prepareEntries = Effect.fnUntraced(function* <A>(
        table: Table<A>,
        plan: PreparedWrite<A>,
        previous: StoredRow | undefined,
        nativeInsert = false,
        nativeNew = false
    ) {
        const { code, canonical, indexes } = plan;
        const before = previous ? yield* preparation(() => previousValue(table, previous)) : undefined;
        const result: EntryChanges = { entries: [], removedEntries: [], changedIndexes: [] };
        for (const [i, index] of indexes.entries()) {
            const difference = previous
                ? yield* preparation(() => indexDifference(index, plan.codes[i]!, before, true))
                : indexDifference(index, plan.codes[i]!, undefined, false);
            // Keep IO before folded-entry construction: a unique conflict must
            // precede a later index/codec failure just as in ordinary put.
            const indexed = yield* makeEntries(
                difference.unchanged || nativeInsert || nativeNew ? { ...index, unique: false } : index,
                code,
                canonical,
                difference.codes
            );
            appendEntryChanges(result, table, index, plan, previous, before, difference, indexed);
        }
        return result;
    });
    // Bulk ownership probes happen separately. This stage performs no IO, while
    // sharing old-value decoding, index differences and append rules above.
    const prepareValidatedEntries = <A>(
        table: Table<A>,
        plan: PreparedWrite<A>,
        previous: StoredRow | undefined
    ): EntryChanges => {
        const before = previousValue(table, previous);
        const result: EntryChanges = { entries: [], removedEntries: [], changedIndexes: [] };
        for (const [i, index] of plan.indexes.entries()) {
            const difference = indexDifference(index, plan.codes[i]!, before, previous !== undefined);
            if (difference.unchanged && !raw.nativeIndexes) continue;
            const indexed = difference.codes.map((code) => indexEntry(index, plan.code, code));
            appendEntryChanges(result, table, index, plan, previous, before, difference, indexed);
        }
        return result;
    };
    type EntryPlan = Effect.Success<ReturnType<typeof prepareEntries>>;
    const writePortable = Effect.fnUntraced(function* <A>(
        table: Table<A>,
        plan: PreparedWrite<A>,
        previous: boolean,
        prepared: EntryPlan
    ) {
        const { code, data } = plan;
        const { entries, removedEntries, changedIndexes } = prepared;
        if (raw.writeRow) {
            yield* raw.writeRow({ table: table.name, key: code, data }, removedEntries, entries);
            return true;
        }
        if (previous)
            for (const index of changedIndexes) {
                yield* raw.deleteEntries(table.name, index.name, code);
                if (fieldIndex(index))
                    yield* raw.deleteEntries(table.name, caseInsensitiveIndex(index.name), code);
            }
        for (const entry of entries) yield* raw.putEntry(entry);
        yield* raw.put({ table: table.name, key: code, data });
        return true;
    });
    const nativeValues = (
        indexes: readonly StoredIndex[],
        entries: readonly Entry[]
    ): IndexUpdate["indexValues"] =>
        Object.fromEntries([
            ...entries.filter((entry) => !entry.multiEntry).map((entry) => [entry.index, entry.value]),
            ...indexes
                .filter((index) => index.multiEntry)
                .map((index) => [
                    index.name,
                    entries.filter((entry) => entry.index === index.name).map((entry) => entry.value),
                ]),
        ]);
    const nativeRow = <A>(table: Table<A>, plan: PreparedWrite<A>, entries: readonly Entry[]): StoredRow => ({
        table: table.name,
        key: plan.code,
        data: plan.data,
        indexValues: nativeValues(plan.indexes, entries),
    });
    const writeRow = Effect.fnUntraced(function* <A>(
        table: Table<A>,
        key: Key,
        value: A,
        insertOnly: boolean,
        prepared?: PreparedWrite<A>,
        /** The stored row, when the caller already read it in this transaction. */
        known?: { readonly previous: StoredRow | undefined }
    ) {
        const plan = prepared ?? (yield* prepareWrite(table, key, value));
        const { code, data, canonical, indexes } = plan;
        if (insertOnly && !raw.insert && (yield* raw.get(table.name, code))) return false;
        // Validate every entry before mutating, even when the caller catches
        // a uniqueness/codec error and continues the surrounding transaction.
        // Native unique indexes reject a conflicting insert themselves; without them, probe first.
        const nativeUnique = raw.nativeIndexes && raw.nativeUnique !== false;
        const nativeInsert = insertOnly && raw.insert && nativeUnique;
        const previous =
            !insertOnly &&
            ((!raw.nativeIndexes && indexes.length > 0) || indexes.some((index) => index.unique))
                ? known
                    ? known.previous
                    : yield* raw.get(table.name, code)
                : undefined;
        const nativeNew =
            !insertOnly && !previous && raw.insert && nativeUnique && indexes.some((index) => index.unique);
        const preparedEntries = yield* prepareEntries(table, plan, previous, !!nativeInsert, !!nativeNew);
        const { entries } = preparedEntries;
        if (raw.nativeIndexes) {
            const row = nativeRow(table, plan, entries);
            if (insertOnly && raw.insert) return yield* raw.insert(row);
            if (nativeNew && raw.insert) {
                if (yield* raw.insert(row)) return true;
                // A real conflict needs the portable diagnostic. The failed
                // native insert changed nothing and did not abort the transaction.
                for (const index of indexes) if (index.unique) yield* makeEntries(index, code, canonical);
            }
            yield* raw.put(row);
            return true;
        }
        return yield* writePortable(table, plan, !!previous, preparedEntries);
    });
    // A batch a driver can write in one native request (`putMany`, with `owners` for its unique
    // probes): distinct keys whose unique values are each claimed once in the batch and owned in
    // storage by nobody but the row claiming them. Native indexes hold no separate entries, so
    // the rows being replaced need not be read. Returns undefined for anything else (a duplicate
    // claim, a value another row owns, a row that fails preparation); the sequential path then
    // writes row by row and reports the exact failure.
    const nativeBatch = Effect.fnUntraced(function* <A>(table: Table<A>, plans: readonly PreparedWrite<A>[]) {
        const claims = new Map<string, Map<string, string>>();
        for (const plan of plans)
            for (const [i, index] of plan.indexes.entries()) {
                if (!index.unique) continue;
                let claimed = claims.get(index.name);
                if (!claimed) claims.set(index.name, (claimed = new Map()));
                for (const code of plan.codes[i]!) {
                    const owner = claimed.get(code);
                    if (owner !== undefined && owner !== plan.code) return undefined;
                    claimed.set(code, plan.code);
                }
            }
        for (const [index, claimed] of claims) {
            const owners = yield* raw.owners!(table.name, index, [...claimed.keys()]);
            if (owners.some((entry) => claimed.get(entry.value) !== entry.key)) return undefined;
        }
        const rows: StoredRow[] = [];
        for (let offset = 0; offset < plans.length; offset += 128) {
            const end = Math.min(offset + 128, plans.length);
            const page = yield* Effect.exit(
                preparation(() => {
                    for (let i = offset; i < end; i++) {
                        const plan = plans[i]!;
                        rows.push(
                            nativeRow(table, plan, prepareValidatedEntries(table, plan, undefined).entries)
                        );
                    }
                })
            );
            if (Exit.isFailure(page)) {
                if (Cause.hasInterrupts(page.cause)) return yield* Effect.failCause(page.cause);
                return undefined;
            }
            if (end < plans.length) yield* Effect.yieldNow;
        }
        return rows;
    });
    const independentUniqueBatch = Effect.fnUntraced(function* <A>(
        table: Table<A>,
        plans: readonly PreparedWrite<A>[],
        diagnostic: boolean
    ) {
        // The public operation holds this transaction's gate throughout. A
        // disjoint incoming slot with no foreign owner remains safe until write.
        const owners = new Map<string, string>();
        for (const plan of plans)
            for (const [i, index] of plan.indexes.entries()) {
                if (!index.unique) continue;
                for (const code of plan.codes[i]!) {
                    const slot = JSON.stringify([index.name, code]);
                    const owner = owners.get(slot);
                    if (owner !== undefined && owner !== plan.code) {
                        yield* bulkAttributes(diagnostic, {
                            reason: "duplicate-slots",
                            uniqueSlots: owners.size,
                        });
                        return;
                    }
                    owners.set(slot, plan.code);
                }
            }
        yield* bulkAttributes(diagnostic, { uniqueSlots: owners.size });
        const prefetched = yield* Effect.exit(
            bulkSpan(
                diagnostic,
                "Tables.putMany.proof.previous",
                readMany(
                    table.name,
                    plans.map((plan) => plan.code)
                )
            )
        );
        if (Exit.isFailure(prefetched)) {
            if (Cause.hasInterrupts(prefetched.cause)) return yield* Effect.failCause(prefetched.cause);
            yield* bulkAttributes(diagnostic, { reason: "previous-read-failure" });
            return;
        }
        const previous = prefetched.value;
        const prepared = yield* bulkSpan(
            diagnostic,
            "Tables.putMany.proof.entries",
            Effect.gen(function* () {
                const result: EntryPlan[] = [];
                for (let offset = 0; offset < plans.length; offset += 128) {
                    const end = Math.min(offset + 128, plans.length);
                    const page = yield* Effect.exit(
                        preparation(() => {
                            for (let i = offset; i < end; i++)
                                result.push(prepareValidatedEntries(table, plans[i]!, previous[i]));
                        })
                    );
                    if (Exit.isFailure(page)) {
                        if (Cause.hasInterrupts(page.cause)) return yield* Effect.failCause(page.cause);
                        return;
                    }
                    if (end < plans.length) yield* Effect.yieldNow;
                }
                return result;
            })
        );
        if (!prepared) {
            yield* bulkAttributes(diagnostic, { reason: "previous-entry-failure" });
            return;
        }
        const probes = prepared.flatMap((entryPlan, i) =>
            entryPlan.changedIndexes.flatMap((index) => {
                if (!index.unique) return [];
                const plan = plans[i]!;
                return plan.codes[plan.indexes.indexOf(index)]!.map((code) => ({
                    table: index.table,
                    index: index.name,
                    key: plan.code,
                    value: code,
                }));
            })
        );
        yield* bulkAttributes(diagnostic, { uniqueProbes: probes.length });
        const checked = yield* Effect.exit(
            bulkSpan(
                diagnostic,
                "Tables.putMany.proof.owners",
                Effect.forEach(
                    probes,
                    (entry) =>
                        Effect.map(
                            raw.entries(entry.table, entry.index, {
                                lower: entry.value,
                                upper: entry.value,
                                limit: 2,
                            }),
                            (existing) => existing.some((owner) => owner.key !== entry.key)
                        ),
                    { concurrency: 128 }
                )
            )
        );
        if (Exit.isFailure(checked)) {
            if (Cause.hasInterrupts(checked.cause)) return yield* Effect.failCause(checked.cause);
            yield* bulkAttributes(diagnostic, { reason: "owner-read-failure" });
            return;
        }
        if (checked.value.some(Boolean)) {
            yield* bulkAttributes(diagnostic, { reason: "foreign-owner" });
            return;
        }
        yield* bulkAttributes(diagnostic, { reason: "independent" });
        return prepared.map((entryPlan, i) => ({ entries: entryPlan, previous: !!previous[i] }));
    });
    const api: Transaction = {
        allocateRevision: Effect.fnUntraced(function* (stream: string, minimum = 0) {
            yield* assertWrite();
            if (!stream || !Number.isSafeInteger(minimum) || minimum < 0)
                return yield* queryError(
                    "revision",
                    "Revision streams require a name and nonnegative safe minimum."
                );
            if (raw.allocateRevision) return yield* raw.allocateRevision(stream, minimum);
            // Serialized drivers keep their clock in the same physical transaction.
            const table = "\0party:revisions";
            const key = keyCode(stream);
            const previous = yield* raw.get(table, key);
            const revision = Math.max(previous ? Number(previous.data) : 0, minimum) + 1;
            if (!Number.isSafeInteger(revision))
                return yield* transactionError("Backend", "Publication revision exhausted.");
            yield* raw.put({ table, key, data: String(revision) });
            return revision;
        }),
        get,
        getMany,
        changeToken: Effect.fnUntraced(function* (table: ReadTable<unknown>) {
            if (!raw.replaceDefinition) return;
            yield* definitions(table, "track");
            return knownDefinitions.get(table.name)?.find((index) => index.name === schemaIndex)?.changeToken;
        }),
        keys,
        lastKey,
        query,
        put: (table, key, value) => Effect.asVoid(writeRow(table, key, value, false)),
        putMany: <A>(table: Table<A>, rows: readonly Row<A>[]) => {
            // Bounded phase diagnostics: no row identifiers, table names or values.
            const diagnostic = rows.length >= 64;
            return bulkSpan(
                diagnostic,
                "Tables.putMany",
                Effect.gen(function* () {
                    yield* assertWrite();
                    const plans = yield* bulkSpan(
                        diagnostic,
                        "Tables.putMany.prepare",
                        prepareBatch(table, rows)
                    );
                    const distinctKeys = new Set(plans.map((plan) => plan.code)).size === plans.length;
                    // One native request for the whole batch, where the driver offers it.
                    const batch =
                        distinctKeys &&
                        // No projection entries to maintain on an unindexed table.
                        // A portable driver can replace these rows as a single batch too.
                        (raw.nativeIndexes || !plans[0]?.indexes.length) &&
                        raw.putMany &&
                        (!plans[0]?.indexes.some((index) => index.unique) ||
                            (raw.nativeUnique === false && raw.owners))
                            ? yield* bulkSpan(diagnostic, "Tables.putMany.proof", nativeBatch(table, plans))
                            : undefined;
                    if (batch) {
                        yield* bulkAttributes(diagnostic, {
                            indexes: plans[0]?.indexes.length ?? 0,
                            state: "native-batch",
                        });
                        return yield* bulkSpan(diagnostic, "Tables.putMany.write", raw.putMany!(batch));
                    }
                    const independentKeys = !raw.nativeIndexes && distinctKeys;
                    const unique = plans[0]?.indexes.some((index) => index.unique);
                    const prepared =
                        independentKeys && unique
                            ? yield* bulkSpan(
                                  diagnostic,
                                  "Tables.putMany.proof",
                                  independentUniqueBatch(table, plans, diagnostic)
                              )
                            : undefined;
                    const concurrency = prepared || (independentKeys && !unique) ? 128 : 1;
                    // Native writes go one at a time and read each row they replace for its
                    // unique values. With distinct keys no write changes another's previous row,
                    // so read them all at once.
                    const previousRows =
                        raw.nativeIndexes &&
                        unique &&
                        raw.getMany &&
                        new Set(plans.map((plan) => plan.code)).size === plans.length
                            ? yield* raw.getMany(
                                  table.name,
                                  plans.map((plan) => plan.code)
                              )
                            : undefined;
                    yield* bulkAttributes(diagnostic, {
                        indexes: plans[0]?.indexes.length ?? 0,
                        concurrency,
                        state: prepared
                            ? "independent-unique"
                            : independentKeys && !unique
                              ? "independent"
                              : "sequential",
                        ...(!independentKeys || !unique
                            ? {
                                  reason: raw.nativeIndexes
                                      ? "native-indexes"
                                      : !independentKeys
                                        ? "duplicate-keys"
                                        : "no-unique-index",
                              }
                            : {}),
                    });
                    let activeWrites = 0;
                    let peakWrites = 0;
                    const writes = Effect.forEach(
                        plans,
                        (plan, i) => {
                            const write = prepared
                                ? writePortable(table, plan, prepared[i]!.previous, prepared[i]!.entries)
                                : writeRow(
                                      table,
                                      rows[i]!.key,
                                      rows[i]!.value,
                                      false,
                                      plan,
                                      previousRows && { previous: previousRows[i] }
                                  );
                            return !diagnostic
                                ? write
                                : Effect.suspend(() => {
                                      activeWrites++;
                                      peakWrites = Math.max(peakWrites, activeWrites);
                                      return write.pipe(
                                          Effect.ensuring(
                                              Effect.sync(() => {
                                                  activeWrites--;
                                              })
                                          )
                                      );
                                  });
                        },
                        { concurrency, discard: true }
                    );
                    yield* bulkSpan(
                        diagnostic,
                        "Tables.putMany.write",
                        diagnostic
                            ? writes.pipe(Effect.onExit(() => Effect.annotateCurrentSpan({ peakWrites })))
                            : writes,
                        { concurrency }
                    );
                }),
                { rows: rows.length }
            );
        },
        insert: (table, key, value) =>
            writeRow(table, key, value, true).pipe(
                Effect.catchReason("OntologyStorageError", "UniqueConstraint", () => Effect.succeed(false))
            ),
        delete: deleteRow,
        clear: Effect.fnUntraced(function* <A>(table: Table<A>) {
            yield* assertWrite();
            yield* definitions(table, "write");
            yield* raw.clear(table.name);
        }),
        ensureIndex: Effect.fnUntraced(function* <A>(
            table: Table<A>,
            input: Index,
            options?: { readonly automatic?: boolean }
        ) {
            yield* assertWrite();
            const index = yield* Effect.try({
                try: () => Schema.decodeUnknownSync(IndexSchema)(input),
                catch: (cause) => indexError("Invalid index definition", cause),
            });
            if (
                !index.name ||
                index.name.startsWith("\0") ||
                index.name === schemaIndex ||
                !index.field.path.length
            )
                return yield* Effect.fail(indexError("Indexes require a name and a nonempty field path"));
            if (index.multiEntry && index.unique)
                return yield* Effect.fail(indexError("Unique array-element indexes are not supported."));
            if (index.size && (index.unique || index.multiEntry))
                return yield* Effect.fail(indexError("A list size index is neither unique nor multi-entry."));
            const indexes = yield* definitions(table);
            const existing = indexes.find((i) => i.name === index.name);
            const advisory = !!options?.automatic && !index.unique && index.name.startsWith("query:");
            const automatic = advisory && !!raw.replaceDefinition;
            if (existing) {
                if (
                    !sameField(existing.field, index.field) ||
                    !!existing.unique !== !!index.unique ||
                    !!existing.multiEntry !== !!index.multiEntry ||
                    !!existing.size !== !!index.size
                )
                    return yield* Effect.fail(
                        indexError("Index definition changed; choose a new name or migrate explicitly.")
                    );
                if (existing.usage && raw.replaceDefinition) {
                    if (automatic) activity.touch(existing.usage, yield* Clock.currentTimeMillis);
                    else {
                        // Explicit registration takes ownership until explicitly dropped.
                        const { usage: _, ...pinned } = existing;
                        yield* raw.replaceDefinition(pinned);
                        knownDefinitions.delete(table.name);
                    }
                }
                return;
            }
            if (
                automatic &&
                indexes.some(
                    (i) =>
                        !i.usage &&
                        sameField(i.field, index.field) &&
                        !!i.size === !!index.size &&
                        !!i.multiEntry === !!index.multiEntry
                )
            )
                return;
            const strategy = raw.indexStrategy?.(table.name, index, advisory);
            // A storage preference must never weaken an explicit constraint.
            if (strategy === "native" || (advisory && strategy === "skip")) return;
            const definition: StoredIndex = { ...index, table: table.name, version: table.version };
            const build = Effect.gen(function* () {
                const started = automatic ? yield* Clock.currentTimeMillis : 0;
                let rowsAtBuild = 0,
                    keysAtBuild = 0,
                    keyBytesAtBuild = 0;
                const backfill = raw.nativeIndexes && raw.backfill;
                const spec = { ...definition, unique: index.unique && !raw.nativeIndexes };
                yield* Stream.runForEachArray(raw.scanRows(table.name), (page) =>
                    Effect.gen(function* () {
                        const updates: IndexUpdate[] = [];
                        for (const row of page) {
                            const value = yield* codec("decode", () => table.decode(row.data));
                            const entries = yield* makeEntries(spec, row.key, value);
                            if (
                                fieldIndex(index) &&
                                (raw.nativeIndexes || typeof readField(value, index.field) === "string")
                            )
                                entries.push(foldedEntry(entries[0]!, value, index));
                            if (automatic) {
                                rowsAtBuild++;
                                for (const entry of entries) {
                                    if (entry.value === "0" && entry.index !== index.name) continue;
                                    keysAtBuild++;
                                    keyBytesAtBuild += entry.key.length + entry.value.length;
                                }
                            }
                            if (backfill)
                                updates.push({
                                    key: row.key,
                                    indexValues: nativeValues([definition], entries),
                                });
                            else for (const entry of entries) yield* raw.putEntry(entry);
                        }
                        if (backfill && updates.length) yield* backfill(table.name, updates, definition);
                    })
                );
                yield* raw.putIndex(definition);
                if (automatic) {
                    const builtAt = yield* Clock.currentTimeMillis;
                    yield* raw.replaceDefinition!({
                        ...definition,
                        usage: {
                            id: crypto.randomUUID(),
                            builtAt,
                            buildMs: Math.max(0, builtAt - started),
                            rowsAtBuild,
                            keysAtBuild,
                            keyBytesAtBuild,
                            lastUsedAt: builtAt,
                            reads: 0,
                            rowsReturned: 0,
                        },
                    });
                }
                knownDefinitions.delete(table.name);
            });
            yield* build.pipe(
                Effect.onExit((exit) => {
                    if (Exit.isSuccess(exit)) return Effect.void;
                    // This unpublished index has no prior entries. Remove partial work so
                    // callers can catch validation errors and continue the transaction.
                    return raw.deleteEntries(table.name, index.name).pipe(
                        Effect.andThen(raw.deleteEntries(table.name, caseInsensitiveIndex(index.name))),
                        Effect.catchCause((cleanupCause) =>
                            Effect.flatMap(CurrentTransactions, (active) =>
                                Effect.sync(() => {
                                    // Failed cleanup must never allow partial index state to commit.
                                    active.get(identity)!.invalidate(Cause.combine(exit.cause, cleanupCause));
                                })
                            )
                        )
                    );
                })
            );
        }),
        maintainIndexes: Effect.fnUntraced(function* (table, options = {}) {
            yield* assertWrite();
            const age = options.maxIdleMs ?? defaultIndexIdleMs,
                limit = options.limit ?? 1;
            if (!Number.isSafeInteger(age) || age < 0 || !Number.isSafeInteger(limit) || limit < 0)
                return yield* indexError("Invalid automatic index maintenance bounds.");
            const dropped: string[] = [];
            if (!raw.replaceDefinition) return dropped;
            const now = yield* Clock.currentTimeMillis;
            const candidates = (yield* definitions(table, "inspect"))
                .flatMap((index) =>
                    index.usage && !index.unique && index.name.startsWith("query:")
                        ? [{ index, usage: activity.current(index.usage) }]
                        : []
                )
                .sort(
                    (a, b) =>
                        a.usage.lastUsedAt - b.usage.lastUsedAt ||
                        b.usage.keyBytesAtBuild - a.usage.keyBytesAtBuild
                );
            for (const { index, usage } of candidates) {
                if (
                    dropped.length < limit &&
                    now - usage.lastUsedAt >= age &&
                    !options.keep?.has(index.name)
                ) {
                    yield* raw.deleteIndex(table.name, index.name);
                    dropped.push(index.name);
                } else if (usage.lastUsedAt > index.usage!.lastUsedAt || usage.reads > index.usage!.reads)
                    yield* raw.replaceDefinition({ ...index, usage });
                else continue;
                knownDefinitions.delete(table.name);
            }
            return dropped;
        }),
        dropIndex: Effect.fnUntraced(function* <A>(table: Table<A>, name: string) {
            yield* assertWrite();
            if (name === schemaIndex)
                return yield* Effect.fail(indexError("The table schema stamp cannot be dropped."));
            if (!(yield* definitions(table)).some((index) => index.name === name)) return;
            yield* raw.deleteIndex(table.name, name);
            knownDefinitions.delete(table.name);
        }),
        indexes: Effect.fnUntraced(function* <A>(table: ReadTable<A>) {
            return (yield* definitions(table)).map(
                ({ table: _table, version: _version, usage, ...index }): IndexInfo =>
                    usage ? { ...index, usage: activity.current(usage) } : index
            );
        }),
        storedBytes: Effect.fnUntraced(function* (tables: readonly ReadTable<unknown>[]) {
            const names = [...new Set(tables.map((table) => table.name))];
            const measured = raw.dataBytes
                ? yield* raw.dataBytes(names)
                : Object.fromEntries(
                      yield* Effect.forEach(names, (name) =>
                          Stream.runFold(
                              raw.scanRows(name),
                              () => 0,
                              (total, row) => total + utf8Bytes(row.data)
                          ).pipe(Effect.map((total) => [name, total] as const))
                      )
                  );
            return Object.fromEntries(names.map((name) => [name, measured[name] ?? 0]));
        }),
    };
    // Qualify exactly once, before touching any planner or driver state. The
    // same discriminator applies to object data, indexes, system rows, names
    // selected by query bindings and migration operations. Application keys and
    // encoded rows are unchanged, so foreign keys still work within the view.
    const nameOf = (name: string) => (instance === undefined ? name : JSON.stringify([instance, name]));
    const scoped = <T extends ReadTable<unknown>>(table: T): T =>
        instance === undefined ? table : { ...table, name: nameOf(table.name) };
    const bind = (options: TableQueryOptions): TableQueryOptions =>
        instance === undefined || !options.sources
            ? options
            : {
                  ...options,
                  sources: Object.fromEntries(
                      Object.entries(options.sources).map(([name, table]) => [name, scoped(table)])
                  ),
              };
    function guardedQuery(
        document: QueryDocument,
        options: TableQueryOptions
    ): Effect.Effect<Record<string, unknown>, OntologyStorageError>;
    function guardedQuery<A>(
        table: ReadTable<A>,
        scan?: Query
    ): Effect.Effect<Row<A>[], OntologyStorageError>;
    function guardedQuery<A>(request: QueryDocument | ReadTable<A>, options: TableQueryOptions | Query = {}) {
        return "select" in request
            ? guarded(query(request, bind(options as TableQueryOptions)))
            : guarded(query(scoped(request), options as Query));
    }
    return {
        allocateRevision: (stream, minimum) =>
            guarded(
                api.allocateRevision(instance !== undefined && stream ? nameOf(stream) : stream, minimum)
            ),
        get: (table, key, options) => guarded(api.get(scoped(table), key, options)),
        getMany: (table, keys) => guarded(api.getMany(scoped(table), keys)),
        keys: (table, options) => guarded(api.keys(scoped(table), options)),
        lastKey: (table) => guarded(api.lastKey(scoped(table))),
        changeToken: (table) => guarded(api.changeToken!(scoped(table))),
        query: guardedQuery,
        ...(raw.projectRows && {
            projectRows: (table, query, fields) => guarded(projectRows(scoped(table), query, fields)),
        }),
        ...(raw.semijoin && {
            semijoin: <A>(table: ReadTable<A>, query: Query, targets: readonly JoinTarget[]) =>
                guarded(
                    semijoin(
                        scoped(table),
                        query,
                        instance === undefined
                            ? targets
                            : targets.map((target) => ({ ...target, table: scoped(target.table) }))
                    )
                ),
        }),
        ...(raw.aggregate && {
            aggregate: (table: ReadTable<unknown>, query: AggregateQuery) =>
                guarded(aggregate(scoped(table), query)),
        }),
        ...(raw.queryGrouped
            ? {
                  queryGrouped: <A>(table: ReadTable<A>, partition: Field, query: Query) =>
                      guarded(scanGrouped(scoped(table), partition, query)),
              }
            : {}),
        put: (table, key, value) => guarded(api.put(scoped(table), key, value)),
        putMany: (table, rows) => guarded(api.putMany(scoped(table), rows)),
        insert: (table, key, value) => guarded(api.insert(scoped(table), key, value)),
        delete: (table, key) => guarded(api.delete(scoped(table), key)),
        ...(raw.deleteMany
            ? {
                  deleteMany: <A>(table: Table<A>, keys: readonly Key[]) =>
                      guarded(deleteMany(scoped(table), keys)),
              }
            : {}),
        clear: (table) => guarded(api.clear(scoped(table))),
        ...(raw.prepareColumns && {
            prepareColumns: (layout) =>
                guarded(
                    Effect.gen(function* () {
                        yield* assertWrite();
                        yield* raw.prepareColumns!(
                            instance === undefined ? layout : { ...layout, table: nameOf(layout.table) }
                        );
                        knownDefinitions.delete(nameOf(layout.table));
                    })
                ),
        }),
        ...(raw.dropColumns && {
            dropColumns: (table) =>
                guarded(
                    Effect.gen(function* () {
                        yield* assertWrite();
                        yield* raw.dropColumns!(nameOf(table));
                        knownDefinitions.delete(nameOf(table));
                    })
                ),
        }),
        ...(raw.prepareSchemas && {
            prepareTables: (tables: readonly ReadTable<unknown>[]) =>
                guarded(
                    Effect.andThen(assertWrite(), () =>
                        raw.prepareSchemas!(
                            tables.map((table) => ({
                                table: nameOf(table.name),
                                name: schemaIndex,
                                field: field(),
                                version: table.version,
                            }))
                        )
                    )
                ),
        }),
        ensureIndex: (table, index, options) => guarded(api.ensureIndex(scoped(table), index, options)),
        maintainIndexes: (table, options) => guarded(api.maintainIndexes(scoped(table), options)),
        dropIndex: (table, name) => guarded(api.dropIndex(scoped(table), name)),
        indexes: (table) => guarded(api.indexes(scoped(table))),
        storedBytes: (tables) =>
            guarded(
                instance === undefined
                    ? api.storedBytes(tables)
                    : api
                          .storedBytes(tables.map(scoped))
                          .pipe(
                              Effect.map((bytes) =>
                                  Object.fromEntries(
                                      tables.map((table) => [table.name, bytes[nameOf(table.name)] ?? 0])
                                  )
                              )
                          )
            ),
    };
}
/**
 * Enlist local, rollback-safe work in the current write attempt. Return false
 * when there is no writable transaction on this service. Repeated enrollment
 * of the same Effect coalesces. A failure aborts the entire transaction.
 */
export const beforeCommit = (
    tables: TablesService,
    prepare: Effect.Effect<void, unknown>
): Effect.Effect<boolean> =>
    Effect.map(CurrentTransactions, (active) => {
        const state = active.get(tables[TransactionIdentity] ?? tables);
        if (!state?.writable) return false;
        (state.beforeCommit ??= new Set()).add(prepare);
        return true;
    });

/**
 * Collect inputs from all joined writers in this transaction attempt. The
 * participant runs once on the final batch, including changes from concurrent
 * fibers. Neither a rejected attempt nor a retry inherits a previous batch.
 */
export function beforeCommitBatch<A>(
    tables: TablesService,
    prepare: (entries: readonly A[]) => Effect.Effect<void, unknown>
) {
    const id = Symbol();
    return (entry: A) =>
        Effect.map(CurrentTransactions, (active) => {
            const state = active.get(tables[TransactionIdentity] ?? tables);
            if (!state?.writable) return false;
            const pending = state.bindings.get(id) as A[] | undefined;
            if (pending) pending.push(entry);
            else {
                const batch = [entry];
                state.bindings.set(id, batch);
                (state.beforeCommit ??= new Set()).add(
                    Effect.suspend(() => {
                        state.bindings.delete(id);
                        return prepare(batch);
                    })
                );
            }
            return true;
        });
}

/**
 * Run a notification after this service's active transaction commits, or immediately
 * outside a transaction. The same Effect is coalesced within a transaction attempt.
 * Only for repeatable notifications. Persist any required work in the transaction.
 */
export const afterCommit = (tables: TablesService, notify: Effect.Effect<void>): Effect.Effect<void> =>
    Effect.flatMap(CurrentTransactions, (active) => {
        const state = active.get(tables[TransactionIdentity] ?? tables);
        if (!state) return notify;
        (state.afterCommit ??= new Set()).add(notify);
        return Effect.void;
    });

/** Contextual transaction for this particular database. Useful when a planner
 * needs to defer an optional index build until outside a read snapshot. */
export const transactionMode = (tables: TablesService) =>
    Effect.map(CurrentTransactions, (active) => {
        const state = active.get(tables[TransactionIdentity] ?? tables);
        return state && (state.writable ? ("readwrite" as const) : ("readonly" as const));
    });

export function makeTables(driver: Driver): TablesService {
    const identity = Symbol();
    const activity = indexActivity();
    const run = Effect.fnUntraced(function* <A, E, R>(
        mode: "readonly" | "readwrite",
        body: (tx: Transaction) => Effect.Effect<A, E, R>
    ): Effect.fn.Return<A, E | OntologyStorageError, R> {
        const active = yield* CurrentTransactions;
        if (active.has(identity))
            return yield* Effect.fail(
                transactionError(
                    "Nested",
                    "Nested transaction boundaries are unsupported; compose service operations within the current transaction."
                )
            );
        // A driver may replay its callback. Carry only the committed attempt's
        // notifications out of the driver, after it has released its locks.
        const committed = yield* driver
            .transaction(mode, (raw) =>
                Effect.suspend(() => {
                    let open = true;
                    const tx = transaction(
                        raw,
                        mode === "readwrite",
                        () => open,
                        identity,
                        activity,
                        driver.instance
                    );
                    return provideTransaction(identity, tx, mode === "readwrite", (state) =>
                        body(tx).pipe(Effect.map((value) => ({ value, state })))
                    ).pipe(
                        Effect.onExit(() =>
                            Effect.sync(() => {
                                open = false;
                            })
                        )
                    );
                })
            )
            .pipe(
                Effect.onExit((exit) => {
                    if (Exit.isFailure(exit) || !exit.value.state.afterCommit) return Effect.void;
                    return Effect.forEach(exit.value.state.afterCommit, (notify) => notify, {
                        discard: true,
                    });
                })
            );
        return committed.value;
    });
    const operation = <A>(
        mode: "readonly" | "readwrite",
        body: (tx: Transaction) => Effect.Effect<A, OntologyStorageError>
    ) =>
        Effect.flatMap(CurrentTransactions, (active) => {
            const state = active.get(identity);
            return state ? body(state.tx) : run(mode, body);
        });
    function query(
        document: QueryDocument,
        options: TableQueryOptions
    ): Effect.Effect<Record<string, unknown>, OntologyStorageError>;
    function query<A>(table: ReadTable<A>, scan?: Query): Effect.Effect<Row<A>[], OntologyStorageError>;
    function query<A>(request: QueryDocument | ReadTable<A>, options: TableQueryOptions | Query = {}) {
        return "select" in request
            ? operation("readonly", (tx) => tx.query(request, options as TableQueryOptions))
            : operation("readonly", (tx) => tx.query(request, options as Query));
    }
    return {
        [TransactionIdentity]: identity,
        transaction: (body) => run("readwrite", body),
        read: (body) => run("readonly", body),
        withTransaction: (effect) => run("readwrite", () => effect),
        withReadTransaction: (effect) => run("readonly", () => effect),
        allocateRevision: (stream, minimum) =>
            operation("readwrite", (tx) => tx.allocateRevision(stream, minimum)),
        get: (table, key, options) =>
            operation(options?.forUpdate ? "readwrite" : "readonly", (tx) => tx.get(table, key, options)),
        getMany: (table, keys) => operation("readonly", (tx) => tx.getMany(table, keys)),
        keys: (table, options) => operation("readonly", (tx) => tx.keys(table, options)),
        lastKey: (table) => operation("readonly", (tx) => tx.lastKey(table)),
        changeToken: (table) => operation("readonly", (tx) => tx.changeToken!(table)),
        query,
        put: (table, key, value) => operation("readwrite", (tx) => tx.put(table, key, value)),
        putMany: (table, rows) => operation("readwrite", (tx) => tx.putMany(table, rows)),
        insert: (table, key, value) => operation("readwrite", (tx) => tx.insert(table, key, value)),
        delete: (table, key) => operation("readwrite", (tx) => tx.delete(table, key)),
        clear: (table) => operation("readwrite", (tx) => tx.clear(table)),
        ensureIndex: (table, index, options) =>
            operation("readwrite", (tx) => tx.ensureIndex(table, index, options)),
        maintainIndexes: (table, options) =>
            operation("readwrite", (tx) => tx.maintainIndexes(table, options)),
        dropIndex: (table, name) => operation("readwrite", (tx) => tx.dropIndex(table, name)),
        indexes: (table) => operation("readonly", (tx) => tx.indexes(table)),
        storedBytes: (tables) => operation("readonly", (tx) => tx.storedBytes(tables)),
    };
}
