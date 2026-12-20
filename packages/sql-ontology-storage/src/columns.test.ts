import { DatabaseSync } from "node:sqlite";
import * as PgliteClient from "@effect/sql-pglite/PgliteClient";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { defineModule, o, type TypeDef } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import { makeStorageModel, makeOntologyStorage } from "@party-stack/ontology-storage";
import { compiledModel, parseInstant, parsePlainDate, utf8Bytes } from "@party-stack/ontology-storage/driver";
import { transactionError } from "@party-stack/ontology-storage/driver";
import {
    columnLayouts,
    installModule,
    readModuleState,
    retireLayouts,
} from "@party-stack/ontology-storage/module";
import {
    applyQuery,
    and,
    contains,
    cursorOf,
    field,
    eq,
    gt,
    ilike,
    inArray,
    length,
    lt,
    type Query,
} from "@party-stack/ontology-storage/tables";
import { notesUpgradeFixture, runRenameContract } from "@party-stack/ontology-storage/testing";
import { Effect } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { test, expect } from "vitest";
import { compileColumns } from "./columns.js";
import { compileQuery, literal, type Dialect } from "./compiler.js";
import { layer as bridge, type SQLiteDatabase } from "./sqlite.js";
import { make } from "./tables.js";

const property = (name: string, type: TypeDef) => ({ name, type, displayName: name, id: `prop-${name}` });
const group = field("group");
const cost = field("cost");
const tags = field("tags");
const seen = field("seen");
const suffix = field("suffix");
const orderBy = [{ field: group }, { field: cost }];
const queue = defineModule({
    revision: "1",
    ontology: {
        objectTypes: [
            {
                name: "Job",
                primaryKey: "id",
                displayName: "Job",
                pluralDisplayName: "Jobs",
                properties: [
                    property("id", o.string({})),
                    property("group", o.string({})),
                    property("cost", o.double({})),
                    property("enabled", o.boolean({})),
                    property("n", o.integer({})),
                    property("day", o.date({})),
                    property("seen", o.timestamp({})),
                    property("suffix", o.optional({ type: o.string({}) })),
                    property("tags", o.list({ elementType: o.string({}) })),
                ],
            },
        ],
        types: [],
        actionTypes: [],
        linkTypes: [],
        functions: [],
    },
    indexes: [
        { name: "number", objectType: "Job", kind: "ordered", properties: ["n"] },
        { name: "queue", objectType: "Job", kind: "ordered", properties: ["group", "cost"] },
        { name: "recent", objectType: "Job", kind: "ordered", properties: ["seen"] },
        { name: "suffix", objectType: "Job", kind: "ordered", properties: ["suffix"] },
        { name: "labels", objectType: "Job", kind: "membership", property: "tags" },
        { name: "tag-count", objectType: "Job", kind: "size", property: "tags" },
    ],
});
const rows = Array.from({ length: 32 }, (_, n) => {
    const id = `job-${n}`;
    return {
        key: id,
        value: {
            id,
            n,
            cost: (n % 5) * 0.625 - 1.25,
            enabled: n % 2 === 0,
            group: ["A", "😆", "\ue001", "Apollo"][n % 4]!,
            seen: parseInstant(`2026-01-01T00:00:00.0000000${String(n).padStart(2, "0")}Z`),
            day: parsePlainDate("2026-01-01"),
            ...(n % 3 ? { suffix: n === 1 ? "before\0after" : n === 2 ? "\ud800" : "line" } : {}),
            tags: n % 2 ? ["a", "a", "b"] : [],
        },
    };
});

const verify = (dialect: Dialect, maxParameters: number) =>
    Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const prefix = "actual";
        const tables = yield* make({ prefix, maxParameters });
        const installed = yield* installModule({ namespace: "columns", tables, module: queue });
        const info = compileColumns(prefix, columnLayouts(installed)[0]!, dialect);
        const table = compiledModel(installed.model).stores.get(installed.model.objects.Job!)!.table;
        yield* tables.putMany(table, rows);
        const raw = yield* sql<{ data: string }>`SELECT data FROM ${sql(info.name)} LIMIT 1`;
        expect(raw[0]!.data).toContain("tags");
        expect(raw[0]!.data).not.toContain("cost");
        expect(
            yield* sql`SELECT row_key FROM ${sql(`${prefix}_rows`)} WHERE table_name=${table.name}`
        ).toHaveLength(0);
        expect(yield* tables.get(table, rows[3]!.key)).toEqual(rows[3]!.value);
        const selected = applyQuery(rows, { orderBy });
        const after = cursorOf(selected[9]!, { orderBy });
        const window: Query = { orderBy, after, limit: 4 };
        const queries: Query[] = [
            {},
            window,
            { orderBy: [{ field: group }, { field: cost, direction: "desc" }], limit: 4 },
            { where: inArray(cost, [0, 1.25, 3, null, "1.25", undefined]), orderBy },
            { where: lt(field("n"), 3.5), orderBy: [{ field: field("n") }] },
            { where: gt(field("n"), 1e20), orderBy },
            { where: gt(field("n"), cost), orderBy },
            { where: gt(cost, "0"), orderBy },
            { where: gt(cost, -0.125), orderBy: [{ field: cost }], limit: 5, offset: 1 },
            { where: and(eq(group, "😆"), lt(cost, 0)), orderBy },
            { where: contains(tags, "a"), orderBy, limit: 7 },
            { where: gt(length(tags), 2), orderBy: [{ field: seen, direction: "desc" }] },
            { where: eq(length(tags), 0), limit: 2 },
            { orderBy: [{ field: suffix, nulls: "last" }] },
            { where: ilike(group, "a%"), orderBy, limit: 2 },
        ];
        for (const query of queries)
            expect(yield* tables.query(table, query)).toEqual(applyQuery(rows, query));
        expect((yield* tables.storedBytes([table]))[table.name]).toBe(
            rows.reduce((n, row) => n + utf8Bytes(table.encode(row.value)), 0)
        );
        expect(info.indexes.get("queue")!.columns[1]).toBe(info.numeric(cost));
        expect(info.numeric(cost)).toMatch(/^c_/);
        const compiled = compileQuery(dialect, [], window, info);
        expect(compiled.complete).toBe(true);
        expect(compiled.condition).not.toContain("projection");
        if (dialect === "sqlite") {
            const plan = yield* sql.unsafe<{ detail: string }>(
                `EXPLAIN QUERY PLAN SELECT ${info.select} FROM "${info.name}" WHERE table_name=${literal(dialect, table.name)} AND (${compiled.condition}) ORDER BY ${compiled.order}${compiled.pagination}`,
                compiled.params
            );
            expect(plan.map((row) => row.detail).join(" ")).toContain(
                `SEARCH ${info.name} USING INDEX ${info.indexes.get("queue")!.name}`
            );
        }
        expect((yield* tables.getMany(table, ["job-1", "missing", "job-31"])).map((r) => r.key)).toEqual([
            "job-1",
            "job-31",
        ]);
        const duplicate = yield* tables.insert(table, "job-1", { ...rows[1]!.value, tags: ["x"] });
        expect(duplicate).toBe(false);
        yield* tables.put(table, "job-1", { ...rows[1]!.value, tags: ["z"] });
        expect(yield* tables.query(table, { where: contains(tags, "a") })).toHaveLength(15);
        yield* tables.delete(table, "job-1");
        expect(yield* tables.query(table, { where: contains(tags, "z") })).toEqual([]);
        yield* tables.clear(table);
        expect(yield* sql`SELECT row_key FROM ${sql(info.member(tags)!)}`).toEqual([]);
    });

for (const max of [8, 96]) {
    test(`SQLite uses typed columns, exact compound windows and membership (parameters=${max})`, async () => {
        await Effect.runPromise(
            verify("sqlite", max).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })))
        );
    });
    test(`PostgreSQL typed column parity (parameters=${max})`, async () => {
        await Effect.runPromise(verify("pg", max).pipe(Effect.provide(PgliteClient.layer())));
    }, 30000);
}

const evolve = (dialect: Dialect) =>
    Effect.gen(function* () {
        const { v1, contentAndPins } = notesUpgradeFixture;
        const sql = yield* SqlClient.SqlClient;
        const namespace = "evolve";
        const prefix = "evolve";
        const config = { namespace, tables: yield* make({ prefix }) };
        const { tables } = config;
        const before = yield* makeStorageModel({ namespace, ir: v1.ontology });
        const legacy = makeOntologyStorage(before, tables);
        const note = before.objects.Note!;
        yield* legacy.ensureIndex(note, { name: "email", field: field("body"), unique: true });
        const previous = compiledModel(before).stores.get(note)!.table;
        const data = Array.from({ length: 257 }, (_, i) => ({
            key: String(i),
            value: { id: String(i), body: `note-${i}` },
        }));
        yield* tables.putMany(previous, data);
        const first = defineModule({
            ...v1,
            indexes: [{ kind: "ordered", objectType: "Note", properties: ["body"], name: "byBody" }],
        });
        const adopt = { ...config, module: first, adopt: ["1"] };
        yield* Effect.flip(
            installModule({
                ...adopt,
                activate: () => Effect.fail(transactionError("Backend", "simulate activation failure")),
            })
        );
        expect(yield* readModuleState(tables, namespace)).toBeUndefined();
        expect(yield* legacy.get(note, "256")).toEqual(data[256]!.value);
        const installed = yield* installModule(adopt);
        const layout = compileColumns(prefix, columnLayouts(installed)[0]!, dialect);
        const physical = compiledModel(installed.model).stores.get(installed.model.objects.Note!)!.table;
        expect(physical.name).toBe(previous.name);
        expect(
            yield* sql`SELECT row_key FROM ${sql(`${prefix}_rows`)} WHERE table_name=${physical.name}`
        ).toHaveLength(0);
        expect(yield* sql`SELECT row_key FROM ${sql(layout.name)}`).toHaveLength(data.length);
        const restored = yield* make({ prefix });
        expect(yield* restored.query(physical, { orderBy: [{ field: field("body") }] })).toEqual(
            applyQuery(data, { orderBy: [{ field: field("body") }] })
        );
        expect(yield* restored.insert(physical, "new", { id: "new", body: "note-1" })).toBe(false);
        yield* restored.dropIndex(physical, "email");
        expect(yield* restored.insert(physical, "new", { id: "new", body: "note-1" })).toBe(true);
        // A regular index hidden behind the native table is backfilled and
        // removed independently of the module's indexes.
        yield* restored.ensureIndex(physical, { name: "extra", field: field("body") });
        expect(yield* restored.query(physical, { where: ilike(field("body"), "NOTE-1") })).toHaveLength(2);
        yield* restored.dropIndex(physical, "extra");
        const after = yield* installModule({ ...config, module: contentAndPins });
        const store = makeOntologyStorage(after.model, restored);
        expect(yield* store.get(after.model.objects.Note!, "new")).toEqual({
            id: "new",
            content: "note-1",
            pinned: false,
        });
        expect(yield* retireLayouts({ ...config, throughGeneration: 1 })).toBe(1);
        expect(yield* restored.query(physical)).toEqual([]);
        expect(yield* store.query(after.model.objects.Note!)).toHaveLength(258);
    });

const reconcile = (dialect: Dialect) =>
    Effect.gen(function* () {
        const prefix = "register";
        const tables = yield* make({ prefix });
        const first = { revision: "base", ontology: queue.ontology };
        const base = { namespace: "register", tables };
        const active = yield* installModule({ ...base, module: first });
        const table = compiledModel(active.model).stores.get(active.model.objects.Job!)!.table;
        yield* tables.putMany(table, rows);
        const indexed = defineModule({ ...queue, transitions: [{ from: first, id: "add-indexes" }] });
        const installed = yield* installModule({ ...base, module: indexed });
        const current = compileColumns(prefix, columnLayouts(installed)[0]!, dialect);
        expect(table.name).toBe(current.spec.table);
        const page: Query = { where: contains(tags, "b"), orderBy, limit: 8 };
        expect(yield* tables.query(table, page)).toEqual(applyQuery(rows, page));
        const sql = yield* SqlClient.SqlClient;
        expect(yield* sql`SELECT row_key FROM ${sql(current.member(tags)!)}`).toHaveLength(32);
        const remove = defineModule({
            revision: "removed",
            ontology: queue.ontology,
            transitions: [
                { from: { revision: queue.revision, ontology: queue.ontology }, id: "remove-indexes" },
            ],
        });
        const request = { ...base, module: remove };
        yield* Effect.flip(
            installModule({
                ...request,
                activate: () => Effect.fail(transactionError("Backend", "abort after dropping keys")),
            })
        );
        expect(yield* sql`SELECT row_key FROM ${sql(current.member(tags)!)}`).toHaveLength(32);
        expect(yield* tables.query(table, page)).toEqual(applyQuery(rows, page));
        yield* installModule(request);
        expect(yield* tables.query(table, page)).toEqual(applyQuery(rows, page));
        const newer = defineModule({
            ...queue,
            revision: "again",
            transitions: [{ from: { revision: "removed", ontology: queue.ontology }, id: "readd-indexes" }],
        });
        yield* installModule({ ...base, module: newer });
        expect(yield* tables.query(table, page)).toEqual(applyQuery(rows, page));
    });
for (const [name, check] of [
    [
        "rebinds typed and sparse fields without a physical copy",
        (_dialect: Dialect) => Effect.flatMap(make({ prefix: "mapped" }), runRenameContract),
    ],
    ["backfills and retires an adopted table", evolve],
    ["rebuilds native access paths transactionally", reconcile],
] as const) {
    test(`SQLite ${name}`, async () => {
        await Effect.runPromise(
            check("sqlite").pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })))
        );
    });
    test(`PostgreSQL ${name}`, async () => {
        await Effect.runPromise(check("pg").pipe(Effect.provide(PgliteClient.layer())));
    }, 30000);
}

test("a complete document projection crosses the SQLite bridge without the unselected scalar payload", async () => {
    const db = new DatabaseSync(":memory:");
    const statements: string[] = [];
    const client: SQLiteDatabase = {
        prepare: (query) => {
            if (/^SELECT /i.test(query)) statements.push(query);
            return db.prepare(query) as unknown as ReturnType<SQLiteDatabase["prepare"]>;
        },
        exec: (query) => db.exec(query),
    };
    try {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const prefix = "project";
                    const tables = yield* make({ prefix });
                    const owner = yield* ownedFixture({ namespace: "doc", tables, module: queue });
                    const layout = compileColumns(prefix, columnLayouts(owner.installation!)[0]!, "sqlite");
                    yield* owner.storage.transaction((tx) =>
                        tx.append(
                            "Job",
                            rows.map((r) => r.value)
                        )
                    );
                    const from = { binding: "job", source: { objectType: "Job" } };
                    statements.length = 0;
                    const result = yield* owner.query({
                        select: [
                            q.sub("items", {
                                from,
                                select: [q.selectField("label", q.field("job", "suffix"))],
                            }),
                        ],
                    });
                    expect(result).toEqual({
                        items: applyQuery(rows, {}).map((row) => ({ label: row.value.suffix })),
                    });
                    const physical = statements.find(
                        (s) => s.includes(`FROM "${layout.name}"`) && s.includes("ORDER BY")
                    );
                    expect(physical).toContain(layout.project(["id", "suffix"]));
                    expect(physical).not.toContain(layout.select);
                    const snapshot = yield* owner.query(objectSubset("Job"));
                    expect(snapshot.rows).toEqual(applyQuery(rows, {}));
                }).pipe(Effect.provide(bridge(client)))
            )
        );
    } finally {
        db.close();
    }
});
