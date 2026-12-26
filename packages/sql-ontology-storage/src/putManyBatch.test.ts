import { DatabaseSync } from "node:sqlite";
import { Type, type OntologyIR } from "@party-stack/ontology-spec";
import { indexesForQuery, makeOntologyStorage, makeStorageModel } from "@party-stack/ontology-storage";
import {
    Table,
    applyQuery,
    cursorOf,
    eq,
    field,
    contains,
    and,
    ne,
    ilike,
} from "@party-stack/ontology-storage/tables";
import { Effect, Exit } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import { expect, test } from "vitest";
import * as SQLite from "./sqlite.js";
import { make } from "./tables.js";

interface Task {
    id: string;
    email: string;
    title: string;
    tags: string[];
}
/** SQLite tables over a client that records each statement, as a native bridge would see them. */
const fixture = Effect.suspend(() => fixtureWith());
const fixtureWith = Effect.fnUntraced(function* (maxParameters?: number) {
    const database = new DatabaseSync(":memory:");
    const statements: string[] = [];
    const sql = yield* SQLite.makeClient({
        exec: (query) => database.exec(query),
        prepare: (query) => {
            statements.push(query);
            const statement = database.prepare(query);
            return {
                all: (...values) => statement.all(...(values as never[])),
                run: (...values) => statement.run(...(values as never[])),
            };
        },
        transactionAsync: async (body) => {
            database.exec("BEGIN IMMEDIATE");
            try {
                const value = await body();
                database.exec("COMMIT");
                return value;
            } catch (error) {
                database.exec("ROLLBACK");
                throw error;
            }
        },
    }).pipe(Effect.provide(Reactivity.layer));
    const tables = yield* make({ maxParameters }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
    const tasks = Table.make<Task>({ name: "Task" });
    yield* tables.ensureIndex(tasks, { name: "primaryKey", field: field("id"), unique: true });
    yield* tables.ensureIndex(tasks, { name: "email", field: field("email"), unique: true });
    yield* tables.ensureIndex(tasks, { name: "title", field: field("title") });
    yield* tables.ensureIndex(tasks, { name: "tags", field: field("tags"), multiEntry: true });
    const task = (n: number, overrides: Partial<Task> = {}): { key: string; value: Task } => ({
        key: `t${n}`,
        value: {
            id: `t${n}`,
            email: `t${n}@example.test`,
            title: `Title ${n % 7}`,
            tags: [`tag${n % 3}`, "all"],
            ...overrides,
        },
    });
    const count = (pattern: RegExp) => statements.filter((statement) => pattern.test(statement)).length;
    return { tables, tasks, task, statements, count, sql };
});

test("a declared key gives a bounded title and id seek without a temporary sort", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const { tables, task, statements, sql } = yield* fixture;
            const table = Table.make<Task>({ name: "Survey", keyField: "id" });
            for (const name of ["id", "title"])
                yield* tables.ensureIndex(table, { name, field: field(name) });
            const rows = Array.from({ length: 501 }, (_, i) => task(i));
            yield* tables.putMany(table, rows);
            const orderBy = [{ field: field("title") }, { field: field("id") }];
            const cursor = cursorOf(rows[327]!, { orderBy });
            for (const after of [undefined, cursor]) {
                const query = { orderBy, after, limit: 10 };
                statements.length = 0;
                expect(yield* tables.query(table, query)).toEqual(applyQuery(rows, query));
                const captured = statements.find(
                    (s) => s.startsWith("SELECT row_key,data FROM") && s.includes("ORDER BY")
                );
                expect(captured).toBeDefined();
                const plan = yield* sql.unsafe<{ detail: string }>(
                    "EXPLAIN QUERY PLAN " + captured,
                    Array.from(captured!.matchAll(/\?/g), () => null)
                );
                const text = plan.map((p) => p.detail).join(" ");
                expect(text).toMatch(/USING INDEX party_tables_i_/);
                expect(text).not.toMatch(/TEMP B-TREE|SCAN /);
            }
        }).pipe(Effect.scoped)
    );
});
test("backfill patches rows by primary key in bounded batches and preserves published indexes", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const { tables, task, count, statements, sql } = yield* fixtureWith(900);
            const other = Table.make<Task>({ name: "Other" });
            const rows = Array.from({ length: 301 }, (_, n) =>
                task(n, {
                    title: n === 298 ? "Résumé" : "Task " + n,
                    tags: n === 300 ? [] : ["all", "all", "item" + n],
                })
            );
            yield* tables.ensureIndex(other, { name: "email", field: field("email"), unique: true });
            yield* tables.putMany(other, rows);
            statements.length = 0;
            yield* tables.ensureIndex(other, { name: "title", field: field("title") });
            // One update per 128-row page, including the JavaScript-lowercase companion.
            const updates = statements.filter((s) => s.startsWith("UPDATE "));
            expect(updates).toHaveLength(3);
            for (const update of new Set(updates)) {
                const plan = yield* sql.unsafe<{ detail: string }>(
                    "EXPLAIN QUERY PLAN " + update,
                    Array.from(update.matchAll(/\?/g), () => null)
                );
                expect(plan.map(({ detail }) => detail).join(" ")).toMatch(
                    /SEARCH .*table_name=\? AND row_key=\?/
                );
            }
            yield* tables.ensureIndex(other, { name: "tags", field: field("tags"), multiEntry: true });
            expect(count(/^UPDATE /)).toBe(6);
            expect(yield* tables.query(other, { where: eq(field("email"), "t1@example.test") })).toEqual([
                rows[1],
            ]);
            expect(yield* tables.query(other, { where: ilike(field("title"), "RÉSU%") })).toEqual([
                rows[298],
            ]);
            expect(yield* tables.query(other, { where: contains(field("tags"), "item129") })).toEqual([
                rows[129],
            ]);
            expect((yield* tables.query(other, { where: contains(field("tags"), "all") })).length).toBe(300);
            expect(yield* tables.get(other, "t300")).toEqual(rows[300]!.value);
        })
    );
});

test("backfill respects tiny parameter budgets even in a full scan page", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const { tables, task, statements } = yield* fixtureWith(8);
            const other = Table.make<Task>({ name: "SmallBatches" });
            yield* tables.putMany(
                other,
                Array.from({ length: 10 }, (_, n) => task(n))
            );
            statements.length = 0;
            yield* tables.ensureIndex(other, { name: "title", field: field("title") });
            const updates = statements.filter((s) => s.startsWith("UPDATE "));
            expect(updates).toHaveLength(4);
            expect(updates.every((s) => (s.match(/\?/g)?.length ?? 0) <= 8)).toBe(true);
        })
    );
});

test("SQLite writes a batch in a few statements and keeps every index queryable", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const { tables, tasks, task, statements, count } = yield* fixture;
            const rows = Array.from({ length: 450 }, (_, n) => task(n));
            statements.length = 0;
            yield* tables.putMany(tasks, rows);
            // 450 rows, 24 to an insert, and each unique index's owners 96 values to a query:
            // 29 statements where writing row by row takes more than a thousand.
            expect(count(/^INSERT INTO/)).toBe(19);
            expect(count(/ IN \(/)).toBe(10);
            expect(statements.length).toBeLessThan(40);
            expect(yield* tables.getMany(tasks, ["t0", "t449"])).toEqual([rows[0], rows[449]]);
            expect(yield* tables.query(tasks, { where: eq(field("email"), "t17@example.test") })).toEqual([
                rows[17],
            ]);
            expect((yield* tables.query(tasks, { where: eq(field("title"), "Title 3") })).length).toBe(64);
            expect((yield* tables.query(tasks, { where: contains(field("tags"), "tag1") })).length).toBe(150);
            // Rewriting the same rows, each keeping its own unique values, is still one batch,
            // and changed index values replace the old ones.
            statements.length = 0;
            yield* tables.putMany(
                tasks,
                rows.map((row) => ({
                    key: row.key,
                    value: { ...row.value, title: "Renamed", tags: ["all"] },
                }))
            );
            expect(count(/^INSERT INTO/)).toBe(19);
            expect((yield* tables.query(tasks, { where: eq(field("title"), "Renamed") })).length).toBe(450);
            expect((yield* tables.query(tasks, { where: contains(field("tags"), "tag1") })).length).toBe(0);
            expect((yield* tables.storedBytes([tasks]))[tasks.name]).toBeGreaterThan(450 * 50);
        })
    );
});

test("a higher parameter limit writes a page of rows in one statement", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            // As a runtime configures an engine that takes more than the default.
            const { tables, tasks, task, statements, count, sql } = yield* fixtureWith(900);
            const rows = Array.from({ length: 450 }, (_, n) => task(n));
            statements.length = 0;
            yield* tables.putMany(tasks, rows);
            // 225 rows to an insert, and each unique index's 450 owners in one query.
            expect(count(/^INSERT INTO/)).toBe(2);
            expect(count(/ IN \(/)).toBe(2);
            expect(yield* tables.getMany(tasks, ["t0", "t449"])).toEqual([rows[0], rows[449]]);
            statements.length = 0;
            expect(
                yield* tables.getMany(
                    tasks,
                    rows.map((row) => row.key)
                )
            ).toEqual(rows);
            expect(count(/ IN \(/)).toBe(1);
            const failure = yield* Effect.flip(
                make({ maxParameters: 3 }).pipe(Effect.provideService(SqlClient.SqlClient, sql))
            );
            expect(failure.reason).toMatchObject({ _tag: "ConfigurationError" });
        })
    );
});

test("a batch that would break a unique index fails as writing its rows one by one does", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const { tables, tasks, task } = yield* fixture;
            yield* tables.putMany(tasks, [task(1), task(2), task(3)]);
            const stored = yield* tables.query(tasks);
            const conflict = (rows: readonly { key: string; value: Task }[]) =>
                Effect.gen(function* () {
                    const exit = yield* Effect.exit(tables.putMany(tasks, rows));
                    expect(Exit.isFailure(exit)).toBe(true);
                    const failure = yield* Effect.flip(tables.putMany(tasks, rows));
                    expect(failure.reason).toMatchObject({ _tag: "UniqueConstraint", index: "email" });
                    // The failed batch wrote nothing in its own transaction.
                    expect(yield* tables.query(tasks)).toEqual(stored);
                });
            // A value another stored row owns.
            yield* conflict([task(4), task(5, { email: "t2@example.test" })]);
            // The same value claimed twice within the batch.
            yield* conflict([
                task(4, { email: "same@example.test" }),
                task(5, { email: "same@example.test" }),
            ]);
            // A stored row may take a new value while another row in the batch takes its old one
            // only in the order sequential writes allow: here t9 is written before t1 frees it.
            yield* conflict([
                task(9, { email: "t1@example.test" }),
                task(1, { email: "moved@example.test" }),
            ]);
            // In the other order it succeeds, as it does row by row.
            yield* tables.putMany(tasks, [
                task(1, { email: "moved@example.test" }),
                task(9, { email: "t1@example.test" }),
            ]);
            expect(yield* tables.query(tasks, { where: eq(field("email"), "t1@example.test") })).toEqual([
                task(9, { email: "t1@example.test" }),
            ]);
        })
    );
});

test("SQLite applies the page limit when filtering on geopoint presence", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const { tables, statements } = yield* fixture;
            const ir: OntologyIR = {
                types: [],
                actionTypes: [],
                functions: [],
                linkTypes: [],
                objectTypes: [
                    {
                        name: "Place",
                        displayName: "Place",
                        pluralDisplayName: "Places",
                        primaryKey: "id",
                        properties: [
                            { name: "id", displayName: "ID", type: Type.string({}) },
                            { name: "title", displayName: "Title", type: Type.string({}) },
                            {
                                name: "point",
                                displayName: "Point",
                                type: Type.optional({ type: Type.geopoint({}) }),
                            },
                        ],
                    },
                ],
            };
            const model = yield* makeStorageModel({ namespace: "map", ir });
            const storage = makeOntologyStorage(model, tables);
            const places = model.objects.Place!;
            const point = { lat: 0, lon: 0 };
            yield* storage.put(places, { id: "a", title: "First" });
            yield* storage.put(places, { id: "b", title: "Last", point });
            yield* storage.put(places, { id: "d", title: "Hill", point });
            const query = {
                where: and(ne(field("point"), undefined), ne(field("point"), null)),
                orderBy: [{ field: field("title") }, { field: field("id") }],
                limit: 2,
            };
            for (const index of indexesForQuery(query, ir, places.definition))
                yield* storage.ensureIndex(places, index);
            // Cover a new write as well as rows backfilled when the index was installed.
            yield* storage.put(places, { id: "c", title: "Hill", point });
            statements.length = 0;
            expect((yield* storage.query(places, query)).map((row) => row.key)).toEqual(["c", "d"]);
            const reads = statements.filter((sql) => sql.startsWith("SELECT row_key,data FROM"));
            expect(reads).toEqual([expect.stringMatching(/ORDER BY .* LIMIT /)]);
        })
    );
});
