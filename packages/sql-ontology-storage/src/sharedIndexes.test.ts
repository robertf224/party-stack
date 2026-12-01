import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { Table, eq, field } from "@party-stack/ontology-storage/tables";
import { Effect, Exit } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { expect, test } from "vitest";
import { indexExpression, literal, projectionKey } from "./compiler.js";
import { make } from "./tables.js";

interface Facility {
    readonly id: string;
    readonly region: string;
}
const nativeIndexes = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return (yield* sql<{
        name: string;
    }>`SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='party_tables_rows' AND name LIKE 'party_tables_i_%'`).map(
        (row) => row.name
    );
});
const plan = (statement: string) =>
    Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return JSON.stringify(yield* sql.unsafe(`EXPLAIN QUERY PLAN ${statement}`));
    });

test("SQLite keeps one native index per index name however many tables have one, and each table's uniqueness", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const tables = yield* make();
            // Like a replica of a large Ontology: a unique primary key index on every object type.
            const facilities = Array.from({ length: 200 }, (_, n) =>
                Table.make<Facility>({ name: `Facility${n}` })
            );
            for (const table of facilities) {
                yield* tables.ensureIndex(table, { name: "primaryKey", field: field("id"), unique: true });
                yield* tables.ensureIndex(table, { name: "region", field: field("region") });
                yield* tables.putMany(table, [
                    { key: "a", value: { id: "a", region: "east" } },
                    { key: "b", value: { id: "b", region: "west" } },
                ]);
            }
            // Each name and its case-insensitive variant.
            expect(yield* nativeIndexes).toHaveLength(4);

            const [first, second] = facilities as [Table<Facility>, Table<Facility>];
            // Unique within a table, on insert, put and putMany alike...
            expect(yield* tables.insert(first, "c", { id: "a", region: "north" })).toBe(false);
            for (const write of [
                tables.put(first, "c", { id: "a", region: "north" }),
                tables.putMany(first, [{ key: "c", value: { id: "a", region: "north" } }]),
                tables.putMany(first, [
                    { key: "c", value: { id: "c", region: "north" } },
                    { key: "d", value: { id: "c", region: "north" } },
                ]),
            ]) {
                const exit = yield* Effect.exit(write);
                expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("UniqueConstraint");
            }
            // ...not across tables, and a row may keep its own value.
            expect(yield* tables.insert(second, "c", { id: "c", region: "north" })).toBe(true);
            yield* tables.put(first, "a", { id: "a", region: "south" });
            expect(yield* tables.query(first, { where: eq(field("region"), "south") })).toEqual([
                { key: "a", value: { id: "a", region: "south" } },
            ]);

            // Queries plan through the shared index, and read only their own table's entries.
            const expression = indexExpression("sqlite", "region");
            expect(
                yield* plan(
                    `SELECT row_key FROM party_tables_rows WHERE table_name=${literal("sqlite", first.name)} AND ${expression} = '6' AND ${expression} IS NOT NULL`
                )
            ).toContain(`party_tables_i_${projectionKey("region")}`);
            expect(yield* tables.query(second, { where: eq(field("region"), "east") })).toEqual([
                { key: "a", value: { id: "a", region: "east" } },
            ]);
        }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })))
    );
}, 60_000);

test("SQLite replaces the per-table native indexes an older version created", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const before = yield* make();
            const table = Table.make<Facility>({ name: "Facility" });
            yield* before.ensureIndex(table, { name: "primaryKey", field: field("id"), unique: true });
            yield* before.putMany(table, [
                { key: "a", value: { id: "a", region: "east" } },
                { key: "b", value: { id: "b", region: "west" } },
            ]);
            // Turn the shared indexes back into the per-table ones an older version created.
            for (const name of yield* nativeIndexes) yield* sql.unsafe(`DROP INDEX "${name}"`);
            const expression = indexExpression("sqlite", "primaryKey");
            yield* sql.unsafe(
                `CREATE UNIQUE INDEX "party_tables_i_0123456789abcdef0123456789abcdef" ON "party_tables_rows" (table_name, ${expression}) WHERE table_name='Facility'`
            );

            const after = yield* make();
            expect(yield* nativeIndexes).toEqual([`party_tables_i_${projectionKey("primaryKey")}`]);
            expect(yield* after.query(table, { where: eq(field("id"), "b") })).toEqual([
                { key: "b", value: { id: "b", region: "west" } },
            ]);
            expect(yield* after.insert(table, "c", { id: "a", region: "north" })).toBe(false);
        }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })))
    );
});
