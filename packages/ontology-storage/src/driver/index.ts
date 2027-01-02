import type {
    AggregateQuery,
    AggregateResult,
    Field,
    Index,
    Query,
    ReadTable,
    Row,
    OntologyStorageError,
} from "../model.js";
/** Backend implementor API. Versioned with the core package, not an application API. */
import type { Effect, Stream } from "effect";
export const INDEX_BACKFILL_BATCH_SIZE = 128;
export type { ColumnLayout } from "../module/columns.js";
export { sizeKey } from "../query/evaluate.js";
export {
    encodeValue,
    decodeValue,
    utf8Bytes,
    parseInstant,
    parsePlainDate,
    instantText,
} from "../storage/values.js";
export { digestBytesSync } from "../blobs/bytes.js";
export { compiledModel } from "../ontology/model.js";
export { makeTables } from "../tables.js";
// Encoding and native projection naming are part of the driver storage contract.
export { scalarKey, decodeKey, keyCode, caseInsensitiveIndex, fieldIndex } from "../query/evaluate.js";
export { sizeRanges } from "../planner/plan.js";
export interface StoredRow {
    readonly table: string;
    readonly key: string;
    readonly data: string;
    readonly indexValues?: Readonly<Record<string, string | readonly string[]>>;
}
/** Merge just the unpublished index's values into each row, preserving its data
 * and every other projection. Entries for array indexes can be empty. */
export type IndexUpdate = Required<Pick<StoredRow, "key" | "indexValues">>;
export interface StoredIndex extends Index {
    readonly usage?: import("../indexUsage.js").QueryIndexUsage;
    /** Opaque row change token on a tracked table's schema record only. */
    readonly changeToken?: string;
    readonly table: string;
    readonly version: number;
}
export interface Entry {
    /** Optional row from the same index read, still encoded for the table codec. */
    readonly row?: StoredRow;
    readonly table: string;
    readonly index: string;
    readonly value: string;
    readonly key: string;
    readonly multiEntry?: boolean;
}
export interface Range {
    /** A scalar window or one equality bucket will consume these rows immediately.
     * A driver can skip a second round of primary key reads by returning Entry.row. */
    readonly hydrate?: boolean;
    readonly direction?: "asc" | "desc";
    readonly lower?: string;
    readonly upper?: string;
    readonly lowerOpen?: boolean;
    readonly upperOpen?: boolean;
    readonly after?: { readonly value: string; readonly key: string };
    readonly limit?: number;
}
export interface DriverQueryResult<A> {
    readonly rows: readonly StoredRow[];
    readonly complete: boolean;
    /** The same selected rows, in the same order, already decoded by the exact
     * ReadTable passed to this query. Query-local values, never retained by the driver.
     * Raw/native results omit this and decode at the public table boundary.
     */
    readonly decodedRows?: readonly Row<A>[];
    /**
     * Set when the driver could order the candidates natively but not apply the whole filter: `rows`
     * is then a prefix of the candidates in the query's order (its `orderBy`, then primary key),
     * starting after `query.after` and ignoring `query.offset`. The caller filters them and, while
     * it needs more matches and `exhausted` is false, asks again after the last candidate. Without
     * it, an incomplete result holds every candidate.
     */
    readonly orderedBatch?: { readonly exhausted: boolean };
}
export interface JoinTarget {
    readonly table: ReadTable<unknown>;
    readonly rootKey: string;
    readonly relatedKey: string;
    readonly where?: Query["where"];
}
export { castScalar } from "@party-stack/ontology-spec/query/ir";
/** A lowered finite projection. Only direct scalar cells can be converted.
 * Names and constants are result data, never SQL identifiers or fragments. */
export type ScalarProjection = { readonly name: string } & (
    | { readonly property: string; readonly cast?: import("@party-stack/ontology-spec/query/ir").CastTarget }
    | { readonly literal: string | number | boolean | undefined | null }
);
export interface DriverTransaction {
    /** Decline before reading if the window or any expression needs a residual. */
    readonly projectRows?: (
        table: ReadTable<unknown>,
        indexes: readonly StoredIndex[],
        scan: Query,
        fields: readonly ScalarProjection[],
        useIndex?: (name: string) => void
    ) => Effect.Effect<readonly Row<Record<string, unknown>>[] | undefined, OntologyStorageError>;
    /** Both sides belong to this database and snapshot. A successful plan
     * applies the page only after every join and predicate. */
    readonly semijoin?: (
        table: ReadTable<unknown>,
        indexes: readonly StoredIndex[],
        scan: Query,
        targets: readonly (JoinTarget & {
            readonly indexes: readonly StoredIndex[];
            readonly useIndex?: (name: string) => void;
        })[],
        useIndex?: (name: string) => void
    ) => Effect.Effect<readonly StoredRow[] | undefined, OntologyStorageError>;
    /** Optional physical object tables. Implementations can use the generic
     * row layout for unsupported shapes. Every operation joins this transaction. */
    readonly prepareColumns?: (
        layout: import("../module/columns.js").ColumnLayout
    ) => Effect.Effect<void, OntologyStorageError>;
    readonly dropColumns?: (table: string) => Effect.Effect<void, OntologyStorageError>;
    /** Native means a matching access path is already installed. Only an
     * advisory, nonunique index can be skipped. Default to portable entries. */
    readonly indexStrategy?: (
        table: string,
        index: Index,
        automatic: boolean
    ) => "native" | "portable" | "skip";
    /** A driver may decline any shape before returning groups. Never
     * expose partially reduced or truncated results as exact. */
    readonly aggregate?: (
        table: ReadTable<unknown>,
        indexes: readonly StoredIndex[],
        query: AggregateQuery,
        useIndex?: (name: string) => void
    ) => Effect.Effect<AggregateResult | undefined, OntologyStorageError>;
    /** Exact per-partition windows only. Undefined declines the optimization;
     * callers must keep the ordinary per-parent execution path. */
    readonly queryGrouped?: <A>(
        table: ReadTable<A>,
        indexes: readonly StoredIndex[],
        partition: Field,
        query: Query,
        useIndex?: (name: string) => void
    ) => Effect.Effect<readonly StoredRow[] | undefined, OntologyStorageError>;
    /** Native atomic insert-if-absent, avoiding a missing-key predicate read. */
    readonly insert?: (row: StoredRow) => Effect.Effect<boolean, OntologyStorageError>;
    /** Allocate under coordination held through commit. Gaps after rollback are allowed. */
    readonly allocateRevision?: (
        stream: string,
        minimum: number
    ) => Effect.Effect<number, OntologyStorageError>;
    /** Native indexes are maintained from StoredRow.indexValues rather than entry writes. */
    readonly nativeIndexes?: boolean;
    /** Whether native indexes enforce `unique` themselves (default true). When false, a write
     * probes each unique index before it inserts, as it does before an update. */
    readonly nativeUnique?: boolean;
    readonly clear: (table: string) => Effect.Effect<void, OntologyStorageError>;
    readonly get: (
        table: string,
        key: string,
        forUpdate?: boolean
    ) => Effect.Effect<StoredRow | undefined, OntologyStorageError>;
    /** Several rows at once, in the order of `keys` (undefined where absent). Optional: without
     * it, each key is read with `get`. A driver whose every statement crosses a native bridge
     * reads a batch in one. */
    readonly getMany?: (
        table: string,
        keys: readonly string[]
    ) => Effect.Effect<readonly (StoredRow | undefined)[], OntologyStorageError>;
    /** Maximum encoded key in the same portable order as keys(). Supports
     * bounded backfills and LIMIT 1 on a descending primary key. */
    readonly lastKey?: (table: string) => Effect.Effect<string | undefined, OntologyStorageError>;
    /** Exact encoded primary keys in ascending order. Optional for custom drivers;
     * the shared boundary falls back to the ordinary unfiltered query path. */
    readonly keys?: (
        table: string,
        options: { readonly after?: string; readonly limit?: number }
    ) => Effect.Effect<readonly string[], OntologyStorageError>;
    /** Total UTF-8 bytes of the stored `data` of each named table's rows, keyed by table name; a
     * table without rows may be omitted. A statistic, not a transactional read: it needs no
     * coordination. Optional: without it, the shared boundary reads each table's stored rows and
     * sizes them, still without decoding. A driver computes it where the data lives. */
    readonly dataBytes?: (
        tables: readonly string[]
    ) => Effect.Effect<Readonly<Record<string, number>>, OntologyStorageError>;
    /** A range of rows in ascending storage-key order. The boundary is exclusive.
     * Used by the shared planner for key-ordered windows, including residual filters. */
    readonly rowPage?: (
        table: string,
        options: { readonly after?: string; readonly limit?: number; readonly offset?: number }
    ) => Effect.Effect<readonly StoredRow[], OntologyStorageError>;
    readonly rows: (table: string) => Effect.Effect<readonly StoredRow[], OntologyStorageError>;
    /** Bounded batches/iteration within the active transaction; do not buffer the whole table. */
    readonly scanRows: (table: string) => Stream.Stream<StoredRow, OntologyStorageError>;
    readonly put: (row: StoredRow) => Effect.Effect<void, OntologyStorageError>;
    /** Write several rows with distinct keys in as few native requests as the driver can, each
     * replacing any row with its key as `put` does. With a unique index, only
     * used alongside `owners` on drivers with `nativeUnique: false`. The shared
     * boundary proves the batch's unique values free before writing. */
    readonly putMany?: (rows: readonly StoredRow[]) => Effect.Effect<void, OntologyStorageError>;
    /** Every entry of `index` holding one of `values`: which rows own those values now. One
     * request for a whole batch's unique probes, where `entries` takes one per value. */
    readonly owners?: (
        table: string,
        index: string,
        values: readonly string[]
    ) => Effect.Effect<readonly Entry[], OntologyStorageError>;
    /** Portable index mutation after shared validation. All requests belong to
     * the current transaction; resolve only after row and index writes finish.
     */
    readonly writeRow?: (
        row: StoredRow,
        remove: readonly Entry[],
        put: readonly Entry[]
    ) => Effect.Effect<void, OntologyStorageError>;
    readonly delete: (table: string, key: string) => Effect.Effect<void, OntologyStorageError>;
    /** Remove rows and all their index entries, including folded companions, in this
     * transaction. Missing keys and duplicates have the same effect as repeated deletes. */
    readonly deleteMany?: (
        table: string,
        keys: readonly string[]
    ) => Effect.Effect<void, OntologyStorageError>;
    readonly indexes: (table: string) => Effect.Effect<readonly unknown[], OntologyStorageError>;
    /** Native indexes only. Merge a bounded page before publication. Failed builds
     * must still be removable via deleteEntries, including folded companions. */
    readonly backfill?: (
        table: string,
        updates: readonly IndexUpdate[],
        /** The unpublished index, even when every array in the page is empty. */
        index: StoredIndex
    ) => Effect.Effect<void, OntologyStorageError>;
    /** Publish only after backfill. Native drivers validate uniqueness before DDL so
     * expected conflicts can be caught without aborting the native transaction. */
    readonly putIndex: (index: StoredIndex) => Effect.Effect<void, OntologyStorageError>;
    /** Replace just the index metadata without DDL, preserving any driver
     * attributes. Used for schema tokens and automatic index statistics. */
    readonly replaceDefinition?: (index: StoredIndex) => Effect.Effect<void, OntologyStorageError>;
    /** Insert missing schema records as a batch without replacing existing
     * versions. Use for stores that coordinate first writes across connections. */
    readonly prepareSchemas?: (tables: readonly StoredIndex[]) => Effect.Effect<void, OntologyStorageError>;
    /** Remove one published index within the current transaction: its definition, its
     * entries and its case-insensitive companion's (`caseInsensitiveIndex(name)`), and
     * any native structure created for either. A missing index is a no-op. */
    readonly deleteIndex: (table: string, name: string) => Effect.Effect<void, OntologyStorageError>;
    /** Return exact rows or a candidate superset requiring the shared residual evaluator. */
    readonly query: <A>(
        table: ReadTable<A>,
        indexes: readonly StoredIndex[],
        query: Query,
        /** Report logical index names probed or emitted into a SQL plan. */
        useIndex?: (name: string) => void
    ) => Effect.Effect<DriverQueryResult<A>, OntologyStorageError>;
    readonly countEntries: (
        table: string,
        index: string,
        range?: Range
    ) => Effect.Effect<number, OntologyStorageError>;
    readonly entries: (
        table: string,
        index: string,
        range?: Range
    ) => Effect.Effect<readonly Entry[], OntologyStorageError>;
    readonly putEntry: (entry: Entry) => Effect.Effect<void, OntologyStorageError>;
    readonly deleteEntries: (
        table: string,
        index: string,
        key?: string
    ) => Effect.Effect<void, OntologyStorageError>;
}
export interface Driver {
    /** A driver co-locating instances in one physical store supplies an opaque
     * discriminator. The entire public transaction API sees logical tables. */
    readonly instance?: string;
    readonly transaction: <A, E, R>(
        mode: "readonly" | "readwrite",
        body: (tx: DriverTransaction) => Effect.Effect<A, E, R>
    ) => Effect.Effect<A, E | OntologyStorageError, R>;
}

export {
    queryError,
    codecError,
    indexError,
    transactionError,
    storageError,
    configurationError,
} from "../errors.js";
