import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { count, field, sum } from "@party-stack/ontology-spec/query/ir";
import { rowBinding } from "@party-stack/ontology-storage";
import { Table, applyQuery, field as column, where, type Query } from "@party-stack/ontology-storage/tables";
import {
    runContract,
    runBlobContract,
    runOntologyContract,
    runRenameContract,
} from "@party-stack/ontology-storage/testing";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { makeDuckDbTables } from "./node.js";

test("DuckDB meets the Tables, blob, overlay, index retirement and module rename contracts", async () => {
    const db = await DuckDBInstance.create(":memory:");
    const connection = await db.connect();
    try {
        await Effect.runPromise(
            Effect.gen(function* () {
                const tables = yield* makeDuckDbTables({ connection });
                yield* runContract(tables);
                yield* runOntologyContract(tables);
                yield* runBlobContract(tables);
                yield* runRenameContract(tables);
            })
        );
    } finally {
        connection.closeSync();
        db.closeSync();
    }
}, 90000);

const quote = (s: string) => "'" + s.replaceAll("'", "''") + "'";
const lake = process.env.DAYBREAK_DUCKLAKE;
for (const format of ["duckdb", ...(lake ? ["ducklake"] : [])])
    test(
        format + " publishes encoded rows and native scalar aggregates atomically across restarts",
        async () => {
            const dir = await mkdtemp(join(tmpdir(), "duck-tables-"));
            const db = await DuckDBInstance.create(":memory:", { autoinstall_known_extensions: "false" });
            const connection = await db.connect();
            try {
                if (format === "ducklake") await connection.run("LOAD " + quote(lake!));
                const attach =
                    format === "ducklake"
                        ? "ATTACH " +
                          quote("ducklake:" + join(dir, "catalog.db")) +
                          " AS events (DATA_PATH " +
                          quote(join(dir, "data")) +
                          ")"
                        : "ATTACH " + quote(join(dir, "events.db")) + " AS events";
                await connection.run(attach);
                const store = () => makeDuckDbTables({ connection, database: "events" });
                const events = Table.make<{ id: string; duration: number }>({
                    name: 'odd"table',
                    keyField: "id",
                });
                const rollup = {
                    keys: [],
                    measures: [
                        { name: "n", expression: count() },
                        { name: "total", expression: sum(field(rowBinding, "duration")) },
                    ],
                    accuracy: "exact" as const,
                };
                await Effect.runPromise(
                    Effect.gen(function* () {
                        const tables = yield* store();
                        yield* tables.put(events, "a", { id: "a", duration: 5 });
                        yield* tables.transaction((tx) =>
                            tx.prepareColumns!({
                                table: events.name,
                                primaryKey: "id",
                                columns: [
                                    { name: "id", id: "id", kind: "string", optional: false },
                                    { name: "duration", id: "duration", kind: "integer", optional: false },
                                ],
                                indexes: [],
                            })
                        );
                        const aborted = yield* Effect.result(
                            tables.transaction((tx) =>
                                Effect.gen(function* () {
                                    yield* tx.put(events, "a", { id: "a", duration: 100 });
                                    yield* tx.put(events, "b", { id: "b", duration: 200 });
                                    expect((yield* tx.aggregate!(events, rollup))?.rows).toEqual([
                                        { n: 2, total: 300 },
                                    ]);
                                    return yield* Effect.fail("abort");
                                })
                            )
                        );
                        expect(aborted).toMatchObject({ _tag: "Failure", failure: "abort" });
                        yield* tables.putMany(events, [
                            { key: "b", value: { id: "b", duration: 3 } },
                            { key: "c", value: { id: "c", duration: 2 } },
                        ]);
                        yield* tables.delete(events, "b");
                    })
                );
                await connection.run("DETACH events");
                await connection.run(attach);
                await Effect.runPromise(
                    Effect.gen(function* () {
                        const tables = yield* store();
                        expect(yield* tables.get(events, "a")).toEqual({ id: "a", duration: 5 });
                        expect(yield* tables.get(events, "b")).toBeUndefined();
                        expect((yield* tables.read((tx) => tx.aggregate!(events, rollup)))?.rows).toEqual([
                            { n: 2, total: 7 },
                        ]);
                        const other = yield* makeDuckDbTables({
                            connection,
                            database: "events",
                            prefix: "other",
                        });
                        expect(yield* other.get(events, "a")).toBeUndefined();
                    })
                );
            } finally {
                connection.closeSync();
                db.closeSync();
                await rm(dir, { recursive: true, force: true });
            }
        },
        60000
    );

test("native plans and the reference evaluator agree across ordered windows, nulls, text, and rollback", async () => {
    const db = await DuckDBInstance.create(":memory:");
    const connection = await db.connect();
    try {
        await Effect.runPromise(
            Effect.gen(function* () {
                const tables = yield* makeDuckDbTables({ connection });
                const data = Array.from({ length: 67 }, (_, i) => ({
                    key: String(i),
                    value: {
                        id: String(i),
                        version: i % 8,
                        code: ["A", "Z", "a\0b", "😀", "", "2"][i % 6]!,
                        detail: i % 3 ? String(i) : undefined,
                    },
                }));
                const docs = Table.make<(typeof data)[number]["value"]>({
                    name: "__proto__",
                    keyField: "id",
                });
                const plan = {
                    table: docs.name,
                    primaryKey: "id",
                    columns: [
                        { name: "id", id: "id", kind: "string", optional: false },
                        { name: "code", id: "code", kind: "string", optional: false },
                        { name: "version", id: "version", kind: "integer", optional: false },
                        { name: "detail", id: "detail", kind: "string", optional: true },
                    ],
                    indexes: [{ name: "byCode", kind: "ordered", keys: [{ property: "code", size: false }] }],
                } as const;
                yield* tables.transaction((tx) => tx.prepareColumns!(plan));
                yield* tables.putMany(docs, data);
                const native = () =>
                    Effect.promise(async () =>
                        (
                            await connection.runAndReadAll("SELECT index_name FROM duckdb_indexes()")
                        ).getRowObjectsJS()
                    );
                expect(yield* native()).toHaveLength(1);
                const version = column("version"),
                    code = column("code");
                const checks: Query[] = [
                    { where: where.eq(code, "a\0b") },
                    { where: where.eq(code, "😀") },
                    {
                        where: where.or(where.lt(version, 2), where.gt(version, 5)),
                        orderBy: [{ field: version, direction: "desc" }],
                        offset: 1,
                        limit: 8,
                    },
                    { where: where.in(code, ["A", "2", "Z", "a\0b"]) },
                    { where: where.eq(column("detail"), undefined) },
                    { orderBy: [{ field: code }] },
                    { where: where.gte(code, "Z") },
                    { where: where.eq(code, 2) },
                ];
                for (const q of checks) expect(yield* tables.query(docs, q)).toEqual(applyQuery(data, q));
                yield* tables.ensureIndex(
                    docs,
                    { name: "query:detail", field: column("detail") },
                    { automatic: true }
                );
                expect(yield* tables.indexes(docs)).toHaveLength(0);
                expect(
                    yield* Effect.isFailure(
                        tables.ensureIndex(
                            docs,
                            { name: "query:code", field: code, unique: true },
                            { automatic: true }
                        )
                    )
                ).toBe(true);
                const aborted = yield* Effect.isFailure(
                    tables.transaction((tx) =>
                        Effect.gen(function* () {
                            yield* tx.prepareColumns!({ ...plan, indexes: [] });
                            return yield* Effect.fail("rollback");
                        })
                    )
                );
                expect(aborted).toBe(true);
                expect(yield* native()).toHaveLength(1);
                yield* tables.transaction((tx) => tx.prepareColumns!({ ...plan, indexes: [] }));
                expect(yield* native()).toHaveLength(0);
                expect(yield* tables.query(docs, checks[1])).toEqual(applyQuery(data, checks[1]!));
            })
        );
    } finally {
        connection.closeSync();
        db.closeSync();
    }
});
