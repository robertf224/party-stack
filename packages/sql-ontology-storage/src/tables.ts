import {
    makeTables,
    digestBytesSync,
    queryError,
    INDEX_BACKFILL_BATCH_SIZE,
    configurationError,
    storageError,
    transactionError,
    indexError,
    caseInsensitiveIndex,
    type DriverTransaction,
    type IndexUpdate,
    type Entry,
    type Range,
    type StoredRow,
    type StoredIndex,
} from "@party-stack/ontology-storage/driver";
import { Tables, OntologyStorageError, UniqueConstraint } from "@party-stack/ontology-storage/tables";
import { Array as Arr, Effect, Layer, Option, Stream } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { isSqlError } from "effect/sql/SqlError";
import { compileAggregate } from "./aggregate.js";
import { columnCodecs, columnRecord, columnStore } from "./columnStore.js";
import {
    arrayIndexExpression,
    compileQuery,
    compileGroupedQuery,
    indexExpression,
    keyExpression,
    literal,
    presentExpression,
    projectionKey,
} from "./compiler.js";
import * as Postgres from "./postgres.js";
import { compileProjection } from "./projection.js";
import { compileSemijoin } from "./semijoin.js";
import { sqliteMembership } from "./sqliteMembership.js";

/** Bound parameters in one batched statement, unless `maxParameters` says the engine takes more.
 * Some hosted SQLite engines allow only a hundred. */
const DEFAULT_MAX_PARAMETERS = 96;

/** SQLite and PostgreSQL, through any Effect SqlClient driver for those dialects.
 * PostgreSQL transaction callbacks must be replay-safe: serialization/deadlock
 * aborts retry the entire callback, with external IO staged before the boundary. */
export const make = Effect.fnUntraced(function* (
    options: {
        readonly prefix?: string;
        /** Logical address inside a shared physical prefix. All handles on
         * that prefix must use the shared layout, including the first. */
        readonly instance?: string;
        /**
         * The most bound parameters one statement may carry. Batched writes and reads are cut to
         * fit: a row takes four in an insert, so the default of 96 writes 24 rows a statement.
         * SQLite itself allows 32,766 (999 before 3.32), and where every statement crosses a
         * native bridge, as on a phone, a higher limit means proportionally fewer calls.
         */
        readonly maxParameters?: number;
    } = {}
) {
    const BATCH_PARAMETERS = options.maxParameters ?? DEFAULT_MAX_PARAMETERS;
    if (!Number.isSafeInteger(BATCH_PARAMETERS) || BATCH_PARAMETERS < 8)
        return yield* Effect.fail(
            configurationError("maxParameters", "The parameter limit must be an integer of at least 8.")
        );
    const KEYS_PER_READ = options.maxParameters === undefined ? 400 : BATCH_PARAMETERS - 1;
    const original = yield* SqlClient.SqlClient;
    const sql = original.withoutTransforms();
    const dialect = sql.onDialectOrElse({
        sqlite: () => "sqlite" as const,
        pg: () => "pg" as const,
        orElse: () => "unsupported" as const,
    });
    if (dialect === "unsupported")
        return yield* Effect.fail(
            configurationError("dialect", "Tables currently supports SQLite and PostgreSQL.")
        );
    const prefix = options.prefix ?? "party_tables";
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(prefix))
        return yield* Effect.fail(
            configurationError(
                "prefix",
                "SQL prefixes must be 1-40 lowercase ASCII letters, digits or underscores, starting with a letter."
            )
        );
    const shared = options.instance !== undefined;
    const rows = `${prefix}_rows`,
        definitions = `${prefix}_definitions`;
    // Binary collation is part of the portable index/key encoding contract.
    const text = dialect === "pg" ? 'TEXT COLLATE "C"' : "TEXT COLLATE BINARY";
    const q = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;
    const run = <A>(statement: Effect.Effect<A, unknown>) =>
        statement.pipe(
            Effect.mapError((cause) =>
                storageError("sql", "sql", cause, isSqlError(cause) && cause.isRetryable)
            )
        );
    const nativePrefix = `${prefix.slice(0, 20)}_i_`;
    // SQLite evaluates every index of a table on each write, and every logical table shares the
    // rows table, so an index per logical table made each write (and each statement prepare) cost
    // grow with the number of tables: with a large Ontology's ~1.2k object types, ~15 ms per row.
    // SQLite instead keeps one index per projection key, shared by every logical table with an
    // index of that name and partial on the key being present (`presentExpression`). Rows are
    // keyed by table first, so each table still reads only its own entries. Uniqueness is probed
    // by the shared write path (`nativeUnique: false`), which SQLite's single writer keeps exact.
    // PostgreSQL keeps one partial index per logical table.
    const sharedIndex = (key: string) => `${nativePrefix}${key}`;
    const createSharedIndex = (key: string) => {
        const expression = keyExpression(dialect, key);
        return run(
            sql.unsafe(
                `CREATE INDEX IF NOT EXISTS ${q(sharedIndex(key))} ON ${q(rows)} (table_name, ${expression}, row_key) WHERE ${presentExpression(expression)}`
            )
        );
    };
    const isSharedIndex = (name: string) =>
        name.startsWith(nativePrefix) && name.slice(nativePrefix.length).startsWith("x");
    // putIndex gives native indexes random names. Find a logical index's native
    // indexes by the projection keys they cover and their partial-index table.
    const nativeIndexes = Effect.fnUntraced(function* (
        table: string,
        keys: readonly string[],
        target = rows
    ) {
        if (dialect === "sqlite") {
            // SQLite keeps CREATE INDEX text verbatim from the index name onward.
            const predicate = `WHERE table_name=${literal(dialect, table)}`;
            const candidates = yield* run(
                sql<{
                    name: string;
                    sql: string | null;
                }>`SELECT name,sql FROM sqlite_master WHERE type='index' AND tbl_name=${target}`
            );
            return candidates.flatMap(({ name, sql: statement }) =>
                name.startsWith(nativePrefix) &&
                !isSharedIndex(name) &&
                statement?.endsWith(predicate) &&
                keys.some((key) => statement.includes(`'$.${key}'`))
                    ? [q(name)]
                    : []
            );
        }
        const candidates = yield* run(
            sql<{
                namespace: string;
                name: string;
                expressions: string;
                predicate: string;
            }>`SELECT n.nspname AS namespace,c.relname AS name,pg_get_expr(i.indexprs,i.indrelid) AS expressions,pg_get_expr(i.indpred,i.indrelid) AS predicate FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE i.indrelid=to_regclass(${target}) AND i.indexprs IS NOT NULL AND i.indpred IS NOT NULL`
        );
        const matches: string[] = [];
        for (const { namespace, name, expressions, predicate } of candidates) {
            if (!name.startsWith(nativePrefix) || !keys.some((key) => expressions.includes(`'${key}'`)))
                continue;
            // PostgreSQL evaluates its own deparsed predicate; no literal-escaping comparison.
            const applies = yield* run(
                sql.unsafe(
                    `SELECT 1 AS applies FROM (SELECT CAST($1 AS TEXT) COLLATE "C" AS table_name) AS candidate WHERE ${predicate}`,
                    [table]
                )
            );
            if (applies.length) matches.push(`${q(namespace)}.${q(name)}`);
        }
        return matches;
    });
    const initialize = Effect.gen(function* () {
        // Two workers can discover the first instances together. PostgreSQL's
        // IF NOT EXISTS does not serialize concurrent catalog entries.
        if (shared && dialect === "pg")
            yield* run(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"tables:" + prefix},0))`);
        yield* run(
            sql.unsafe(
                `CREATE TABLE IF NOT EXISTS ${q(rows)} (table_name ${text} NOT NULL, row_key ${text} NOT NULL, data TEXT NOT NULL, projection ${dialect === "pg" ? "JSONB" : "TEXT"} NOT NULL, PRIMARY KEY (table_name, row_key))`
            )
        );
        yield* run(
            sql.unsafe(
                `CREATE TABLE IF NOT EXISTS ${q(definitions)} (table_name ${text} NOT NULL, index_name ${text} NOT NULL, data TEXT NOT NULL, PRIMARY KEY (table_name,index_name))`
            )
        );
    });
    if (shared && dialect === "pg")
        yield* sql
            .withTransaction(initialize)
            .pipe(
                Effect.mapError((cause) =>
                    isSqlError(cause) ? storageError("sql", "initialize", cause, cause.isRetryable) : cause
                )
            );
    else yield* initialize;
    const lists = dialect === "sqlite" ? sqliteMembership(sql, prefix) : undefined;
    if (lists) yield* run(lists.upgrade);
    if (!shared && dialect === "sqlite") {
        // Storage written by an older version has an index per logical table. Replace them with
        // the shared ones once; the projections they index are unchanged.
        const legacy = (yield* run(
            sql<{
                name: string;
                sql: string | null;
            }>`SELECT name,sql FROM sqlite_master WHERE type='index' AND tbl_name=${rows}`
        )).filter(
            ({ name, sql: statement }) => name.startsWith(nativePrefix) && !isSharedIndex(name) && statement
        );
        if (legacy.length)
            yield* sql
                .withTransaction(
                    Effect.gen(function* () {
                        const keys = new Set(
                            legacy.flatMap(({ sql: statement }) => {
                                const key = /'\$\.(x[0-9a-f]*)'/.exec(statement!)?.[1];
                                return key ? [key] : [];
                            })
                        );
                        for (const key of keys) yield* createSharedIndex(key);
                        for (const { name } of legacy)
                            yield* run(sql.unsafe(`DROP INDEX IF EXISTS ${q(name)}`));
                    })
                )
                .pipe(
                    Effect.mapError((cause) =>
                        isSqlError(cause) ? storageError("sql", "sql", cause, cause.isRetryable) : cause
                    )
                );
    }
    const compileLayout = columnCodecs(prefix, dialect);
    return makeTables({
        instance: options.instance,
        transaction: (mode, body) =>
            Postgres.retryTransactions(dialect === "pg", (noteFailure) =>
                Effect.suspend(() => {
                    const coordination =
                        dialect === "pg"
                            ? Postgres.coordination(sql, prefix, mode === "readwrite")
                            : undefined;
                    const coordinate = <A>(
                        lock: Effect.Effect<void, unknown> | undefined,
                        effect: Effect.Effect<A, OntologyStorageError>
                    ) =>
                        lock
                            ? Effect.andThen(
                                  lock.pipe(
                                      Effect.mapError((cause) => {
                                          noteFailure(cause);
                                          const error = storageError(
                                              "sql",
                                              "coordination",
                                              cause,
                                              isSqlError(cause) && cause.isRetryable
                                          );
                                          failed ??= error;
                                          return error;
                                      })
                                  ),
                                  effect
                              )
                            : effect;
                    let active = false;
                    let failed: OntologyStorageError | undefined;
                    const check = <A>(effect: Effect.Effect<A, OntologyStorageError>) =>
                        Effect.suspend(() =>
                            active
                                ? effect.pipe(
                                      Effect.tapError((error) =>
                                          Effect.sync(() => {
                                              failed ??= error;
                                              noteFailure(error);
                                          })
                                      )
                                  )
                                : Effect.fail(transactionError("Closed", "Transaction is closed"))
                        );
                    const write = <A>(effect: Effect.Effect<A, OntologyStorageError>) =>
                        check(
                            mode === "readwrite"
                                ? effect.pipe(
                                      Effect.tapError((error) =>
                                          Effect.sync(() => {
                                              failed ??= error;
                                              noteFailure(error);
                                          })
                                      )
                                  )
                                : Effect.fail(transactionError("ReadOnly", "Read-only transaction"))
                        );
                    const conditions = (table: string, index: string, range: Range) => {
                        const expr = sql.literal(indexExpression(dialect, index));
                        const parts = [
                            sql.literal(`table_name=${literal(dialect, table)}`),
                            sql`${expr} IS NOT NULL`,
                        ];
                        if (range.lower !== undefined)
                            parts.push(
                                range.lowerOpen
                                    ? sql`${expr} > ${range.lower}`
                                    : sql`${expr} >= ${range.lower}`
                            );
                        if (range.upper !== undefined)
                            parts.push(
                                range.upperOpen
                                    ? sql`${expr} < ${range.upper}`
                                    : sql`${expr} <= ${range.upper}`
                            );
                        if (range.after)
                            parts.push(
                                range.direction === "desc"
                                    ? sql`(${expr} < ${range.after.value} OR (${expr}=${range.after.value} AND row_key < ${range.after.key}))`
                                    : sql`(${expr} > ${range.after.value} OR (${expr}=${range.after.value} AND row_key > ${range.after.key}))`
                            );
                        return sql.and(parts);
                    };
                    // A row's index values, as the `projection` column stores them.
                    const projectionRecord = (row: Pick<StoredRow, "indexValues">) =>
                        Object.fromEntries(
                            Object.entries(row.indexValues ?? {}).map(([name, value]) => [
                                projectionKey(name),
                                value,
                            ])
                        );
                    const projection = (row: Pick<StoredRow, "indexValues">) =>
                        JSON.stringify(projectionRecord(row));
                    const columns = columnStore(
                        sql,
                        dialect,
                        prefix,
                        BATCH_PARAMETERS,
                        compileLayout,
                        shared
                    );
                    const target = (table: string) => sql(columns.physical(table));
                    const select = (table: string) => sql.literal(columns.select(table));
                    // An index per document defeats shared layouts. One physical
                    // access path per projection serves all its logical owners.
                    const projectIndex = Effect.fnUntraced(function* (
                        table: string,
                        target: string,
                        logical: string,
                        multi: boolean,
                        adding: boolean
                    ) {
                        if (multi && dialect !== "pg") return;
                        const key = digestBytesSync(
                            new TextEncoder().encode(JSON.stringify([target, logical, multi]))
                        ).slice(0, 32);
                        const name = nativePrefix + "x" + key;
                        if (!(yield* columns.claim(name, table, adding))) return;
                        if (!adding) {
                            // The last layout drop also drops its indexes.
                            yield* run(sql.unsafe(`DROP INDEX IF EXISTS ${q(name)}`));
                            return;
                        }
                        const expr = indexExpression(dialect, logical);
                        const path = multi
                            ? `USING GIN ((${arrayIndexExpression(dialect, logical)}))`
                            : `(table_name, ${expr}, row_key) WHERE ${presentExpression(expr)}`;
                        yield* run(sql.unsafe(`CREATE INDEX ${q(name)} ON ${q(target)} ${path}`));
                    });
                    const sharedProjections = Effect.fnUntraced(function* (
                        target: string,
                        index: StoredIndex,
                        adding: boolean
                    ) {
                        if (!index.field.path.length) return;
                        yield* projectIndex(index.table, target, index.name, !!index.multiEntry, adding);
                        if (!index.multiEntry && !index.size)
                            yield* projectIndex(
                                index.table,
                                target,
                                caseInsensitiveIndex(index.name),
                                false,
                                adding
                            );
                    });
                    const raw: DriverTransaction = {
                        prepareColumns: (spec) =>
                            write(
                                coordinate(
                                    coordination?.predicate(spec.table),
                                    Effect.gen(function* () {
                                        const moved = yield* columns.prepare(spec);
                                        if (!moved) return;
                                        // Existing generic indexes moved with their projections.
                                        // Install their physical constraints on the new relation.
                                        const indexes = (yield* raw.indexes(
                                            spec.table
                                        )) as readonly StoredIndex[];
                                        for (const index of indexes) {
                                            if (!index.field.path.length) continue;
                                            if (shared) yield* sharedProjections(moved, index, false);
                                            else
                                                for (const old of yield* nativeIndexes(
                                                    spec.table,
                                                    [index.name, caseInsensitiveIndex(index.name)].map(
                                                        projectionKey
                                                    )
                                                ))
                                                    yield* run(sql.unsafe(`DROP INDEX ${old}`));
                                            yield* raw.putIndex(index);
                                        }
                                    })
                                )
                            ),
                        dropColumns: (table) =>
                            write(
                                coordinate(
                                    coordination?.predicate(table),
                                    Effect.gen(function* () {
                                        if (shared) {
                                            const indexes = (yield* raw.indexes(
                                                table
                                            )) as readonly StoredIndex[];
                                            if (columns.layouts.has(table))
                                                for (const index of indexes)
                                                    yield* sharedProjections(
                                                        columns.physical(table),
                                                        index,
                                                        false
                                                    );
                                        }
                                        yield* columns.drop(table);
                                    })
                                )
                            ),
                        indexStrategy: (table, index) =>
                            columns.layouts.get(table)?.covers(index) ? "native" : "portable",
                        nativeIndexes: true,
                        nativeUnique: dialect !== "sqlite" && !shared,
                        insert: (row) =>
                            write(
                                coordinate(
                                    coordination?.point(row.table, row.key, true),
                                    columns.layouts.has(row.table)
                                        ? columns.write(
                                              columns.layouts.get(row.table)!,
                                              [{ ...row, projection: projection(row) }],
                                              true
                                          )
                                        : run(
                                              sql`INSERT INTO ${sql(rows)} (table_name,row_key,data,projection) VALUES (${row.table},${row.key},${row.data},${projection(row)}) ON CONFLICT DO NOTHING RETURNING row_key`
                                          ).pipe(Effect.map((result) => result.length > 0))
                                )
                            ),
                        ...(dialect === "pg"
                            ? {
                                  // A single parameter keeps even very wide models below
                                  // the statement limit. Stable ordering avoids conflicting
                                  // registration batches taking row locks in opposite orders.
                                  prepareSchemas: (stamps: readonly StoredIndex[]) =>
                                      write(
                                          run(
                                              sql`INSERT INTO ${sql(definitions)} (table_name,index_name,data)
                                          SELECT item->>'table',item->>'name',item::text
                                          FROM jsonb_array_elements(${JSON.stringify(stamps)}::jsonb) AS item
                                          ORDER BY item->>'table' COLLATE "C"
                                          ON CONFLICT (table_name,index_name) DO NOTHING`
                                          ).pipe(Effect.asVoid)
                                      ),
                                  allocateRevision: (stream: string, minimum: number) =>
                                      write(
                                          Postgres.allocateRevision(
                                              sql,
                                              prefix,
                                              stream,
                                              minimum,
                                              shared
                                          ).pipe(
                                              Effect.mapError((cause) =>
                                                  isSqlError(cause)
                                                      ? storageError(
                                                            "sql",
                                                            "revision",
                                                            cause,
                                                            cause.isRetryable
                                                        )
                                                      : cause
                                              )
                                          )
                                      ),
                              }
                            : {}),
                        clear: (table) =>
                            write(
                                coordinate(
                                    coordination?.predicate(table),
                                    Effect.andThen(
                                        columns.remove(table),
                                        run(sql`DELETE FROM ${target(table)} WHERE table_name=${table}`)
                                    ).pipe(Effect.asVoid)
                                )
                            ),
                        query: (table, indexes, query, useIndex) =>
                            check(
                                coordinate(
                                    coordination?.predicate(table.name),
                                    Effect.suspend(() => {
                                        const compiled = compileQuery(
                                            dialect,
                                            indexes,
                                            query,
                                            columns.layouts.get(table.name),
                                            0,
                                            useIndex,
                                            lists?.name
                                        );
                                        const selected =
                                            compiled.complete && table.columns
                                                ? columns.layouts.get(table.name)?.project(table.columns)
                                                : undefined;
                                        // Table/path literals are escaped and stable so the planner can
                                        // match the exact partial expression index created by ensureIndex.
                                        return run(
                                            sql.unsafe<{ row_key: string; data: string }>(
                                                `SELECT ${selected ?? columns.select(table.name)} FROM ${q(columns.physical(table.name))} WHERE table_name=${literal(dialect, table.name)} AND (${compiled.condition}) ORDER BY ${compiled.order}${compiled.pagination}`,
                                                compiled.params
                                            )
                                        ).pipe(
                                            Effect.map((result) => ({
                                                complete: compiled.complete,
                                                ...(compiled.batch === undefined
                                                    ? {}
                                                    : {
                                                          orderedBatch: {
                                                              exhausted: result.length < compiled.batch,
                                                          },
                                                      }),
                                                rows: result.map((row): StoredRow => ({
                                                    table: table.name,
                                                    key: row.row_key,
                                                    data: columns.data(table.name, row),
                                                })),
                                            }))
                                        );
                                    })
                                )
                            ),
                        projectRows: (table, indexes, query, fields, useIndex) =>
                            check(
                                coordinate(
                                    coordination?.predicate(table.name),
                                    Effect.suspend(() => {
                                        const plan = compileProjection(
                                            dialect,
                                            columns.layouts.get(table.name),
                                            indexes,
                                            query,
                                            fields,
                                            BATCH_PARAMETERS,
                                            useIndex
                                        );
                                        if (!plan) return Effect.succeed(undefined);
                                        return run(
                                            sql.unsafe<Record<string, unknown>>(plan.statement, plan.params)
                                        ).pipe(
                                            Effect.flatMap((rows) =>
                                                Effect.try({
                                                    try: () => plan.decode(rows),
                                                    catch: (cause) => queryError("query", cause),
                                                })
                                            )
                                        );
                                    })
                                )
                            ),
                        semijoin: (table, indexes, query, targets, useIndex) =>
                            check(
                                Effect.suspend(() => {
                                    const plan = compileSemijoin(
                                        dialect,
                                        columns.layouts.get(table.name),
                                        columns.layouts,
                                        indexes,
                                        query,
                                        targets,
                                        BATCH_PARAMETERS,
                                        useIndex
                                    );
                                    if (!plan) return Effect.succeed(undefined);
                                    const names = [
                                        ...new Set([table.name, ...targets.map((t) => t.table.name)]),
                                    ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
                                    return coordinate(
                                        coordination &&
                                            Effect.forEach(names, coordination.predicate, { discard: true }),
                                        run(
                                            sql.unsafe<{ row_key: string; data: string }>(
                                                plan.statement,
                                                plan.params
                                            )
                                        ).pipe(
                                            Effect.map((result) =>
                                                result.map((row): StoredRow => ({
                                                    table: table.name,
                                                    key: row.row_key,
                                                    data: columns.data(table.name, row),
                                                }))
                                            )
                                        )
                                    );
                                })
                            ),
                        aggregate: (table, indexes, query, useIndex) =>
                            check(
                                coordinate(
                                    coordination?.predicate(table.name),
                                    Effect.suspend(() => {
                                        const plan = compileAggregate(
                                            dialect,
                                            indexes,
                                            query,
                                            columns.layouts.get(table.name),
                                            BATCH_PARAMETERS,
                                            useIndex
                                        );
                                        if (!plan) return Effect.succeed(undefined);
                                        return run(
                                            sql.unsafe<Record<string, unknown>>(plan.statement, plan.params)
                                        ).pipe(Effect.map(plan.decode));
                                    })
                                )
                            ),
                        queryGrouped: (table, indexes, partition, query, useIndex) =>
                            check(
                                coordinate(
                                    coordination?.predicate(table.name),
                                    Effect.suspend(() => {
                                        const compiled = compileGroupedQuery(
                                            dialect,
                                            indexes,
                                            partition,
                                            query,
                                            columns.layouts.get(table.name),
                                            useIndex,
                                            lists?.name
                                        );
                                        if (!compiled) return Effect.succeed(undefined);
                                        return run(
                                            sql.unsafe<{ row_key: string; data: string }>(
                                                `SELECT ${columns.select(table.name)} FROM (SELECT ${columns.select(table.name)},ROW_NUMBER() OVER (PARTITION BY ${compiled.partition} ORDER BY ${compiled.order}) AS row_rank FROM ${q(columns.physical(table.name))} WHERE table_name=${literal(dialect, table.name)} AND (${compiled.condition})) AS ranked WHERE ${compiled.window} ORDER BY row_key ASC`,
                                                compiled.params
                                            )
                                        ).pipe(
                                            Effect.map((result) =>
                                                result.map((row): StoredRow => ({
                                                    table: table.name,
                                                    key: row.row_key,
                                                    data: columns.data(table.name, row),
                                                }))
                                            )
                                        );
                                    })
                                )
                            ),
                        getMany: (table: string, keys: readonly string[]) =>
                            check(
                                coordinate(
                                    coordination?.points(table, keys),
                                    Effect.gen(function* () {
                                        const found = new Map<string, string>();
                                        for (let offset = 0; offset < keys.length; offset += KEYS_PER_READ) {
                                            const batch = [
                                                ...new Set(keys.slice(offset, offset + KEYS_PER_READ)),
                                            ];
                                            for (const row of yield* run(
                                                sql<{
                                                    row_key: string;
                                                    data: string;
                                                }>`SELECT ${select(table)} FROM ${target(table)} WHERE table_name=${table} AND row_key IN ${sql.in(batch)}`
                                            ))
                                                found.set(row.row_key, columns.data(table, row));
                                        }
                                        return keys.map((key): StoredRow | undefined => {
                                            const data = found.get(key);
                                            return data === undefined ? undefined : { table, key, data };
                                        });
                                    })
                                )
                            ),
                        get: (table, key, forUpdate) =>
                            check(
                                coordinate(
                                    coordination?.point(table, key, forUpdate),
                                    run(
                                        sql<{
                                            data: string;
                                            row_key: string;
                                        }>`SELECT ${select(table)} FROM ${target(table)} WHERE table_name=${table} AND row_key=${key}`
                                    ).pipe(
                                        Effect.map((result) =>
                                            result[0]
                                                ? { table, key, data: columns.data(table, result[0]) }
                                                : undefined
                                        )
                                    )
                                )
                            ),
                        lastKey: (table) =>
                            check(
                                coordinate(
                                    coordination?.predicate(table),
                                    run(
                                        sql<{
                                            row_key: string;
                                        }>`SELECT row_key FROM ${target(table)} WHERE table_name=${table} ORDER BY row_key DESC LIMIT 1`
                                    ).pipe(Effect.map((rows) => rows[0]?.row_key))
                                )
                            ),
                        keys: (table, options) =>
                            check(
                                coordinate(
                                    coordination?.predicate(table),
                                    run(
                                        sql<{
                                            row_key: string;
                                        }>`SELECT row_key FROM ${target(table)} WHERE table_name=${table} ${options.after === undefined ? sql.literal("") : sql`AND row_key>${options.after}`} ORDER BY row_key ${options.limit === undefined ? sql.literal("") : sql`LIMIT ${options.limit}`}`
                                    ).pipe(Effect.map((result) => result.map((row) => row.row_key)))
                                )
                            ),
                        // One aggregate per batch of tables, summed by the database. A statistic:
                        // it takes no coordination locks.
                        dataBytes: (tables) =>
                            check(
                                Effect.gen(function* () {
                                    const result = yield* columns.sizes(tables);
                                    const bytes = sql.literal(
                                        dialect === "pg"
                                            ? "sum(octet_length(data))"
                                            : "sum(length(CAST(data AS BLOB)))"
                                    );
                                    for (let offset = 0; offset < tables.length; offset += BATCH_PARAMETERS)
                                        for (const row of yield* run(
                                            sql<{
                                                table_name: string;
                                                bytes: number | string | null;
                                            }>`SELECT table_name, ${bytes} AS bytes FROM ${sql(rows)} WHERE table_name IN ${sql.in(tables.slice(offset, offset + BATCH_PARAMETERS))} GROUP BY table_name`
                                        ))
                                            result[row.table_name] = Number(row.bytes ?? 0);
                                    return result;
                                })
                            ),
                        rows: (table) =>
                            check(
                                coordinate(
                                    coordination?.predicate(table),
                                    run(
                                        sql<{
                                            row_key: string;
                                            data: string;
                                        }>`SELECT ${select(table)} FROM ${target(table)} WHERE table_name=${table} ORDER BY row_key`
                                    ).pipe(
                                        Effect.map((result): StoredRow[] =>
                                            result.map((row) => ({
                                                table,
                                                key: row.row_key,
                                                data: columns.data(table, row),
                                            }))
                                        )
                                    )
                                )
                            ),
                        scanRows: (table) =>
                            Stream.paginate(undefined as string | undefined, (after) => {
                                const where =
                                    after === undefined
                                        ? sql`table_name=${table}`
                                        : sql`table_name=${table} AND row_key>${after}`;
                                return check(
                                    coordinate(
                                        coordination?.predicate(table),
                                        run(
                                            sql<{
                                                row_key: string;
                                                data: string;
                                            }>`SELECT ${select(table)} FROM ${target(table)} WHERE ${where} ORDER BY row_key LIMIT ${INDEX_BACKFILL_BATCH_SIZE}`
                                        )
                                    ).pipe(
                                        Effect.map(
                                            (page) =>
                                                [
                                                    page.map((row): StoredRow => ({
                                                        table,
                                                        key: row.row_key,
                                                        data: columns.data(table, row),
                                                    })),
                                                    page.length === INDEX_BACKFILL_BATCH_SIZE
                                                        ? Option.some(page.at(-1)!.row_key)
                                                        : Option.none<string | undefined>(),
                                                ] as const
                                        )
                                    )
                                );
                            }),
                        // Merge each bounded scan page under the same predicate
                        // lock as the index build. A multi-entry projection is
                        // one complete array, even when it has no members.
                        backfill: (table: string, batch: readonly IndexUpdate[]) =>
                            write(
                                coordinate(
                                    coordination?.predicate(table),
                                    Effect.gen(function* () {
                                        if (dialect === "pg") {
                                            const patches = Object.fromEntries(
                                                batch.map((row) => [row.key, projectionRecord(row)])
                                            );
                                            yield* run(
                                                sql`UPDATE ${target(table)} AS dest SET projection=dest.projection || patch.value FROM jsonb_each(${JSON.stringify(patches)}::jsonb) AS patch WHERE dest.table_name=${table} AND dest.row_key=patch.key COLLATE "C"`
                                            );
                                            return;
                                        }
                                        // VALUES drives SQLite point lookups. Joining
                                        // json_each can rescan the table for each page.
                                        const size = Math.floor((BATCH_PARAMETERS - 1) / 2);
                                        for (let offset = 0; offset < batch.length; offset += size) {
                                            const pairs = batch
                                                .slice(offset, offset + size)
                                                .map((row) => sql`(${row.key},${projection(row)})`);
                                            yield* run(
                                                sql`UPDATE ${target(table)} AS dest SET projection=json_patch(dest.projection,patch.column2) FROM (VALUES ${sql.csv(pairs)}) AS patch WHERE dest.table_name=${table} AND dest.row_key=patch.column1`
                                            );
                                        }
                                    })
                                )
                            ),
                        ...(dialect === "sqlite"
                            ? {
                                  owners: (table: string, index: string, values: readonly string[]) =>
                                      check(
                                          Effect.gen(function* () {
                                              const expr = sql.literal(indexExpression(dialect, index));
                                              const found: Entry[] = [];
                                              for (
                                                  let offset = 0;
                                                  offset < values.length;
                                                  offset += BATCH_PARAMETERS
                                              )
                                                  for (const entry of yield* run(
                                                      sql<{
                                                          value_key: string;
                                                          row_key: string;
                                                      }>`SELECT ${expr} AS value_key,row_key FROM ${target(table)} WHERE ${sql.literal(`table_name=${literal(dialect, table)}`)} AND ${expr} IS NOT NULL AND ${expr} IN ${sql.in(values.slice(offset, offset + BATCH_PARAMETERS))}`
                                                  ))
                                                      found.push({
                                                          table,
                                                          index,
                                                          value: entry.value_key,
                                                          key: entry.row_key,
                                                      });
                                              return found;
                                          })
                                      ),
                              }
                            : {}),
                        putMany: (batch: readonly StoredRow[]) =>
                            write(
                                coordinate(
                                    batch[0] ? coordination?.predicate(batch[0].table) : undefined,
                                    Effect.gen(function* () {
                                        const layout = batch[0] && columns.layouts.get(batch[0].table);
                                        if (layout)
                                            return yield* Effect.asVoid(
                                                columns.write(
                                                    layout,
                                                    batch.map((row) => ({
                                                        ...row,
                                                        projection: projection(row),
                                                    }))
                                                )
                                            );
                                        // Four parameters a row.
                                        const size = Math.floor(BATCH_PARAMETERS / 4);
                                        for (let offset = 0; offset < batch.length; offset += size) {
                                            const chunk = batch.slice(offset, offset + size).map((row) => ({
                                                table_name: row.table,
                                                row_key: row.key,
                                                data: row.data,
                                                projection: projection(row),
                                            }));
                                            if (!Arr.isArrayNonEmpty(chunk)) continue;
                                            yield* run(
                                                sql`INSERT INTO ${sql(rows)} ${sql.insert(chunk)} ON CONFLICT (table_name,row_key) DO UPDATE SET data=excluded.data,projection=excluded.projection`
                                            );
                                        }
                                    })
                                )
                            ),
                        put: (row) =>
                            write(
                                coordinate(
                                    coordination?.point(row.table, row.key, true),
                                    columns.layouts.has(row.table)
                                        ? columns
                                              .write(columns.layouts.get(row.table)!, [
                                                  { ...row, projection: projection(row) },
                                              ])
                                              .pipe(Effect.asVoid)
                                        : run(
                                              sql`INSERT INTO ${sql(rows)} (table_name,row_key,data,projection) VALUES (${row.table},${row.key},${row.data},${projection(row)}) ON CONFLICT (table_name,row_key) DO UPDATE SET data=excluded.data,projection=excluded.projection`
                                          ).pipe(Effect.asVoid)
                                )
                            ),
                        delete: (table, key) =>
                            write(
                                coordinate(
                                    coordination?.point(table, key, true),
                                    Effect.andThen(
                                        columns.remove(table, key),
                                        run(
                                            sql`DELETE FROM ${target(table)} WHERE table_name=${table} AND row_key=${key}`
                                        )
                                    ).pipe(Effect.asVoid)
                                )
                            ),
                        deleteMany: (table, keys) =>
                            write(
                                coordinate(
                                    coordination?.predicate(table),
                                    Effect.gen(function* () {
                                        const size = BATCH_PARAMETERS - 1;
                                        for (let offset = 0; offset < keys.length; offset += size) {
                                            const group = keys.slice(offset, offset + size);
                                            yield* columns.remove(table, group);
                                            yield* run(
                                                sql`DELETE FROM ${target(table)} WHERE table_name=${table} AND row_key IN ${sql.in(group)}`
                                            );
                                        }
                                    })
                                )
                            ),
                        indexes: (table) =>
                            check(
                                coordinate(
                                    coordination?.definition(table),
                                    run(
                                        sql<{
                                            index_name: string;
                                            data: string;
                                        }>`SELECT index_name,data FROM ${sql(definitions)} WHERE table_name=${table}`
                                    ).pipe(
                                        Effect.flatMap((result) =>
                                            Effect.try({
                                                try: () => {
                                                    const metadata = result.find(
                                                        (row) => row.index_name === columnRecord
                                                    );
                                                    if (metadata) columns.describe(table, metadata.data);
                                                    return result
                                                        .filter((row) => row.index_name !== columnRecord)
                                                        .map((row): unknown => JSON.parse(row.data));
                                                },
                                                catch: (cause) =>
                                                    indexError("Invalid persisted index metadata", cause),
                                            })
                                        )
                                    )
                                )
                            ),
                        replaceDefinition: (index) =>
                            write(
                                coordinate(
                                    coordination?.predicate(index.table),
                                    run(
                                        sql`UPDATE ${sql(definitions)} SET data=${JSON.stringify(index)} WHERE table_name=${index.table} AND index_name=${index.name}`
                                    ).pipe(Effect.asVoid)
                                )
                            ),
                        putIndex: (index) =>
                            coordinate(
                                coordination?.predicate(index.table),
                                Effect.gen(function* () {
                                    if (index.unique && index.field.path.length) {
                                        // Native grouping checks the completed projection without a
                                        // JavaScript Set, before CREATE UNIQUE INDEX could abort PG.
                                        const expression = sql.literal(indexExpression(dialect, index.name));
                                        const duplicates = yield* check(
                                            run(
                                                sql<{
                                                    duplicate: number;
                                                }>`SELECT 1 AS duplicate FROM ${target(index.table)} WHERE table_name=${index.table} GROUP BY ${expression} HAVING COUNT(*) > 1 LIMIT 1`
                                            )
                                        );
                                        if (duplicates.length)
                                            return yield* new OntologyStorageError({
                                                operation: "unique",
                                                reason: new UniqueConstraint({
                                                    table: index.table,
                                                    index: index.name,
                                                    message: `Duplicate value for index ${index.name}`,
                                                }),
                                            });
                                    }
                                    yield* write(
                                        Effect.gen(function* () {
                                            if (
                                                lists &&
                                                index.multiEntry &&
                                                columns.physical(index.table) === rows
                                            )
                                                yield* run(lists.ensure(index.table));
                                            if (shared)
                                                yield* sharedProjections(
                                                    columns.physical(index.table),
                                                    index,
                                                    true
                                                );
                                            else if (index.field.path.length) {
                                                if (index.multiEntry && dialect === "pg") {
                                                    const name = `${nativePrefix}${crypto.randomUUID().replaceAll("-", "")}`;
                                                    yield* run(
                                                        sql.unsafe(
                                                            `CREATE INDEX ${q(name)} ON ${q(columns.physical(index.table))} USING GIN ((${arrayIndexExpression(dialect, index.name)})) WHERE table_name=${literal(dialect, index.table)}`
                                                        )
                                                    );
                                                }
                                                for (const variant of index.multiEntry
                                                    ? []
                                                    : index.size
                                                      ? [index.name]
                                                      : [index.name, caseInsensitiveIndex(index.name)]) {
                                                    if (
                                                        dialect === "sqlite" &&
                                                        !columns.layouts.has(index.table)
                                                    ) {
                                                        yield* createSharedIndex(projectionKey(variant));
                                                        continue;
                                                    }
                                                    const name = `${nativePrefix}${crypto.randomUUID().replaceAll("-", "")}`;
                                                    const expr = indexExpression(dialect, variant);
                                                    const unique = index.unique && variant === index.name;
                                                    yield* run(
                                                        sql.unsafe(
                                                            `CREATE ${unique ? "UNIQUE " : ""}INDEX ${q(name)} ON ${q(columns.physical(index.table))} (table_name, ${expr}${unique ? "" : ",row_key"}) WHERE table_name=${literal(dialect, index.table)}`
                                                        )
                                                    );
                                                }
                                            }
                                            yield* run(
                                                sql`INSERT INTO ${sql(definitions)} (table_name,index_name,data) VALUES (${index.table},${index.name},${JSON.stringify(index)}) ON CONFLICT (table_name,index_name) DO NOTHING`
                                            );
                                        })
                                    );
                                })
                            ),
                        deleteIndex: (table, name) =>
                            write(
                                coordinate(
                                    coordination?.predicate(table),
                                    Effect.gen(function* () {
                                        const keys = [name, caseInsensitiveIndex(name)].map(projectionKey);
                                        if (shared) {
                                            const indexes = (yield* raw.indexes(
                                                table
                                            )) as readonly StoredIndex[];
                                            const index = indexes.find((index) => index.name === name);
                                            if (index)
                                                yield* sharedProjections(
                                                    columns.physical(table),
                                                    index,
                                                    false
                                                );
                                        } else
                                            for (const index of yield* nativeIndexes(
                                                table,
                                                keys,
                                                columns.physical(table)
                                            ))
                                                yield* run(sql.unsafe(`DROP INDEX ${index}`));
                                        const projection =
                                            dialect === "sqlite"
                                                ? sql`json_remove(projection, ${`$.${keys[0]}`}, ${`$.${keys[1]}`})`
                                                : sql`projection - ${keys[0]}::text - ${keys[1]}::text`;
                                        yield* run(
                                            sql`UPDATE ${target(table)} SET projection=${projection} WHERE table_name=${table}`
                                        );
                                        yield* run(
                                            sql`DELETE FROM ${sql(definitions)} WHERE table_name=${table} AND index_name=${name}`
                                        );
                                        // A shared index goes with the last table that has an index of its name.
                                        if (!shared && dialect === "sqlite") {
                                            const remaining = yield* run(
                                                sql<{
                                                    one: number;
                                                }>`SELECT 1 AS one FROM ${sql(definitions)} WHERE index_name=${name} LIMIT 1`
                                            );
                                            if (!remaining.length)
                                                for (const key of keys)
                                                    yield* run(
                                                        sql.unsafe(
                                                            `DROP INDEX IF EXISTS ${q(sharedIndex(key))}`
                                                        )
                                                    );
                                        }
                                    })
                                )
                            ),
                        // Backfill projections before installing native indexes.
                        putEntry: (entry) =>
                            write(
                                coordinate(
                                    coordination?.predicate(entry.table),
                                    run(
                                        entry.multiEntry
                                            ? dialect === "sqlite"
                                                ? sql`UPDATE ${target(entry.table)} SET projection=json_insert(CASE WHEN json_type(projection, ${`$.${projectionKey(entry.index)}`}) IS NULL THEN json_set(projection, ${`$.${projectionKey(entry.index)}`}, json('[]')) ELSE projection END, ${`$.${projectionKey(entry.index)}[#]`}, ${entry.value}) WHERE table_name=${entry.table} AND row_key=${entry.key}`
                                                : sql`UPDATE ${target(entry.table)} SET projection=jsonb_set(projection, ARRAY[${projectionKey(entry.index)}]::text[], COALESCE(projection -> ${projectionKey(entry.index)}, '[]'::jsonb) || to_jsonb(${entry.value}::text)) WHERE table_name=${entry.table} AND row_key=${entry.key}`
                                            : dialect === "sqlite"
                                              ? sql`UPDATE ${target(entry.table)} SET projection=json_set(projection, ${`$.${projectionKey(entry.index)}`}, ${entry.value}) WHERE table_name=${entry.table} AND row_key=${entry.key}`
                                              : sql`UPDATE ${target(entry.table)} SET projection=jsonb_set(projection, ARRAY[${projectionKey(entry.index)}]::text[], to_jsonb(${entry.value}::text)) WHERE table_name=${entry.table} AND row_key=${entry.key}`
                                    ).pipe(Effect.asVoid)
                                )
                            ),
                        // Failed unpublished builds remove partial projections in native SQL.
                        deleteEntries: (table, index, key) => {
                            const where =
                                key === undefined
                                    ? sql`table_name=${table}`
                                    : sql`table_name=${table} AND row_key=${key}`;
                            const value =
                                dialect === "sqlite"
                                    ? sql`json_remove(projection, ${`$.${projectionKey(index)}`})`
                                    : sql`projection - ${projectionKey(index)}::text`;
                            return write(
                                coordinate(
                                    coordination?.predicate(table),
                                    run(
                                        sql`UPDATE ${target(table)} SET projection=${value} WHERE ${where}`
                                    ).pipe(Effect.asVoid)
                                )
                            );
                        },
                        countEntries: (table, index, range = {}) =>
                            check(
                                coordinate(
                                    coordination?.predicate(table),
                                    run(
                                        sql<{
                                            count: number | string;
                                        }>`SELECT COUNT(*) AS count FROM ${target(table)} WHERE ${conditions(table, index, range)}`
                                    ).pipe(Effect.map((result) => Number(result[0]!.count)))
                                )
                            ),
                        entries: (table, index, range = {}) =>
                            check(
                                coordinate(
                                    coordination?.predicate(table),
                                    run(
                                        sql<{
                                            value_key: string;
                                            row_key: string;
                                        }>`SELECT ${sql.literal(indexExpression(dialect, index))} AS value_key,row_key FROM ${target(table)} WHERE ${conditions(table, index, range)} ORDER BY ${sql.literal(range.direction === "desc" ? "value_key DESC,row_key DESC" : "value_key,row_key")} ${range.limit === undefined ? sql.literal("") : sql`LIMIT ${range.limit}`}`
                                    ).pipe(
                                        Effect.map((result) =>
                                            result.map((entry): Entry => ({
                                                table,
                                                index,
                                                value: entry.value_key,
                                                key: entry.row_key,
                                            }))
                                        )
                                    )
                                )
                            ),
                    };
                    return sql
                        .withTransaction(
                            Effect.gen(function* () {
                                if (dialect === "pg")
                                    yield* run(
                                        sql.unsafe(
                                            mode === "readonly"
                                                ? "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"
                                                : "SET TRANSACTION ISOLATION LEVEL READ COMMITTED"
                                        )
                                    );
                                active = true;
                                const result = yield* Effect.suspend(() => body(raw));
                                // PostgreSQL can turn COMMIT into ROLLBACK after a caught
                                // statement error. Never report that as a successful commit.
                                if (failed) return yield* Effect.fail(failed);
                                return result;
                            })
                        )
                        .pipe(
                            Effect.onExit(() =>
                                Effect.sync(() => {
                                    active = false;
                                })
                            ),
                            Effect.mapError((cause) =>
                                isSqlError(cause)
                                    ? (noteFailure(cause),
                                      transactionError(
                                          "Backend",
                                          "SQL transaction failed",
                                          cause,
                                          cause.isRetryable
                                      ))
                                    : cause
                            )
                        );
                })
            ),
    });
});
export const layer = (options?: Parameters<typeof make>[0]) => Layer.effect(Tables, make(options));
