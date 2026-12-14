import * as PgliteClient from "@effect/sql-pglite/PgliteClient";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { type StoredIndex } from "@party-stack/ontology-storage/driver";
import {
    Table,
    and,
    applyQuery,
    cursorOf,
    eq,
    field,
    gte,
    not,
    type Query,
} from "@party-stack/ontology-storage/tables";
import { Effect } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { expect, test } from "vitest";
import { compileQuery, type Dialect } from "./compiler.js";
import { make } from "./tables.js";

interface Facility {
    readonly id: number;
    readonly name?: string | null;
    readonly geohash?: string | null;
}

const check = (dialect: Dialect) =>
    Effect.gen(function* () {
        const tables = yield* make();
        const sql = (yield* SqlClient.SqlClient).withoutTransforms();
        const table = Table.make<Facility>({ name: "ordered_batches" });
        // Most rows have a geohash; a few have no name, which sorts last.
        const all = Array.from({ length: 3000 }, (_, id) => ({
            key: id,
            value: {
                id,
                ...(id % 97 === 0 ? {} : { name: `Facility ${String(id % 1000).padStart(4, "0")}` }),
                ...(id % 3 === 0 ? { geohash: null } : { geohash: id % 500 === 7 ? "rare" : `g${id % 50}` }),
            },
        }));
        // Only the ordering fields are indexed: the geohash filter is evaluated outside SQL.
        const indexes: StoredIndex[] = ["name", "id"].map((name) => ({
            name,
            field: field(name),
            table: table.name,
            version: 1,
        }));
        yield* tables.withTransaction(
            Effect.gen(function* () {
                for (const row of all) yield* tables.put(table, row.key, row.value);
                for (const index of indexes) yield* tables.ensureIndex(table, index);
            })
        );
        const orderBy: Query["orderBy"] = [
            { field: field("name"), direction: "asc", nulls: "last" },
            { field: field("id"), direction: "asc", nulls: "first" },
        ];
        const located = and(not(eq(field("geohash"), undefined)), not(eq(field("geohash"), null)));
        const window: Query = { where: located, orderBy, limit: 100 };
        const compiled = compileQuery(dialect, indexes, window);
        expect(compiled.complete).toBe(false);
        expect(compiled.batch).toBeGreaterThanOrEqual(200);
        expect(compiled.pagination).toContain("LIMIT");
        const queries: Query[] = [
            window,
            // Sparse matches need several batches.
            { where: eq(field("geohash"), "rare"), orderBy, limit: 5 },
            { where: located, orderBy, limit: 10, offset: 300 },
            { where: located, orderBy, limit: 50, after: cursorOf(applyQuery(all, window)[40]!, window) },
            // A supported conjunct still narrows the candidates natively.
            { where: and(gte(field("id"), 2500), eq(field("geohash"), "rare")), orderBy, limit: 3 },
            { where: eq(field("geohash"), "missing"), orderBy, limit: 10 },
        ];
        for (const query of queries)
            expect(yield* tables.query(table, query)).toEqual(applyQuery(all, query));
        // A window over a few hundred rows returns a bounded batch, not every candidate.
        const statement = `SELECT count(*) AS n FROM (SELECT row_key FROM party_tables_rows WHERE table_name='ordered_batches' AND (${compiled.condition}) ORDER BY ${compiled.order}${compiled.pagination}) AS batch`;
        const [{ n }] = (yield* sql.unsafe<{ n: number }>(statement, compiled.params)) as [{ n: number }];
        expect(Number(n)).toBe(compiled.batch);
    });

test("SQLite filters ordered batches when only the order is native", async () => {
    await Effect.runPromise(
        check("sqlite").pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })))
    );
}, 30_000);
test("PostgreSQL filters ordered batches when only the order is native", async () => {
    await Effect.runPromise(check("pg").pipe(Effect.provide(PgliteClient.layer())));
}, 120_000);
