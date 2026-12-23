// Run after vp run @party-stack/sql-ontology-storage#build.
// node benchmarks/columns.mjs sqlite 100000  or  node benchmarks/columns.mjs pg 100000
import assert from "node:assert/strict";
import * as Pg from "@effect/sql-pg/PgClient";
import * as SQLite from "@effect/sql-sqlite-node/SqliteClient";
import { defineModule, Type, inputPath } from "@party-stack/ontology-spec";
import { compiledModel } from "@party-stack/ontology-storage/driver";
import { columnLayouts, installModule } from "@party-stack/ontology-storage/module";
import { applyQuery, cursorOf, eq, field } from "@party-stack/ontology-storage/tables";
import { Effect, Redacted } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { compileColumns } from "../lib/columns.js";
import { compileQuery, literal } from "../lib/compiler.js";
import { make } from "../lib/tables.js";

const dialect = process.argv[2] ?? "sqlite";
const count = Number(process.argv[3] ?? 10000);
if (!["sqlite", "pg"].includes(dialect) || !Number.isSafeInteger(count) || count < 1000)
    throw new Error("Pass sqlite or pg, then the number of rows (at least 1000).");
const schema = `columns_${crypto.randomUUID().replaceAll("-", "")}`;
const prefix = "window_bench";
const url = process.env.PARTY_STACK_TEST_POSTGRES_URL;
if (dialect === "pg" && !url) throw new Error("Supply an isolated PARTY_STACK_TEST_POSTGRES_URL.");
const property = (name, type) => ({ name, displayName: name, type });
const string = Type.string({});
const contract = defineModule({
    revision: "1",
    ontology: {
        objectTypes: [
            {
                name: "Task",
                primaryKey: "id",
                displayName: "Task",
                pluralDisplayName: "Tasks",
                properties: [
                    property("id", string),
                    property("owner", string),
                    property("rank", Type.integer({})),
                    property("title", string),
                    property("body", string),
                    property("done", Type.boolean({})),
                    property("labels", Type.list({ elementType: string })),
                    property("assets", Type.list({ elementType: string })),
                ],
            },
        ],
        linkTypes: [],
        types: [],
        actionTypes: [],
        functions: [],
    },
    indexes: [
        {
            kind: "ordered",
            name: "queue",
            objectType: "Task",
            expressions: [inputPath("owner"), inputPath("rank")],
        },
    ],
});
const owner = field("owner"),
    rank = field("rank");
const orderBy = [{ field: owner }, { field: rank }];
function row(n) {
    const key = `task-${n.toString(36).padStart(6, "0")}`;
    return {
        key,
        value: {
            id: key,
            owner: `owner-${n % 8}`,
            rank: (n * 37) % 101,
            title: `Task ${n}`,
            body: `${key} ${"Detail. ".repeat(12 + (n % 133))}`,
            done: n % 11 === 0,
            labels: [`group-${n % 23}`, `category-${n % 5}`],
            assets: n % 3 ? [] : [`photo-${n}.jpg`],
        },
    };
}
const summarize = (times) => {
    times.sort((a, b) => a - b);
    const q = (p) => Number(times[Math.ceil(p * times.length) - 1].toFixed(3));
    return { median: q(0.5), p95: q(0.95) };
};
const program = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const tables = yield* make({ prefix, maxParameters: dialect === "pg" ? 4096 : 96 });
    const installed = yield* installModule({ tables, namespace: "bench", module: contract });
    const native = compiledModel(installed.model).stores.get(installed.model.objects.Task).table;
    const projected = { ...native, name: "baseline" };
    const indexes = [
        { name: "owner", field: owner },
        { name: "rank", field: rank },
    ];
    for (const index of indexes) yield* tables.ensureIndex(projected, index);
    const columns = compileColumns(prefix, columnLayouts(installed)[0], dialect);
    const inputs = [
        ["projected", projected],
        ["columns", native],
    ];
    const report = { dialect, count, seed: {}, queries: {} };
    const ordered = applyQuery(
        Array.from({ length: count }, (_, i) => row(i)),
        { orderBy }
    );
    for (const [name, table] of inputs) {
        const start = performance.now();
        for (let i = 0; i < count; i += 500)
            yield* tables.putMany(
                table,
                Array.from({ length: Math.min(500, count - i) }, (_, j) => row(i + j))
            );
        report.seed[name] = Number((performance.now() - start).toFixed(1));
    }
    yield* sql.unsafe(dialect === "sqlite" ? "ANALYZE" : `ANALYZE "${columns.name}", "${prefix}_rows"`);
    const queries = {
        deep: { orderBy, after: cursorOf(ordered[Math.floor(count * 0.82)], { orderBy }), limit: 101 },
        first: { orderBy, limit: 101 },
        owner: { where: eq(owner, "owner-3"), orderBy: [{ field: rank }], limit: 101 },
        point: { where: eq(field("id"), row(count - 1).key) },
    };
    for (const [kind, query] of Object.entries(queries)) {
        const expected = applyQuery(ordered, query);
        const timings = { columns: [], projected: [] };
        const plans = {};
        for (let i = -3; i < 20; i++) {
            for (const [name, table] of i % 2 ? inputs : inputs.toReversed()) {
                const before = performance.now();
                const result = yield* tables.query(table, query);
                const elapsed = performance.now() - before;
                if (i >= 0) timings[name].push(elapsed);
                assert.deepEqual(result, expected);
                if (i === -3 && kind !== "point") {
                    const layout = name === "columns" ? columns : undefined;
                    const c = compileQuery(dialect, layout ? [] : indexes, query, layout);
                    const details = yield* sql.unsafe(
                        `${dialect === "pg" ? "EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)" : "EXPLAIN QUERY PLAN"} SELECT ${layout?.select ?? "row_key,data"} FROM "${layout?.name ?? `${prefix}_rows`}" WHERE table_name=${literal(dialect, table.name)} AND (${c.condition}) ORDER BY ${c.order}${c.pagination}`,
                        c.params
                    );
                    plans[name] = details.map((r) => r.detail ?? r["QUERY PLAN"]);
                }
            }
        }
        report.queries[kind] = {
            projected: summarize(timings.projected),
            columns: summarize(timings.columns),
            plans,
        };
        console.error("verified", dialect, count, kind);
    }
    console.log(JSON.stringify(report));
});
if (dialect === "sqlite")
    await Effect.runPromise(program.pipe(Effect.provide(SQLite.layer({ filename: ":memory:" }))));
else {
    const admin = (stmt) =>
        Effect.runPromise(
            Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                yield* sql.unsafe(stmt);
            }).pipe(Effect.provide(Pg.layer({ url: Redacted.make(url), maxConnections: 1 })))
        );
    await admin(`CREATE SCHEMA "${schema}"`);
    try {
        await Effect.runPromise(
            program.pipe(
                Effect.provide(
                    Pg.layer({
                        url: Redacted.make(url),
                        maxConnections: 1,
                        startupParameters: { search_path: schema },
                    })
                )
            )
        );
    } finally {
        await admin(`DROP SCHEMA "${schema}" CASCADE`);
    }
}
