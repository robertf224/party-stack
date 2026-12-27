import {
    codecError,
    configurationError,
    indexError,
    storageError,
    type ColumnLayout,
    type StoredRow,
} from "@party-stack/ontology-storage/driver";
import { Effect } from "effect";
import { isSqlError } from "effect/sql/SqlError";
import {
    compileColumns,
    identifier as q,
    indexKeys,
    safeValue,
    storedColumns,
    type ColumnRow,
    type ObjectColumns,
} from "./columns.js";
import { literal } from "./compiler.js";
import { inspectIndex } from "./postgres-index.js";
import type { Dialect } from "./compiler.js";
import type { SqlClient } from "effect/sql/SqlClient";

const run = <A extends object>(query: Effect.Effect<readonly A[], unknown>) =>
    query.pipe(
        Effect.mapError((cause) =>
            storageError("sql", "columns", cause, isSqlError(cause) && cause.isRetryable)
        )
    );

const contents = (
    layout: ColumnLayout & { postgresFormat?: 2; scalarFormat?: 1; listFormat?: 1; shared?: true }
) => JSON.stringify(layout);
const chunked = <A>(values: readonly A[], size: number) => {
    const result: A[][] = [];
    for (let i = 0; i < values.length; i += size) result.push(values.slice(i, i + size));
    return result;
};

export const columnRecord = ""; // empty index names are reserved by Tables

/** Reuse pure column codecs by their exact persisted description. A table's
 * association with a description is still read in every transaction. */
export function columnCodecs(prefix: string, dialect: Dialect) {
    const cache = new Map<string, ObjectColumns>();
    let size = 0;
    return (data: string) => {
        const found = cache.get(data);
        if (found) return found;
        const compiled = storedColumns(prefix, data, dialect);
        if (data.length <= 65536) {
            while (size + data.length > 2_000_000 || cache.size >= 512) {
                const first = cache.keys().next().value!;
                size -= first.length;
                cache.delete(first);
            }
            cache.set(data, compiled);
            size += data.length;
        }
        return compiled;
    };
}

/** One transaction, including the DDL. Loading column metadata piggybacks
 * on the normal table definition read. Never cache an uncommitted layout. */
export function columnStore(
    sql: SqlClient,
    dialect: Dialect,
    prefix: string,
    budget: number,
    compile: ReturnType<typeof columnCodecs>,
    shared = false
) {
    const definitions = `${prefix}_definitions`;
    const rows = `${prefix}_rows`;
    const layouts = new Map<string, ObjectColumns>();
    const text = dialect === "pg" ? 'TEXT COLLATE "C"' : "TEXT COLLATE BINARY";
    const describe = (table: string, data: string) => {
        const layout = compile(data);
        if (layout.spec.table !== table || shared !== layout.shared)
            throw new Error("Column metadata points to the wrong physical table.");
        layouts.set(table, layout);
        return layout;
    };
    const physical = (table: string) => layouts.get(table)?.name ?? rows;
    const select = (table: string) => layouts.get(table)?.select ?? "row_key,data";
    const data = (table: string, row: ColumnRow) => layouts.get(table)?.unpack(row) ?? row.data;
    const load = Effect.fnUntraced(function* (table: string) {
        const stored = yield* run(sql<{ data: string }>`SELECT data FROM ${sql(definitions)}
            WHERE table_name=${table} AND index_name=${columnRecord}`);
        return (
            stored[0] &&
            (yield* Effect.try({
                try: () => describe(table, stored[0]!.data),
                catch: (cause) => indexError("Invalid column metadata", cause),
            }))
        );
    });
    const restriction = (table: string) => (shared ? sql`table_name=${table} AND ` : sql.literal(""));
    const write = Effect.fnUntraced(function* (
        layout: ObjectColumns,
        batch: readonly (Omit<StoredRow, "table"> & { readonly projection: string })[],
        insert = false
    ) {
        const width = 5 + layout.columns.size;
        const size = Math.max(1, Math.floor(budget / width));
        for (const group of chunked(batch, size)) {
            const packed = yield* Effect.try({
                try: () =>
                    group.map((row) => layout.pack({ ...row, table: layout.spec.table }, row.projection)),
                catch: (cause) => codecError("encode", cause),
            });
            if (!packed[0]) continue;
            const columns = Object.keys(packed[0].attrs);
            const conflict = insert
                ? "DO NOTHING RETURNING row_key"
                : `DO UPDATE SET ${columns
                      .filter((c) => c !== "table_name" && c !== "row_key")
                      .map((c) => `${q(c)}=excluded.${q(c)}`)
                      .join(",")}`;
            const values = packed.map((row) => row.attrs);
            const target = q(layout.name);
            const names = columns.map(q).join(",");
            const primaryKey = shared ? "(table_name,row_key)" : "(row_key)";
            const upsert = ` ON CONFLICT ${insert ? "" : primaryKey} ${conflict}`;
            const params = values.flatMap((item) => Object.values(item));
            let index = 0;
            const bindings = values
                .map(() => `(${columns.map(() => (dialect === "pg" ? `$${++index}` : "?")).join(",")})`)
                .join(",");
            // A wide row may exceed the host's statement budget. Expand one
            // bound record in the database instead of splitting a logical row.
            const statement =
                params.length <= budget
                    ? sql.unsafe(`INSERT INTO ${target} (${names}) VALUES ${bindings}${upsert}`, params)
                    : dialect === "pg"
                      ? sql.unsafe(
                            `INSERT INTO ${target} (${names}) SELECT ${names} FROM json_populate_record(NULL::${target},$1::json) WHERE true${upsert}`,
                            [JSON.stringify({ ...values[0], projection: JSON.parse(group[0]!.projection) })]
                        )
                      : sql.unsafe(
                            `INSERT INTO ${target} (${names}) SELECT ${columns.map((c) => `json_extract(value,'$.${c}')`).join(",")} FROM json_each(?) WHERE true${upsert}`,
                            [JSON.stringify(values)]
                        );
            const result = yield* run(statement);
            if (insert && !result.length) return false;
            for (const { table } of layout.members.values()) {
                if (!insert)
                    yield* run(
                        sql`DELETE FROM ${sql(table)} WHERE ${restriction(layout.spec.table)}row_key IN ${sql.in(group.map((r) => r.key))}`
                    );
                const entries = packed.flatMap((row, i) =>
                    Array.from(row.membership.get(table)!, (value_key) => ({
                        ...(shared && { table_name: layout.spec.table }),
                        row_key: group[i]!.key,
                        value_key,
                    }))
                );
                for (const chunk of chunked(entries, Math.floor(budget / (shared ? 3 : 2)))) {
                    const [first, ...rest] = chunk;
                    if (first) yield* run(sql`INSERT INTO ${sql(table)} ${sql.insert([first, ...rest])}`);
                }
            }
        }
        return true;
    });
    const remove = Effect.fnUntraced(function* (table: string, key?: string | readonly string[]) {
        for (const member of layouts.get(table)?.members.values() ?? []) {
            if (key === undefined)
                yield* run(sql`DELETE FROM ${sql(member.table)} WHERE ${restriction(table)}1=1`);
            else if (typeof key === "string")
                yield* run(sql`DELETE FROM ${sql(member.table)} WHERE ${restriction(table)}row_key=${key}`);
            else
                yield* run(
                    sql`DELETE FROM ${sql(member.table)} WHERE ${restriction(table)}row_key IN ${sql.in(key)}`
                );
        }
    });
    // Scoped logical table names are JSON tuples. These reserved records cannot
    // alias an application's table. They live in the same transaction as the
    // DDL and the logical layout assignment, including during a rollback.
    const claim = Effect.fnUntraced(function* (relation: string, table: string, adding: boolean) {
        const family = "layout:" + relation;
        if (dialect === "pg") yield* run(sql`SELECT pg_advisory_xact_lock(hashtextextended(${family},0))`);
        if (!adding)
            yield* run(
                sql`DELETE FROM ${sql(definitions)} WHERE table_name=${family} AND index_name=${table}`
            );
        const others = yield* run(sql`SELECT 1 FROM ${sql(definitions)} WHERE table_name=${family} LIMIT 1`);
        if (adding)
            yield* run(sql`INSERT INTO ${sql(definitions)} (table_name,index_name,data)
                VALUES (${family},${table},'') ON CONFLICT (table_name,index_name) DO NOTHING`);
        // Only the first/last user needs to issue DDL.
        return others.length === 0;
    });
    const release = Effect.fnUntraced(function* (layout: ObjectColumns) {
        if (shared) {
            const table = layout.spec.table;
            for (const member of layout.members.values())
                yield* run(sql`DELETE FROM ${sql(member.table)} WHERE table_name=${table}`);
            yield* run(sql`DELETE FROM ${sql(layout.name)} WHERE table_name=${table}`);
            if (!(yield* claim(layout.name, table, false))) return;
        }
        for (const member of layout.members.values()) yield* run(sql`DROP TABLE ${sql(member.table)}`);
        yield* run(sql`DROP TABLE ${sql(layout.name)}`);
        for (const id of layout.domains.keys()) yield* run(sql`DROP DOMAIN ${sql(id)}`);
    });
    const drop = Effect.fnUntraced(function* (table: string) {
        const layout = yield* load(table);
        if (!layout) return;
        yield* release(layout);
        yield* run(sql`DELETE FROM ${sql(definitions)} WHERE table_name=${table}`);
        layouts.delete(table);
    });

    const createMember = Effect.fnUntraced(function* (table: string) {
        const scope = shared ? "table_name," : "";
        const scopeColumn = shared ? `table_name ${text} NOT NULL,` : "";
        yield* run(
            sql.unsafe(
                `CREATE TABLE ${q(table)} (${scopeColumn}value_key ${text} NOT NULL, row_key ${text} NOT NULL, PRIMARY KEY(${scope}value_key,row_key))`
            )
        );
        yield* run(sql.unsafe(`CREATE INDEX ${q(`${table}_key`)} ON ${q(table)} (${scope}row_key)`));
    });
    const backfill = Effect.fnUntraced(function* (previous: ObjectColumns | undefined, next: ObjectColumns) {
        const from = q(previous?.name ?? rows);
        const table = next.spec.table;
        // Existing scalar columns have already been converted by ALTER TABLE.
        // The old codec still decodes their logical values and sparse payload.
        const selected = previous ? (shared ? previous.select : next.select) : "row_key,data";
        const projection = dialect === "pg" ? "projection::text" : "projection";
        const first = dialect === "pg" ? "$1" : "?";
        const second = dialect === "pg" ? "$2" : "?";
        let after: string | undefined;
        for (;;) {
            const condition: string = after === undefined ? "" : ` AND row_key>${second}`;
            const page: readonly (ColumnRow & { projection: string })[] = yield* run(
                sql.unsafe<ColumnRow & { projection: string }>(
                    `SELECT ${selected},${projection} AS projection FROM ${from} WHERE table_name=${first}${condition} ORDER BY row_key LIMIT 128`,
                    after === undefined ? [table] : [table, after]
                )
            );
            if (!page.length) break;
            const batch = yield* Effect.try({
                try: () =>
                    page.map((row) => ({
                        key: row.row_key,
                        data: previous ? previous.unpack(row) : row.data,
                        projection: row.projection,
                    })),
                catch: (cause) => codecError("decode", cause),
            });
            yield* write(next, batch);
            after = page.at(-1)!.row_key;
            if (page.length < 128) break;
        }
        if (!previous && after !== undefined)
            yield* run(sql`DELETE FROM ${sql(rows)} WHERE table_name=${table}`);
    });
    const install = Effect.fnUntraced(function* (previous: ObjectColumns | undefined, next: ObjectColumns) {
        const spec = next.spec;
        const name = q(next.name);
        for (const [id, domain] of next.domains) {
            const prior = previous?.domains.get(id);
            if (!prior) yield* run(sql.unsafe(`CREATE DOMAIN ${q(id)} AS ${domain.base}${domain.check}`));
            if (prior?.label !== domain.label && safeValue(domain.label))
                yield* run(sql.unsafe(`COMMENT ON DOMAIN ${q(id)} IS ${literal("pg", domain.label)}`));
        }
        let refill = !previous;
        // A renamed list can keep exactly the same membership relation.
        const members = new Set(Array.from(next.members.values(), (m) => m.table));
        const priorMembers = new Set(Array.from(previous?.members.values() ?? [], (m) => m.table));
        if (!previous) {
            const fields = [
                `table_name ${text} NOT NULL`,
                `row_key ${text} NOT NULL`,
                "data TEXT NOT NULL",
                `projection ${dialect === "pg" ? "JSONB" : "TEXT"} NOT NULL`,
                "stored_bytes INTEGER NOT NULL",
                ...Array.from(next.columns, ([column, type]) => `${q(column)} ${type}`),
                shared ? "PRIMARY KEY(table_name,row_key)" : "PRIMARY KEY(row_key)",
            ];
            yield* run(sql.unsafe(`CREATE TABLE ${name} (${fields.join(",")})`));
        } else {
            for (const [id, old] of previous.indexes)
                if (next.indexes.get(id)?.name !== old.name) yield* run(sql`DROP INDEX ${sql(old.name)}`);
            for (const table of priorMembers)
                if (!members.has(table)) yield* run(sql`DROP TABLE ${sql(table)}`);
            for (const [column, type] of previous.columns) {
                const target = next.columns.get(column);
                if (target === type) continue;
                // A codec upgrade can retain a field's logical type while
                // PostgreSQL adopts a domain or a native boolean. All names and
                // casts here are built by compileColumns from the type allowlist.
                if (target && dialect === "pg" && column.startsWith("c_")) {
                    const prior = previous.fields.find((f) => f.column === column);
                    const field = next.fields.find((f) => f.column === column);
                    if (prior && field && field.kind === prior.kind && field.array === prior.array) {
                        const base = target.split(" COLLATE ")[0]!;
                        const cast =
                            previous.legacy && field.kind === "boolean" ? `(${q(column)} <> 0)` : q(column);
                        yield* run(
                            sql.unsafe(
                                `ALTER TABLE ${name} ALTER COLUMN ${q(column)} TYPE ${target} USING ${cast}::${base}`
                            )
                        );
                        continue;
                    }
                }
                // Changes to application data use a new physical generation.
                if (column.startsWith("c_") || target)
                    return yield* configurationError(
                        "columns",
                        "Incompatible scalar layout. Allocate a new table."
                    );
                yield* run(sql.unsafe(`ALTER TABLE ${name} DROP COLUMN ${q(column)}`));
            }
            for (const [column, type] of next.columns) {
                if (previous.columns.has(column)) continue;
                yield* run(sql.unsafe(`ALTER TABLE ${name} ADD COLUMN ${q(column)} ${type}`));
                // Plain optional fields start absent. Comparison keys for existing
                // rows need a value even for missing properties.
                refill ||=
                    !column.startsWith("c_") ||
                    ((previous.legacy || !previous.nativeLists) &&
                        next.fields.some((f) => f.column === column && f.array));
            }
        }
        if (dialect === "pg") {
            for (const id of previous?.domains.keys() ?? [])
                if (!next.domains.has(id)) yield* run(sql`DROP DOMAIN ${sql(id)}`);
            if (
                spec.objectType &&
                spec.objectType !== previous?.spec.objectType &&
                safeValue(spec.objectType)
            )
                yield* run(sql.unsafe(`COMMENT ON TABLE ${name} IS ${literal("pg", spec.objectType)}`));
            const old = new Map(previous?.fields.map((f) => [f.column, f.field]));
            for (const { column, field } of next.fields)
                if (old.get(column) !== field && safeValue(field))
                    yield* run(
                        sql.unsafe(`COMMENT ON COLUMN ${name}.${q(column)} IS ${literal("pg", field)}`)
                    );
        }
        for (const table of members)
            if (!priorMembers.has(table)) {
                yield* createMember(table);
                refill = true;
            }
        if (refill && !shared) yield* backfill(previous, next);
        for (const [id, index] of next.indexes) {
            if (previous?.indexes.get(id)?.name === index.name) continue;
            if (previous && dialect === "pg") {
                // A managed deployment can have installed this B-tree already.
                // Avoid another CREATE (and its stronger table lock).
                const status = yield* inspectIndex(sql, next.name, index.name, index);
                if (status === "ready") continue;
                if (status === "invalid")
                    return yield* configurationError("columns", "Existing PostgreSQL index is invalid.");
            }
            yield* run(sql.unsafe(`CREATE INDEX ${q(index.name)} ON ${name} (${indexKeys(index)})`));
        }
    });
    const prepare = Effect.fnUntraced(function* (spec: ColumnLayout) {
        const previous = yield* load(spec.table);
        if (
            previous &&
            !previous.legacy &&
            previous.nativeValues &&
            previous.nativeLists &&
            contents(previous.spec) === contents(spec)
        )
            return false;
        const next = compileColumns(prefix, spec, dialect, false, true, true, shared);
        if (next.columns.size + 5 > (dialect === "pg" ? 1500 : 1900)) {
            if (!previous) return false;
            return yield* configurationError(
                "columns",
                "This object exceeds the SQL column limit. Move it to a new layout."
            );
        }
        if (shared) {
            if (previous?.name === next.name) return false;
            if (yield* claim(next.name, spec.table, true)) yield* install(undefined, next);
            yield* backfill(previous, next);
            if (previous) yield* release(previous);
        } else yield* install(previous, next);
        yield* run(sql`INSERT INTO ${sql(definitions)} (table_name,index_name,data)
            VALUES (${spec.table},${columnRecord},${contents({ ...spec, ...(shared && { shared: true as const }), scalarFormat: 1, listFormat: 1, ...(dialect === "pg" && { postgresFormat: 2 as const }) })})
            ON CONFLICT (table_name,index_name) DO UPDATE SET data=excluded.data`);
        layouts.set(spec.table, next);
        return shared || !previous ? (previous?.name ?? rows) : false;
    });
    const sizes = Effect.fnUntraced(function* (tables: readonly string[]) {
        const result: Record<string, number> = {};
        for (const chunk of chunked(tables, budget)) {
            const stored = yield* run(sql<{
                table_name: string;
                data: string;
            }>`SELECT table_name,data FROM ${sql(definitions)}
                WHERE table_name IN ${sql.in(chunk)} AND index_name=''`);
            for (const record of stored) {
                const layout = describe(record.table_name, record.data);
                const value = yield* run(
                    sql<{
                        bytes: string | number | null;
                    }>`SELECT sum(stored_bytes) AS bytes FROM ${sql(layout.name)} WHERE table_name=${record.table_name}`
                );
                result[record.table_name] = Number(value[0]?.bytes ?? 0);
            }
        }
        return result;
    });
    return { claim, layouts, describe, physical, select, data, prepare, drop, write, remove, sizes };
}
