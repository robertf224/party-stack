import { listValue } from "@duckdb/node-api";
import { compileAggregate, compileSubset, UnsupportedSql } from "@party-stack/ontology-sql";
import { rowBinding, type AggregateQuery, type Query } from "@party-stack/ontology-storage";
import {
    caseInsensitiveIndex,
    configurationError,
    decodeValue,
    digestBytesSync,
    encodeValue,
    INDEX_BACKFILL_BATCH_SIZE,
    makeTables,
    storageError,
    type ColumnLayout,
    type DriverTransaction,
    type Range,
    type StoredIndex,
    type StoredRow,
} from "@party-stack/ontology-storage/driver";
import { queryRows } from "@party-stack/ontology-storage/planner";
import { Array as Arr, Effect, Exit, Option, Semaphore, Stream } from "effect";
import { duckdb } from "./dialect.js";
import type { DuckDBConnection, DuckDBValue } from "@duckdb/node-api";
import type { Expression } from "@party-stack/ontology-spec";
import type { OntologyStorageError, TablesService } from "@party-stack/ontology-storage/tables";

export interface DuckDbTablesOptions {
    /** Dedicate this connection to the store. The caller owns its lifetime. */
    readonly connection: DuckDBConnection;
    /** Already attached DuckDB or DuckLake database. Defaults to the current catalog. */
    readonly database?: string;
    /** Independent storage in the same catalog. */
    readonly prefix?: string;
}
type Sql = (
    sql: string,
    params?: readonly unknown[]
) => Effect.Effect<readonly Record<string, unknown>[], OntologyStorageError>;
const quote = duckdb.identifier;
const marks = (count: number) => Array.from({ length: count }, () => "?").join(",");
const locks = new WeakMap<DuckDBConnection, Semaphore.Semaphore>();
const nameHash = (s: string) => digestBytesSync(new TextEncoder().encode(s));
const native = { string: "VARCHAR", integer: "BIGINT", double: "DOUBLE", boolean: "BOOLEAN" } as const;
type Layout = ReturnType<typeof describe>;
function describe(name: (suffix: string) => string, plan: ColumnLayout) {
    // Property IDs can be arbitrary and two names may differ only in case.
    const columns = plan.columns.flatMap(({ id, name, storedAs, kind, optional }) =>
        Object.hasOwn(native, kind)
            ? [
                  {
                      name,
                      storedAs: storedAs ?? name,
                      optional,
                      column: quote("p_" + nameHash(id)),
                      type: native[kind as keyof typeof native],
                  },
              ]
            : []
    );
    return { plan, columns, relation: name("object_" + nameHash(plan.table)) };
}

/** The native relation keeps the portable row alongside the scalar columns.
 * Columns and the encoded row always advance in the same lake snapshot.
 * A changed layout is rebuilt inside the same transaction as its publication. */
function driver(
    sql: Sql,
    name: (suffix: string) => string,
    layouts: Map<string, Layout>,
    config: { connection: DuckDBConnection; database: string; prefix: string; lake: boolean }
): DriverTransaction {
    const { connection, database, prefix, lake } = config;
    // A DuckLake table has one sort order. Other declared indexes can still
    // use portable entries. Keep the exact logical name for migration planning.
    function paths(layout: Layout) {
        const choices = layout.plan.indexes.flatMap((index) => {
            if (index.kind !== "ordered" || !index.keys.length) return [];
            const keys: string[] = [];
            for (const { property: name, size } of index.keys) {
                const col = property(layout, [name]);
                if (size || !col) return [];
                keys.push(col.column);
            }
            return [
                {
                    logical: JSON.stringify(["module", index.name]),
                    suffix: "idx_" + nameHash(JSON.stringify([layout.plan.table, index.name])),
                    keys: keys.join(", "),
                },
            ];
        });
        return lake ? choices.slice(0, 1) : choices;
    }
    const definitions = name("definitions"),
        entries = name("entries"),
        rows = name("rows");
    const relation = (table: string) => layouts.get(table)?.relation ?? rows;
    const run = (text: string, params?: readonly unknown[]) => Effect.asVoid(sql(text, params));
    const row = (table: string, record: Record<string, unknown>): StoredRow => ({
        table,
        key: String(record.row_key),
        data: String(record.data),
    });
    const page = (
        table: string,
        { after, limit, offset }: { after?: string; limit?: number; offset?: number } = {},
        source = relation(table)
    ) => {
        const params: (number | string)[] = [table];
        const clauses = ["SELECT row_key,data FROM " + source + " WHERE table_name=?"];
        if (after !== undefined) {
            clauses.push("AND row_key>?");
            params.push(after);
        }
        clauses.push("ORDER BY row_key");
        if (limit !== undefined) {
            clauses.push("LIMIT ?");
            params.push(limit);
        }
        if (offset !== undefined) {
            clauses.push("OFFSET ?");
            params.push(offset);
        }
        return sql(clauses.join(" "), params).pipe(Effect.map((rs) => rs.map((r) => row(table, r))));
    };
    const remove = (table: string, keys: readonly string[]) =>
        !keys.length
            ? Effect.void
            : keys.length === 1
              ? run("DELETE FROM " + relation(table) + " WHERE table_name=? AND row_key=?", [table, keys[0]])
              : run(
                    "DELETE FROM " +
                        relation(table) +
                        " WHERE table_name=? AND row_key IN (SELECT unnest(?::VARCHAR[]))",
                    [table, listValue(keys)]
                );
    const write = Effect.fnUntraced(function* (
        table: string,
        batch: readonly StoredRow[],
        layout: Layout | undefined = layouts.get(table),
        replace = true
    ) {
        if (!batch.length) return;
        const target = layout?.relation ?? rows;
        const columns = layout?.columns ?? [];
        if (replace)
            yield* remove(
                table,
                batch.map((r) => r.key)
            );
        const project = (r: StoredRow) => {
            const obj = columns.length ? (decodeValue(r.data) as Record<string, unknown>) : undefined;
            return columns.map((c) =>
                obj && Object.hasOwn(obj, c.storedAs) ? (obj[c.storedAs] ?? null) : null
            );
        };
        if (batch.length === 1) {
            const r = batch[0]!;
            const fields = yield* Effect.try({
                try: () => project(r),
                catch: (cause) => storageError("sql", "duckdb.encode", cause),
            });
            return yield* run("INSERT INTO " + target + " VALUES (" + marks(3 + columns.length) + ")", [
                r.table,
                r.key,
                r.data,
                ...fields,
            ]);
        }
        // A multi-value INSERT per parameter page makes a small Parquet file
        // per page. One native appender streams the whole batch in this txn.
        yield* Effect.tryPromise({
            try: async () => {
                const target = prefix + "_" + (layout ? "object_" + nameHash(table) : "rows");
                const appender = await connection.createAppender(target, "main", database);
                try {
                    for (const r of batch) {
                        appender.appendVarchar(table);
                        appender.appendVarchar(r.key);
                        appender.appendVarchar(r.data);
                        const values = project(r);
                        for (const [i, c] of columns.entries()) {
                            const v = values[i];
                            if (v == null) appender.appendNull();
                            else
                                switch (c.type) {
                                    case "VARCHAR":
                                        appender.appendVarchar(v as string);
                                        break;
                                    case "BOOLEAN":
                                        appender.appendBoolean(v as boolean);
                                        break;
                                    case "BIGINT":
                                        appender.appendBigInt(BigInt(v as number));
                                        break;
                                    case "DOUBLE":
                                        appender.appendDouble(v as number);
                                        break;
                                }
                        }
                        appender.endRow();
                    }
                } finally {
                    appender.closeSync();
                }
            },
            catch: (cause) => storageError("sql", "duckdb.append", cause),
        }).pipe(Effect.uninterruptible);
    });
    const readEntries = (table: string, index: string, range: Range, count: boolean) => {
        const params: (string | number)[] = [table, index];
        const desc = range.direction === "desc";
        const order = desc ? " DESC" : " ASC",
            cmp = desc ? "<" : ">";
        const clauses = [
            "SELECT " +
                (count ? "count(*) AS n" : "sort_value,row_key") +
                " FROM " +
                entries +
                " WHERE table_name=? AND index_name=?",
        ];
        if (range.lower !== undefined) {
            clauses.push("AND sort_value " + (range.lowerOpen ? ">" : ">=") + " ?");
            params.push(range.lower);
        }
        if (range.upper !== undefined) {
            clauses.push("AND sort_value " + (range.upperOpen ? "<" : "<=") + " ?");
            params.push(range.upper);
        }
        if (range.after) {
            clauses.push("AND (sort_value " + cmp + " ? OR (sort_value=? AND row_key " + cmp + " ?))");
            params.push(range.after.value, range.after.value, range.after.key);
        }
        if (!count) {
            clauses.push("ORDER BY sort_value" + order + ",row_key" + order);
            if (range.limit !== undefined) {
                clauses.push("LIMIT ?");
                params.push(range.limit);
            }
        }
        return sql(clauses.join(" "), params);
    };
    const putIndex = Effect.fnUntraced(function* (index: StoredIndex) {
        yield* run("DELETE FROM " + definitions + " WHERE table_name=? AND index_name=?", [
            index.table,
            index.name,
        ]);
        yield* run("INSERT INTO " + definitions + " VALUES (?,?,?)", [
            index.table,
            index.name,
            encodeValue(index),
        ]);
    });
    const tx: DriverTransaction = {
        // A columnar scan can skip row groups without materializing a second
        // copy of every value in an ordered index. Explicit indexes still win.
        indexStrategy: (table, index, automatic) => {
            const layout = layouts.get(table);
            if (!layout || index.unique || index.multiEntry || index.size) return "portable";
            if (paths(layout).some((p) => p.logical === index.name)) return "native";
            if (!automatic) return "portable";
            return property(layout, index.field.path) ? "native" : "skip";
        },
        query: (table, indexes, query, use) => {
            const statement = scan(layouts.get(table.name), query);
            return statement
                ? sql(statement.sql, statement.params).pipe(
                      Effect.map((records) => ({
                          rows: records.map((r) => row(table.name, r)),
                          complete: true,
                      }))
                  )
                : queryRows(tx, table, indexes, query, use);
        },
        clear: (table) =>
            Effect.gen(function* () {
                yield* run("DELETE FROM " + entries + " WHERE table_name=?", [table]);
                yield* run("DELETE FROM " + relation(table) + " WHERE table_name=?", [table]);
            }),
        get: (table, key) =>
            sql("SELECT row_key,data FROM " + relation(table) + " WHERE table_name=? AND row_key=?", [
                table,
                key,
            ]).pipe(Effect.map((rs) => rs[0] && row(table, rs[0]))),
        getMany: (table, keys) =>
            Effect.gen(function* () {
                const map = new Map<string, StoredRow>();
                for (const chunk of Arr.chunksOf(keys, 512)) {
                    const found = yield* sql(
                        "SELECT row_key,data FROM " +
                            relation(table) +
                            " WHERE table_name=? AND row_key IN (" +
                            marks(chunk.length) +
                            ")",
                        [table, ...chunk]
                    );
                    for (const r of found) map.set(String(r.row_key), row(table, r));
                }
                return keys.map((k) => map.get(k));
            }),
        rows: (table) => page(table),
        rowPage: page,
        scanRows: (table) =>
            Stream.paginate(undefined as string | undefined, (after) =>
                page(table, { after, limit: INDEX_BACKFILL_BATCH_SIZE }).pipe(
                    Effect.map(
                        (rs) =>
                            [
                                rs,
                                rs.length === INDEX_BACKFILL_BATCH_SIZE
                                    ? Option.some(rs.at(-1)!.key)
                                    : Option.none(),
                            ] as const
                    )
                )
            ),
        put: (r) => write(r.table, [r]),
        // The public batch has one logical table and distinct keys.
        putMany: (batch) => (batch.length ? write(batch[0]!.table, batch) : Effect.void),
        delete: (table, key) => remove(table, [key]),
        deleteMany: (table, keys) =>
            Effect.gen(function* () {
                yield* remove(table, keys);
                for (const chunk of Arr.chunksOf(keys, 512))
                    yield* run(
                        "DELETE FROM " +
                            entries +
                            " WHERE table_name=? AND row_key IN (" +
                            marks(chunk.length) +
                            ")",
                        [table, ...chunk]
                    );
            }),
        indexes: (table) =>
            sql("SELECT data FROM " + definitions + " WHERE table_name=? ORDER BY index_name", [table]).pipe(
                Effect.map((rs) => rs.map((r) => decodeValue(String(r.data))))
            ),
        putIndex,
        replaceDefinition: putIndex,
        deleteIndex: (table, index) =>
            Effect.gen(function* () {
                yield* run("DELETE FROM " + definitions + " WHERE table_name=? AND index_name=?", [
                    table,
                    index,
                ]);
                yield* tx.deleteEntries(table, index);
                yield* tx.deleteEntries(table, caseInsensitiveIndex(index));
            }),
        countEntries: (table, index, range = {}) =>
            readEntries(table, index, range, true).pipe(Effect.map((rs) => Number(rs[0]!.n))),
        entries: (table, index, range = {}) =>
            readEntries(table, index, range, false).pipe(
                Effect.map((rs) =>
                    rs.map((r) => ({ table, index, value: String(r.sort_value), key: String(r.row_key) }))
                )
            ),
        putEntry: ({ table, index, value, key }) =>
            run(
                "INSERT INTO " +
                    entries +
                    " SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM " +
                    entries +
                    " WHERE table_name=? AND index_name=? AND sort_value=? AND row_key=?)",
                [table, index, value, key, table, index, value, key]
            ),
        deleteEntries: (table, index, key) =>
            run(
                "DELETE FROM " +
                    entries +
                    " WHERE table_name=? AND index_name=?" +
                    (key === undefined ? "" : " AND row_key=?"),
                key === undefined ? [table, index] : [table, index, key]
            ),
        prepareColumns: (plan) =>
            Effect.gen(function* () {
                const table = plan.table;
                const old = layouts.get(table);
                const next = describe(name, plan);
                if (old && encodeValue(old.plan) === encodeValue(plan)) return;
                const source = old?.relation ?? rows;
                // Keep a stable relation across logical renames. Rebuild on actual
                // column changes and when promoting a table initially stored generically.
                const fields = (l: Layout) => l.columns.map((c) => ", " + c.column + " " + c.type).join("");
                const rebuild =
                    !old ||
                    fields(old) !== fields(next) ||
                    old.columns.some((c, i) => c.storedAs !== next.columns[i]?.storedAs);
                if (rebuild) {
                    const staging = old ? name("staging_" + nameHash(table)) : source;
                    if (old) {
                        yield* run(
                            "CREATE TABLE " + staging + " AS SELECT table_name,row_key,data FROM " + source
                        );
                        yield* run("DROP TABLE " + source);
                    }
                    yield* run(
                        "CREATE TABLE " +
                            next.relation +
                            " (table_name VARCHAR,row_key VARCHAR,data VARCHAR" +
                            fields(next) +
                            ")"
                    );
                    let after: string | undefined;
                    for (;;) {
                        const batch = yield* page(
                            table,
                            { after, limit: INDEX_BACKFILL_BATCH_SIZE },
                            staging
                        );
                        if (!batch.length) break;
                        yield* write(table, batch, next, false);
                        after = batch.at(-1)!.key;
                    }
                    if (old) yield* run("DROP TABLE " + staging);
                    else yield* run("DELETE FROM " + rows + " WHERE table_name=?", [table]);
                }
                const previous = !rebuild && old ? paths(old) : [];
                const desired = paths(next);
                if (lake) {
                    if (previous[0]?.keys !== desired[0]?.keys) {
                        const clause = desired[0]
                            ? " SET SORTED BY (" + desired[0].keys + ")"
                            : " RESET SORTED BY";
                        yield* run("ALTER TABLE " + next.relation + clause);
                    }
                } else {
                    const same = (p: (typeof previous)[number]) => (q: (typeof previous)[number]) =>
                        q.suffix === p.suffix && q.keys === p.keys;
                    for (const path of previous)
                        if (!desired.some(same(path)))
                            yield* run("DROP INDEX IF EXISTS " + name(path.suffix));
                    for (const path of desired)
                        if (!previous.some(same(path)))
                            yield* run(
                                "CREATE INDEX " +
                                    quote(prefix + "_" + path.suffix) +
                                    " ON " +
                                    next.relation +
                                    " (" +
                                    path.keys +
                                    ")"
                            );
                }
                yield* run("DELETE FROM " + name("layouts") + " WHERE table_name=?", [table]);
                yield* run("INSERT INTO " + name("layouts") + " VALUES (?,?)", [table, encodeValue(plan)]);
                layouts.set(table, next);
            }),
        dropColumns: (table) =>
            Effect.gen(function* () {
                const old = layouts.get(table);
                if (!old) return;
                yield* run("DROP TABLE " + old.relation);
                yield* run("DELETE FROM " + name("layouts") + " WHERE table_name=?", [table]);
                layouts.delete(table);
            }),
        aggregate: (table, _indexes, query) => aggregate(sql, layouts.get(table.name), query),
    };
    return tx;
}

function property(layout: Layout | undefined, path: readonly string[]) {
    return path.length === 1 ? layout?.columns.find((c) => !c.optional && c.name === path[0]) : undefined;
}
function nativeColumn(layout: Layout, path: readonly string[]) {
    const prop = property(layout, path);
    if (!prop) throw new UnsupportedSql("Requires portable evaluation.");
    return prop;
}
function scalar(layout: Layout, e: Expression) {
    return e.kind === "getAt" &&
        e.value.source.kind === "localReference" &&
        e.value.source.value.name === rowBinding
        ? property(layout, e.value.path)
        : undefined;
}
// Only compare like types. DuckDB will otherwise coerce strings to numbers,
// conflate null and missing, or order UTF-8 differently from a JS string.
function predicate(layout: Layout, e: Expression): boolean {
    switch (e.kind) {
        case "literal":
            return typeof e.value.value === "boolean";
        case "and":
        case "or":
            return e.value.expressions.every((child) => predicate(layout, child));
        case "not":
            return predicate(layout, e.value.expression);
        case "in":
        case "eq":
        case "ne":
        case "lt":
        case "lte":
        case "gt":
        case "gte": {
            const left = scalar(layout, e.value.left);
            if (!left) return false;
            if (left.type === "VARCHAR" && !["eq", "ne", "in"].includes(e.kind)) return false;
            const right = e.value.right;
            if (right.kind !== "literal") return e.kind !== "in" && left.type === scalar(layout, right)?.type;
            const same = (v: unknown) =>
                left.type === "VARCHAR"
                    ? typeof v === "string"
                    : left.type === "BOOLEAN"
                      ? typeof v === "boolean"
                      : typeof v === "number" && Number.isFinite(v);
            return e.kind === "in"
                ? Array.isArray(right.value.value) && right.value.value.every(same)
                : same(right.value.value);
        }
        default:
            return false;
    }
}
function scan(layout: Layout | undefined, query: Query) {
    if (
        !layout ||
        query.after ||
        (!query.where && !query.orderBy?.length) ||
        (query.where && !predicate(layout, query.where))
    )
        return;
    const key: string[] = [],
        data: string[] = [];
    try {
        for (const order of query.orderBy ?? [])
            if (nativeColumn(layout, order.field.path).type === "VARCHAR") return;
        return compileSubset(
            duckdb,
            {
                relation: layout.relation,
                column: (path) =>
                    path === key ? "row_key" : path === data ? "data" : nativeColumn(layout, path).column,
            },
            query,
            {
                columns: [
                    { name: "row_key", path: key },
                    { name: "data", path: data },
                ],
                primaryKey: key,
            }
        );
    } catch (error) {
        if (error instanceof UnsupportedSql) return;
        throw error;
    }
}
function aggregate(sql: Sql, layout: Layout | undefined, query: AggregateQuery) {
    if (!layout || (query.where && !predicate(layout, query.where))) return Effect.succeed(undefined);
    for (const { expression: e } of query.measures) {
        switch (e.kind) {
            case "count":
            case "sum":
            case "avg":
            case "min":
            case "max":
            case "percentile": {
                if (e.value.where && !predicate(layout, e.value.where)) return Effect.succeed(undefined);
                if (e.value.expression) {
                    const prop = scalar(layout, e.value.expression);
                    if (!prop || (e.kind !== "count" && (prop.type === "VARCHAR" || prop.type === "BOOLEAN")))
                        return Effect.succeed(undefined);
                }
                break;
            }
            default:
                return Effect.succeed(undefined);
        }
    }
    const column = (path: readonly string[]) => nativeColumn(layout, path).column;
    try {
        // Avoid case-insensitive identifier folding or collisions in provider
        // result maps. Restore the exact query aliases only after execution.
        const fields = [...query.keys, ...query.measures];
        const compiled = compileAggregate(
            duckdb,
            { relation: layout.relation, column },
            {
                ...query,
                keys: query.keys.map((k, i) => ({ ...k, name: "f" + i })),
                measures: query.measures.map((m, i) => ({ ...m, name: "f" + (i + query.keys.length) })),
            }
        );
        return sql(compiled.sql, compiled.params).pipe(
            Effect.map((rs) => ({
                rows: rs.map((r) =>
                    Object.fromEntries(
                        fields.map(({ name }, i) => {
                            const value = r["f" + i];
                            return [name, typeof value === "bigint" ? Number(value) : (value ?? undefined)];
                        })
                    )
                ),
                approximate: false,
                truncated: false,
            }))
        );
    } catch (error) {
        if (error instanceof UnsupportedSql) return Effect.succeed(undefined);
        return Effect.fail(storageError("sql", "duckdb.aggregate", error));
    }
}

/** Single-writer Tables for an attached DuckDB or DuckLake database. This
 * implementation never relies on primary-key enforcement, upsert or RETURNING.
 * One writer must own the prefix. Other processes may read lake snapshots. */
export const makeDuckDbTables = Effect.fnUntraced(function* ({
    connection,
    database,
    prefix = "party_tables",
}: DuckDbTablesOptions): Effect.fn.Return<TablesService, OntologyStorageError> {
    if (
        !/^[a-z][a-z0-9_]{0,39}$/.test(prefix) ||
        (database !== undefined && (!database || database.includes("\0")))
    )
        return yield* Effect.fail(configurationError("duckdb", "Invalid database or prefix."));
    const qualifier = database === undefined ? "" : quote(database) + ".";
    const name = (suffix: string) => qualifier + "main." + quote(prefix + "_" + suffix);
    const sql: Sql = (statement, params = []) =>
        Effect.tryPromise({
            try: async () =>
                (
                    await connection.runAndReadAll(statement, params as DuckDBValue[])
                ).getRowObjectsJS() as Record<string, unknown>[],
            catch: (cause) => storageError("sql", "duckdb.statement", cause),
        }).pipe(Effect.uninterruptible);
    const lock = locks.get(connection) ?? Semaphore.makeUnsafe(1);
    locks.set(connection, lock);
    const transaction = <A, E, R>(body: Effect.Effect<A, E, R>) =>
        lock.withPermits(1)(
            Effect.uninterruptibleMask((restore) =>
                Effect.gen(function* () {
                    yield* sql("BEGIN TRANSACTION");
                    const exit = yield* Effect.exit(restore(body));
                    if (Exit.isFailure(exit)) {
                        yield* sql("ROLLBACK");
                        return yield* Effect.failCause(exit.cause);
                    }
                    yield* sql("COMMIT").pipe(Effect.onError(() => Effect.ignore(sql("ROLLBACK"))));
                    return exit.value;
                })
            )
        );
    const catalog = yield* transaction(
        Effect.gen(function* () {
            const [target] = yield* sql(
                "SELECT database_name, type FROM duckdb_databases() WHERE lower(database_name)=lower(" +
                    (database === undefined ? "current_database()" : "?") +
                    ")",
                database === undefined ? [] : [database]
            );
            if (!target || !["duckdb", "ducklake"].includes(String(target.type)))
                return yield* Effect.fail(
                    configurationError("duckdb", "Expected an attached DuckDB or DuckLake catalog.")
                );
            for (const [table, columns] of [
                ["rows", "row_key VARCHAR,data VARCHAR"],
                ["definitions", "index_name VARCHAR,data VARCHAR"],
                ["entries", "index_name VARCHAR,sort_value VARCHAR,row_key VARCHAR"],
                ["layouts", "data VARCHAR"],
            ] as const)
                yield* sql(
                    "CREATE TABLE IF NOT EXISTS " + name(table) + " (table_name VARCHAR," + columns + ")"
                );
            return {
                connection,
                database: String(target.database_name),
                prefix,
                lake: target.type === "ducklake",
            };
        })
    );
    return makeTables({
        transaction: (_mode, body) =>
            transaction(
                Effect.gen(function* () {
                    const layouts = new Map<string, Layout>();
                    for (const record of yield* sql("SELECT table_name,data FROM " + name("layouts"))) {
                        const plan = yield* Effect.try({
                            try: () => decodeValue(String(record.data)) as ColumnLayout,
                            catch: (cause) => storageError("sql", "duckdb.layout", cause),
                        });
                        if (plan.table !== record.table_name)
                            return yield* Effect.fail(configurationError("duckdb", "Invalid table layout."));
                        layouts.set(plan.table, describe(name, plan));
                    }
                    return yield* body(driver(sql, name, layouts, catalog));
                })
            ),
    });
});
