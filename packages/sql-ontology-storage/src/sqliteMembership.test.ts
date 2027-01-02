import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import {
    Table,
    contains,
    field,
    or,
    not,
    applyQuery,
    type Query,
} from "@party-stack/ontology-storage/tables";
import { Effect } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { expect, test } from "vitest";
import { compileQuery, literal } from "./compiler.js";
import { make } from "./tables.js";

const jobs = Table.make<{ interests?: string[]; extra?: string[] }>({ name: "Job's slot" });
const interests = field("interests");
const by = { name: "interests", multiEntry: true, field: interests };
const matches = or(contains(interests, "*"), contains(interests, "Task"), contains(interests, "Task:3"));
const layer = SqliteClient.layer({ filename: ":memory:" });
const membershipCount = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM party_tables_members`;
    return rows[0]!.n;
});
test("SQLite probes one covering inverted index for alternatives, then fetches only matching row keys", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const tables = yield* make();
            const data = Array.from({ length: 1200 }, (_, i) => ({
                key: String(i),
                value: {
                    interests: i === 4 ? ["Task", "Task:3", "Task:3"] : ["Task:" + i],
                    extra: i % 2 === 0 ? ["*"] : [],
                },
            }));
            yield* tables.putMany(jobs, data);
            yield* tables.ensureIndex(jobs, by);
            yield* tables.ensureIndex(jobs, { name: "extra", field: field("extra"), multiEntry: true });
            expect(yield* membershipCount).toBe(1801);
            const indexes = yield* tables.transaction((tx) => tx.indexes(jobs));
            const compiled = compileQuery(
                "sqlite",
                indexes.map((index) => ({ ...index, table: jobs.name, version: 1 })),
                { where: matches },
                undefined,
                0,
                undefined,
                "party_tables_members"
            );
            expect(compiled.complete).toBe(true);
            const plan = yield* sql.unsafe<{ detail: string }>(
                `EXPLAIN QUERY PLAN SELECT row_key,data FROM party_tables_rows WHERE table_name=${literal("sqlite", jobs.name)} AND (${compiled.condition}) ORDER BY row_key`,
                compiled.params
            );
            const steps = plan.map((p) => p.detail);
            expect(steps.filter((s) => s.includes("party_tables_members"))).toHaveLength(1);
            expect(steps.join("\n")).toMatch(
                /SEARCH party_tables_members .*table_name=\? AND index_key=\? AND value_key=\?/
            );
            expect(steps.join("\n")).toMatch(/SEARCH party_tables_rows .*table_name=\? AND row_key=\?/);
            const samples: Query[] = [
                { where: matches },
                { where: matches, offset: 1, limit: 1 },
                { where: not(matches), limit: 20 },
                { where: or(contains(interests, "Task:2"), contains(field("extra"), "*")), limit: 20 },
            ];
            for (const query of samples)
                expect(yield* tables.query(jobs, query)).toEqual(applyQuery(data, query));
            yield* tables.transaction((tx) => tx.dropIndex(jobs, by.name));
            expect(yield* membershipCount).toBe(600);
            yield* tables.ensureIndex(jobs, by);
            expect(yield* membershipCount).toBe(1801);
        }).pipe(Effect.provide(layer))
    );
});
test("membership is scoped to a logical table and participates in ordinary write and index rollback", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const tables = yield* make();
            const other = Table.make<{ interests: string[] }>({ name: "Other" });
            yield* tables.put(jobs, 1, { interests: ["Task:2", "Task:3"] });
            expect(
                yield* Effect.isFailure(
                    tables.withTransaction(
                        tables.ensureIndex(jobs, by).pipe(Effect.andThen(Effect.fail("undo")))
                    )
                )
            ).toBe(true);
            yield* tables.ensureIndex(jobs, by);
            yield* tables.ensureIndex(other, by);
            yield* tables.put(other, 1, { interests: ["different"] });
            expect(yield* membershipCount).toBe(3);
            expect(yield* tables.query(other, { where: matches })).toHaveLength(0);
            const overwrite = tables.putMany(jobs, [
                { key: 1, value: {} },
                { key: "x", value: { interests: ["Task:3"] } },
                { key: 2, value: { interests: [] } },
            ]);
            expect(
                yield* Effect.isFailure(
                    tables.withTransaction(overwrite.pipe(Effect.andThen(Effect.fail("undo"))))
                )
            ).toBe(true);
            expect((yield* tables.query(jobs, { where: matches })).map((r) => r.key)).toEqual([1]);
            yield* overwrite;
            expect((yield* tables.query(jobs, { where: matches })).map((r) => r.key)).toEqual(["x"]);
            yield* tables.delete(jobs, "x");
            expect(yield* membershipCount).toBe(1);
            yield* tables.clear(other);
            expect(yield* membershipCount).toBe(0);
        }).pipe(Effect.provide(layer))
    );
});
test("opening a pre-index database backfills existing memberships exactly once", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const tables = yield* make();
            yield* tables.ensureIndex(jobs, by);
            yield* tables.put(jobs, "old", { interests: ["Task:3"] });
            const sql = yield* SqlClient.SqlClient;
            for (const name of ["insert", "update", "delete"])
                yield* sql.unsafe("DROP TRIGGER party_tables_members_" + name);
            yield* sql.unsafe("DROP TABLE party_tables_members");
            const upgraded = yield* make();
            expect((yield* upgraded.query(jobs, { where: matches })).map((r) => r.key)).toEqual(["old"]);
            yield* upgraded.put(jobs, "new", { interests: ["*"] });
            const reopened = yield* make();
            expect(yield* membershipCount).toBe(2);
            expect(yield* reopened.query(jobs, { where: matches })).toHaveLength(2);
        }).pipe(Effect.provide(layer))
    );
});

test("pooled memberships isolate identical primary keys across instances and prefixes", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const left = yield* make({ instance: "left", prefix: "custom" });
            const right = yield* make({ instance: "right", prefix: "custom" });
            const extra = yield* make({ instance: "left" });
            for (const t of [left, right, extra]) yield* t.ensureIndex(jobs, by);
            yield* left.put(jobs, "k", { interests: ["Task:3"] });
            yield* right.put(jobs, "k", { interests: ["other"] });
            yield* extra.put(jobs, "k", { interests: ["other2"] });
            expect(yield* left.query(jobs, { where: matches })).toHaveLength(1);
            expect(yield* right.query(jobs, { where: matches })).toHaveLength(0);
            expect(yield* extra.query(jobs, { where: matches })).toHaveLength(0);
            yield* right.clear(jobs);
            expect(yield* left.query(jobs, { where: matches })).toHaveLength(1);
        }).pipe(Effect.provide(layer))
    );
});
