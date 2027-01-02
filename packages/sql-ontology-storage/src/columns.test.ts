import { DatabaseSync } from "node:sqlite";
import * as PgliteClient from "@effect/sql-pglite/PgliteClient";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { queryData, readObjects } from "@party-stack/ontology-backend";
import { policyView } from "@party-stack/ontology-backend/policy";
import { executeQuery, type QueryReader } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import {
    inputPath,
    membershipCheck,
    Expression,
    implementOntology,
    Type,
    type TypeDef,
    type QueryDocument,
} from "@party-stack/ontology-spec";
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
    Table,
    applyQuery,
    and,
    contains,
    cursorOf,
    field,
    eq,
    ne,
    not,
    lte,
    gte,
    gt,
    ilike,
    inArray,
    length,
    lt,
    type Query,
} from "@party-stack/ontology-storage/tables";
import { notesUpgradeFixture, runRenameContract } from "@party-stack/ontology-storage/testing";
import { Arbitrary, Effect, Schema } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { test, expect } from "vitest";
import { compileColumns, identifier, indexKeys } from "./columns.js";
import { compileQuery, literal, type Dialect } from "./compiler.js";
import { inspectIndex } from "./postgres-index.js";
import { layer as bridge, type SQLiteDatabase } from "./sqlite.js";
import { make } from "./tables.js";

const property = (name: string, type: TypeDef) => ({ name, type, displayName: name, id: `prop-${name}` });
const group = field("group");
const cost = field("cost");
const tags = field("tags");
const seen = field("seen");
const suffix = field("suffix");
const orderBy = [{ field: group }, { field: cost }];
const queue = implementOntology(
    {
        objectTypes: [
            {
                name: "Job",
                primaryKey: "id",
                displayName: "Job",
                pluralDisplayName: "Jobs",
                properties: [
                    property("id", Type.string({})),
                    property("group", Type.string({})),
                    property("cost", Type.double({})),
                    property("enabled", Type.boolean({})),
                    property("n", Type.integer({})),
                    property("day", Type.date({})),
                    property("seen", Type.timestamp({})),
                    property("priority", Type.optional({ type: Type.integer({}) })),
                    property("budget", Type.optional({ type: Type.double({}) })),
                    property("billable", Type.optional({ type: Type.boolean({}) })),
                    property("suffix", Type.optional({ type: Type.string({}) })),
                    property("scores", Type.optional(Type.list(Type.integer()))),
                    property("tags", Type.list({ elementType: Type.string({}) })),
                ],
            },
        ],
        types: [],
        actionTypes: [],
        linkTypes: [],
        functions: [],
    },
    {
        revision: "1",

        indexes: [
            {
                name: "priority",
                objectType: "Job",
                kind: "ordered",
                expressions: [inputPath("priority"), inputPath("billable")],
            },
            { name: "number", objectType: "Job", kind: "ordered", expressions: [inputPath("n")] },
            {
                name: "queue",
                objectType: "Job",
                kind: "ordered",
                expressions: [inputPath("group"), inputPath("cost")],
            },
            { name: "recent", objectType: "Job", kind: "ordered", expressions: [inputPath("seen")] },
            { name: "suffix", objectType: "Job", kind: "ordered", expressions: [inputPath("suffix")] },
            { name: "labels", objectType: "Job", kind: "membership", expression: inputPath("tags") },
            {
                name: "score-count",
                objectType: "Job",
                kind: "ordered",
                expressions: [Expression.length(inputPath("scores"))],
            },
            {
                name: "tag-count",
                objectType: "Job",
                kind: "ordered",
                expressions: [Expression.length({ expression: inputPath("tags") })],
            },
        ],
    }
);
const rows = Array.from({ length: 32 }, (_, n) => {
    const id = `job-${n}`;
    return {
        key: id,
        value: {
            id,
            n,
            cost: (n % 5) * 0.625 - 1.25,
            enabled: n % 2 === 0,
            ...(n % 3 ? { priority: (n % 5) - 2 } : {}),
            ...(n % 4 ? { budget: n % 2 ? -1.25 : 3 } : {}),
            ...(n % 5 ? { billable: n % 2 === 0 } : {}),
            group: ["A", "😆", "\ue001", "Apollo"][n % 4]!,
            seen: parseInstant(`2026-01-01T00:00:00.0000000${String(n).padStart(2, "0")}Z`),
            day: parsePlainDate("2026-01-01"),
            ...(n % 3 ? { suffix: n === 1 ? "before\0after" : n === 2 ? "\ud800" : "line" } : {}),
            ...(n % 3 ? { scores: n % 2 ? [1, 2, 3] : [] } : {}),
            tags: n === 17 ? ["a", "a", "bad\0text\ud800"] : n % 2 ? ["a", "a", "b"] : [],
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
        expect(raw[0]!.data).not.toContain("tags");
        expect(raw[0]!.data).not.toContain("cost");
        expect(
            yield* sql`SELECT row_key FROM ${sql(`${prefix}_rows`)} WHERE table_name=${table.name}`
        ).toHaveLength(0);
        expect(yield* tables.get(table, rows[3]!.key)).toEqual(rows[3]!.value);
        const scores = field("scores");
        const index = info.indexes.get("score-count")!;
        const plan = compileQuery(dialect, [], { where: gt(length(scores), 2) }, info);
        const func = dialect === "pg" ? "cardinality(" : "json_array_length(";
        expect(indexKeys(index)).toContain(func);
        expect(plan.condition).toContain(func);
        expect(plan.complete).toBe(true);
        if (dialect === "pg") {
            expect(yield* inspectIndex(sql, info.name, index.name, index)).toBe("ready");
            expect(
                yield* Effect.isFailure(
                    inspectIndex(sql, info.name, index.name, { ...index, lengths: undefined })
                )
            ).toBe(true);
            expect(info.length(tags)).toBeUndefined();
        } else {
            const result = yield* sql.unsafe<{ detail: string }>(
                "EXPLAIN QUERY PLAN SELECT row_key FROM " +
                    identifier(info.name) +
                    " WHERE " +
                    plan.condition,
                plan.params
            );
            expect(result.map((row) => row.detail).join(" ")).toContain("INDEX " + index.name);
            expect(info.length(tags)).toBeDefined();
        }
        for (const where of [
            eq(scores, undefined),
            ne(scores, null),
            eq(length(scores), 0),
            lt(length(scores), 0.5),
            gt(1e20, length(scores)),
            not(gt(length(scores), 1)),
            eq(length(tags), 3),
        ]) {
            expect(yield* tables.query(table, { where })).toEqual(applyQuery(rows, { where }));
        }
        const priority = field("priority"),
            billable = field("billable"),
            budget = field("budget");
        const keys = info.indexes.get("priority")!;
        expect(keys.columns).toEqual([
            info.nativeKey(priority)?.column,
            info.nativeKey(billable)?.column,
            "row_key",
        ]);
        expect(keys.columns[0]).toMatch(/^c_/);
        expect(keys.columns[1]).toMatch(/^c_/);
        if (dialect === "pg") {
            expect(yield* inspectIndex(sql, info.name, keys.name, keys)).toBe("ready");
            expect(
                yield* Effect.isFailure(inspectIndex(sql, info.name, keys.name, { ...keys, nullsFirst: [] }))
            ).toBe(true);
        }
        if (maxParameters > 8) {
            const predicates = [
                not(eq(priority, 1)),
                not(inArray(priority, [1, 2, null])),
                inArray(priority, [null, false, -1, undefined]),
                not(eq(billable, true)),
                inArray(billable, [undefined, false, 0]),
                not(lt(false, billable)),
                eq(field("enabled"), billable),
            ];
            for (const compare of [eq, ne, gt, lt, lte, gte]) {
                for (const test of [
                    compare(priority, budget),
                    compare(1, priority),
                    compare(priority, undefined),
                    compare(null, priority),
                    compare(billable, false),
                ])
                    predicates.push(test, not(test));
            }
            for (const where of predicates) {
                const query = { where, limit: 11 };
                const plan = compileQuery(dialect, [], query, info);
                expect(plan.complete).toBe(true);
                expect(plan.condition).not.toContain("projection");
                expect(yield* tables.query(table, query)).toEqual(applyQuery(rows, query));
            }
            for (const direction of ["asc", "desc"] as const)
                for (const nulls of [undefined, "first", "last"] as const) {
                    const orderBy = [
                        { field: priority, direction, nulls },
                        { field: billable, direction: "desc" as const },
                        { field: budget },
                    ];
                    const ordered = applyQuery(rows, { orderBy });
                    for (const offset of [-1, 0, 3, 7, 10, 19, 21, 25, 30, 31]) {
                        const after = offset < 0 ? undefined : cursorOf(ordered[offset]!, { orderBy });
                        const query = { orderBy, after, limit: 6 };
                        const native = compileQuery(dialect, [], query, info);
                        expect(native.complete).toBe(true);
                        expect(native.order).toContain("NULLS");
                        expect(yield* tables.query(table, query)).toEqual(
                            ordered.slice(offset + 1, offset + 7)
                        );
                    }
                }
        }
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
        expect(info.indexes.get("queue")!.columns[1]).toBe(info.nativeKey(cost)?.column);
        expect(info.nativeKey(cost)?.column).toMatch(/^c_/);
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
        const first = implementOntology(v1.ontology, {
            ...v1,
            indexes: [
                { kind: "ordered", objectType: "Note", expressions: [inputPath("body")], name: "byBody" },
            ],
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
        const indexed = implementOntology(queue.ontology, {
            ...queue,
            migrations: [{ from: first, id: "add-indexes" }],
        });
        const installed = yield* installModule({ ...base, module: indexed });
        const current = compileColumns(prefix, columnLayouts(installed)[0]!, dialect);
        expect(table.name).toBe(current.spec.table);
        const page: Query = { where: contains(tags, "b"), orderBy, limit: 8 };
        expect(yield* tables.query(table, page)).toEqual(applyQuery(rows, page));
        const sql = yield* SqlClient.SqlClient;
        expect(yield* sql`SELECT row_key FROM ${sql(current.member(tags)!)}`).toHaveLength(32);
        const remove = implementOntology(queue.ontology, {
            revision: "removed",

            migrations: [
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
        const newer = implementOntology(queue.ontology, {
            ...queue,
            revision: "again",
            migrations: [{ from: { revision: "removed", ontology: queue.ontology }, id: "readd-indexes" }],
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
                    const result = yield* queryData(owner, {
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
                    const snapshot = yield* readObjects(owner, objectSubset("Job"));
                    expect(snapshot.rows).toEqual(applyQuery(rows, {}));
                }).pipe(Effect.provide(bridge(client)))
            )
        );
    } finally {
        db.close();
    }
});

const grouped = (key: string | undefined, threshold: number, floatingPoint = false): QueryDocument => ({
    select: [
        q.sub("results", {
            from: { source: { objectType: "Job" }, binding: "j" },
            groupBy: { binding: "g", keys: key ? [{ name: "bucket", expression: q.field("j", key) }] : [] },
            where: q.gt(q.field("j", "n"), q.literal(threshold)),
            orderBy: [{ expression: q.count(), direction: "desc" }],
            select: [
                ...(key ? [q.selectField("bucket", q.field("g", "bucket"))] : []),
                q.selectField("count", q.count()),
                q.selectField("idCount", q.count(q.field("j", "id"), { distinct: true })),
                q.selectField(
                    "suffixCount",
                    q.count(q.field("j", "suffix"), {
                        distinct: true,
                        where: q.lt(q.field("j", "cost"), q.literal(0.5)),
                    })
                ),
                q.selectField("low", q.min(q.field("j", "suffix"))),
                q.selectField("high", q.max(q.field("j", "cost"))),
                q.selectField("budgetMinimum", q.min(q.field("j", "budget"))),
                q.selectField("ballots", q.count(q.field("j", "billable"), { distinct: true })),
                q.selectField("sumPriorities", q.sum(q.field("j", "priority"))),
                q.selectField("total", q.sum(q.field("j", floatingPoint ? "cost" : "n"))),
                q.selectField(
                    "mean",
                    q.avg(q.field("j", "n"), { where: q.gt(q.field("j", "cost"), q.literal(-0.75)) })
                ),
            ],
        }),
    ],
});

test.each(["pg", "sqlite"] as const)(
    "%s performs exact aggregate reads, declines unsafe measures and honors policy",
    async (dialect) => {
        const verify = Effect.gen(function* () {
            const tables = yield* make({ prefix: "reduced" });
            const owner = yield* ownedFixture({
                namespace: "reduced",
                tables,
                module: {
                    ...queue,
                    indexes: queue.indexes.filter((index) => index.name !== "suffix"),
                },
            });
            const model = owner.installation!.model;
            const jobs = compiledModel(model).stores.get(model.objects.Job!)!.table;
            const lazy = { name: 'query:scalar:["suffix"]', field: suffix };
            yield* tables.ensureIndex(jobs, lazy, { automatic: true });
            const usage = tables
                .indexes(jobs)
                .pipe(Effect.map((all) => all.find((i) => i.name === lazy.name)!.usage!));
            yield* owner.storage.transaction((tx) =>
                tx.append(
                    "Job",
                    rows.map((r) => r.value)
                )
            );
            const source = { objectType: "Job" };
            const ir = queue.ontology;
            let groups = 0,
                scans = 0;
            const run = (doc: QueryDocument, reference = false, restricted = false) =>
                owner.storage.read((tx) =>
                    Effect.gen(function* () {
                        const reader: QueryReader = {
                            ir,
                            loadSubset: (type, scan, select) => {
                                scans++;
                                return tx.loadSubset(type, scan, select);
                            },
                            aggregate: (name, query) =>
                                tx.aggregate!(name, query).pipe(
                                    Effect.tap((result) =>
                                        Effect.sync(() => {
                                            if (result) groups++;
                                        })
                                    )
                                ),
                        };
                        const policy = restricted
                            ? yield* policyView(
                                  {
                                      ...reader,
                                      ir: {
                                          ...ir,
                                          policy: {
                                              objects: {
                                                  select: [
                                                      q.sub("visible", {
                                                          from: { source, binding: "job" },
                                                          where: q.eq(
                                                              q.field("job", "enabled"),
                                                              q.literal(true)
                                                          ),
                                                          select: ir.objectTypes[0]!.properties.map(
                                                              ({ name }) =>
                                                                  q.selectField(name, q.field("job", name))
                                                          ),
                                                      }),
                                                  ],
                                              },
                                          },
                                      },
                                  },
                                  {}
                              )
                            : undefined;
                        return (yield* executeQuery(doc, {
                            reader: policy?.reader ?? reader,
                            canReadProperty: policy?.canReadProperty,
                            strategy: reference ? "reference" : "planned",
                        })).value;
                    })
                );
            for (const key of [
                "group",
                "suffix",
                "enabled",
                "n",
                "priority",
                "billable",
                "budget",
                undefined,
            ]) {
                for (const threshold of [-1, 15, 50]) {
                    const doc = grouped(key, threshold);
                    const expected = yield* run(doc, true);
                    groups = scans = 0;
                    const before = yield* usage;
                    expect(yield* run(doc)).toEqual(expected);
                    expect((yield* usage).reads).toBe(before.reads + 1);
                    expect({ groups, scans }, JSON.stringify({ key, threshold })).toEqual({
                        groups: 1,
                        scans: 0,
                    });
                    expect(yield* queryData(owner, doc)).toEqual(expected);
                }
            }
            const local = grouped("group", 0, true);
            groups = scans = 0;
            expect(yield* run(local)).toEqual(yield* run(local, true));
            expect({ groups, scans }).toEqual({ groups: 0, scans: 2 });
            const protectedQuery = grouped(undefined, -1);
            expect(yield* run(protectedQuery, false, true)).toEqual(yield* run(protectedQuery, true, true));
            expect(groups).toBe(0);
            const authorized = (yield* run(protectedQuery, false, true)).results;
            expect(authorized).toMatchObject([{ count: 16 }]);
        });
        await Effect.runPromise(
            dialect === "sqlite"
                ? Effect.scoped(verify).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })))
                : Effect.scoped(verify).pipe(Effect.provide(PgliteClient.layer()))
        );
    },
    30000
);

test.each(["sqlite", "pg"] as const)(
    "%s moves old optional sort columns to native B-trees transactionally",
    async (dialect) => {
        const migrate = Effect.gen(function* () {
            const prefix = "nullable";
            const tables = yield* make({ prefix });
            const sql = yield* SqlClient.SqlClient;
            const table = Table.make<{ id: string; rank?: number; flag?: boolean; scores?: number[] }>({
                name: "entry",
                keyField: "id",
            });
            const spec = {
                table: table.name,
                primaryKey: "id",
                columns: [
                    { name: "id", id: "id", kind: "string", optional: false },
                    { name: "rank", id: "rank", kind: "integer", optional: true },
                    { name: "flag", id: "flag", kind: "boolean", optional: true },
                    {
                        name: "scores",
                        id: "scores",
                        kind: "encoded",
                        optional: true,
                        element: { kind: "integer" },
                    },
                ],
                indexes: [
                    { name: "count", kind: "ordered", keys: [{ property: "scores", size: true }] },
                    {
                        name: "order",
                        objectType: "Entry",
                        kind: "ordered",
                        keys: [
                            { property: "rank", size: false },
                            { property: "flag", size: false },
                        ],
                    },
                ],
            } as const;
            // Set up a pre-native order descriptor, then use the real writer. A
            // reader must keep using that format until the new DDL commits.
            const initial = compileColumns(prefix, spec, dialect, false, false);
            const old = initial.indexes.get("order")!;
            const metadata = sql(prefix + "_definitions");
            const relation = identifier(initial.name);
            // Older deployments wrote the module's property index verbatim.
            const previous = JSON.stringify({
                ...spec,
                indexes: [
                    { name: "count", kind: "length", property: "scores" },
                    { name: "order", objectType: "Entry", kind: "ordered", properties: ["rank", "flag"] },
                ],
                ...(dialect === "pg" && { postgresFormat: 2 }),
            });
            yield* sql.unsafe(
                `CREATE TABLE ${relation} (table_name TEXT, row_key TEXT PRIMARY KEY, data TEXT, projection ${dialect === "pg" ? "JSONB" : "TEXT"},stored_bytes INTEGER,${Array.from(initial.columns, ([field, type]) => identifier(field) + " " + type).join(",")})`
            );
            yield* sql.unsafe(`CREATE INDEX ${identifier(old.name)} ON ${relation} (${indexKeys(old)})`);
            const count = initial.indexes.get("count")!;
            yield* sql.unsafe(
                "CREATE INDEX " + identifier(count.name) + " ON " + relation + " (" + indexKeys(count) + ")"
            );
            yield* sql`INSERT INTO ${metadata} (table_name,index_name,data) VALUES (${table.name},'',${previous})`;
            const values = [
                { id: "n", rank: -3, scores: [1, 2] },
                { id: "b", rank: 2, flag: false, scores: [] },
                { id: "a" },
                { id: "c", rank: 2, flag: true },
                { id: "d", flag: false },
            ].map((value) => ({ key: value.id, value }));
            yield* tables.putMany(table, values);
            const orderBy = [{ field: field("rank") }, { field: field("flag") }];
            const check = Effect.gen(function* () {
                const query = { where: eq(length(field("scores")), 2) };
                expect(yield* tables.query(table, query)).toEqual(applyQuery(values, query));
                const expected = applyQuery(values, { orderBy });
                expect(yield* tables.query(table, { orderBy })).toEqual(expected);
                for (let i = 0; i < expected.length; i++)
                    expect(
                        yield* tables.query(table, {
                            orderBy,
                            after: cursorOf(expected[i]!, { orderBy }),
                            limit: 2,
                        })
                    ).toEqual(expected.slice(i + 1, i + 3));
            });
            yield* check;
            const description = sql<{
                data: string;
            }>`SELECT data FROM ${metadata} WHERE table_name=${table.name} AND index_name=''`;
            yield* Effect.flip(
                tables.transaction((tx) =>
                    Effect.andThen(
                        tx.prepareColumns!(spec),
                        Effect.fail(transactionError("Backend", "rollback"))
                    )
                )
            );
            expect((yield* description)[0]!.data).toBe(previous);
            yield* check;
            yield* tables.transaction((tx) => tx.prepareColumns!(spec));
            expect(JSON.parse((yield* description)[0]!.data)).toMatchObject({
                scalarFormat: 1,
                listFormat: 1,
            });
            yield* check;
            const current = compileColumns(prefix, spec, dialect);
            expect(current.length(field("scores"))).toBeDefined();
            const actual = yield* sql.unsafe(`SELECT * FROM ${relation} LIMIT 1`);
            expect(Object.keys(actual[0]!).some((name) => name.startsWith("s_"))).toBe(false);
            const path = current.indexes.get("order")!;
            expect(path.name).not.toBe(old.name);
            const insertion = { id: "late", rank: 0, scores: [4, 5] };
            yield* tables.put(table, insertion.id, insertion);
            values.push({ key: insertion.id, value: insertion });
            yield* check;
        });
        await Effect.runPromise(
            dialect === "sqlite"
                ? migrate.pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })))
                : migrate.pipe(Effect.provide(PgliteClient.layer()))
        );
    },
    30000
);

test.each(["pg", "sqlite"] as const)(
    "%s computes checked casts after the exact window and never bypasses grants",
    async (dialect) => {
        const verify = Effect.gen(function* () {
            const tables = yield* make({ prefix: "casts" });
            const owner = yield* ownedFixture({ namespace: "casts", tables, module: queue });
            const text = [
                "-2147483648",
                "2147483647",
                "-000",
                "0",
                "000000000000000001",
                "0042",
                undefined,
                "123abc",
                "2147483648",
                "-2147483649",
                "-",
                "+1",
                " 1",
                "1.1",
                "1e2",
                "12\u00003",
                "１２",
                "123\n",
                "",
                "9".repeat(200),
            ];
            const values = text.map((value, n) => ({
                ...rows[n]!.value,
                id: "task-" + n,
                group: n % 2 ? "true" : "false",
                suffix: value,
            }));
            yield* owner.storage.transaction((tx) => tx.append("Job", values));
            const column = (field: string) => q.field("j", field);
            const request = (
                offset: number,
                limit: number,
                additional: q.QuerySelection[] = [],
                direction: "asc" | "desc" = "asc",
                skip?: number
            ): QueryDocument => ({
                select: [
                    q.sub("items", {
                        from: { source: { objectType: "Job" }, binding: "j" },
                        ...(skip !== undefined && { where: q.gt(column("n"), q.literal(skip)) }),
                        orderBy: [{ expression: column("n"), direction }],
                        page: { offset, limit },
                        select: [
                            q.selectField("key", column("id")),
                            q.selectField("original", column("suffix")),
                            q.selectField("amount", q.cast(column("suffix"), "integer")),
                            q.selectField("nText", q.cast(column("n"), "string")),
                            q.selectField("bText", q.cast(column("billable"), "string")),
                            q.selectField("flag", q.cast(column("group"), "boolean")),
                            q.selectField("value", q.cast(column("priority"), "double")),
                            q.selectField("pinned", q.literal(false)),
                            ...additional,
                        ],
                    }),
                ],
            });
            let native = 0;
            const evaluate = (
                document: QueryDocument,
                strategy: "planned" | "reference",
                restricted = false
            ) =>
                owner.storage.read((tx) =>
                    Effect.gen(function* () {
                        const reader: QueryReader = {
                            ir: queue.ontology,
                            loadSubset: (type, scan, select) => tx.loadSubset(type, scan, select),
                            projectRows: (...args) =>
                                tx.projectRows!(...args).pipe(
                                    Effect.tap((projected) =>
                                        Effect.sync(() => {
                                            if (projected) native++;
                                        })
                                    )
                                ),
                        };
                        if (!restricted) return (yield* executeQuery(document, { strategy, reader })).value;
                        // Even requesting the entire table must never run a conversion
                        // on the malformed values hidden from this principal.
                        const visible = q.sub("visible", {
                            from: { source: { objectType: "Job" }, binding: "j" },
                            where: q.lt(column("n"), q.literal(7)),
                            select: queue.ontology.objectTypes[0]!.properties.map(({ name }) =>
                                q.selectField(name, column(name))
                            ),
                        });
                        const policy = yield* policyView(
                            {
                                ...reader,
                                ir: { ...reader.ir, policy: { objects: { select: [visible] } } },
                            },
                            {}
                        );
                        return (yield* executeQuery(document, {
                            strategy,
                            reader: policy.reader,
                            canReadProperty: policy.canReadProperty,
                        })).value;
                    })
                );
            const good = request(0, 7);
            expect(yield* evaluate(good, "planned")).toEqual(yield* evaluate(good, "reference"));
            expect(native).toBe(1);
            const all = request(0, values.length);
            expect(yield* evaluate(all, "planned", true)).toEqual(yield* evaluate(good, "reference"));
            expect(native).toBe(1);
            const mixed = request(1, 1, [q.selectField("list", column("tags"))]);
            expect(yield* evaluate(mixed, "planned")).toEqual(yield* evaluate(mixed, "reference"));
            expect(native).toBe(1);
            expect(yield* queryData(owner, good)).toEqual(yield* evaluate(good, "reference"));
            for (let offset = 7; offset < values.length; offset++) {
                const page = request(offset, 1);
                expect((yield* Effect.flip(evaluate(page, "reference"))).kind).toBe("InvalidRequest");
                expect((yield* Effect.flip(evaluate(page, "planned"))).kind).toBe("InvalidRequest");
            }
            // Vary the page across the good/bad boundary in both directions.
            // A native cast must fail exactly when the evaluator touches a bad row.
            const position = Arbitrary.schema(
                Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: values.length }))
            );
            const run = (page: QueryDocument, strategy: "planned" | "reference") =>
                evaluate(page, strategy).pipe(
                    Effect.match({
                        onFailure: (error) => ({ error: error.kind }),
                        onSuccess: (value) => ({ value }),
                    })
                );
            const checked = yield* Arbitrary.checkEffect(
                Arbitrary.all([position, position, position, Arbitrary.schema(Schema.Boolean)]),
                ([offset, limit, skip, desc]) =>
                    Effect.gen(function* () {
                        const page = request(offset, limit, [], desc ? "desc" : "asc", skip - 1);
                        const actual = yield* run(page, "planned");
                        const expected = yield* run(page, "reference");
                        expect(actual).toEqual(expected);
                    }).pipe(Effect.as(true), Effect.catchDefect(Effect.fail)),
                { runs: 60 }
            );
            expect(Arbitrary.formatCheckFailure(checked)).toBeUndefined();
        });
        await Effect.runPromise(
            dialect === "sqlite"
                ? Effect.scoped(verify).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })))
                : Effect.scoped(verify).pipe(Effect.provide(PgliteClient.layer()))
        );
    },
    30000
);

test("PostgreSQL enforces integer membership domains for named types", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const prefix = "checked";
            const tables = yield* make({ prefix });
            const module = implementOntology(
                {
                    types: [{ name: "Rank", type: Type.integer({ checks: [membershipCheck([-2, 0, 3])] }) }],
                    objectTypes: [
                        {
                            name: "Item",
                            displayName: "Item",
                            pluralDisplayName: "Items",
                            primaryKey: "id",
                            properties: [
                                property("id", Type.string()),
                                property("rank", Type.reference("Rank")),
                            ],
                        },
                    ],
                    linkTypes: [],
                    functions: [],
                    actionTypes: [],
                },
                { revision: "1" }
            );
            const schema = yield* installModule({ tables, namespace: "checked", module });
            const layout = columnLayouts(schema)[0]!;
            expect(layout.columns.find((c) => c.name === "rank")?.domain?.values).toEqual([-2, 0, 3]);
            const info = compileColumns(prefix, layout, "pg");
            const [domain] = info.domains.keys();
            expect(domain).toBeDefined();
            const cast = (n: number) => sql`SELECT ${n}::${sql(domain!)}::integer AS value`;
            expect(yield* cast(-2)).toEqual([{ value: -2 }]);
            expect(yield* cast(0)).toEqual([{ value: 0 }]);
            expect(yield* Effect.isFailure(cast(1))).toBe(true);
        }).pipe(Effect.provide(PgliteClient.layer()))
    );
}, 30000);
