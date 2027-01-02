import * as PgClient from "@effect/sql-pg/PgClient";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import * as q from "@party-stack/ontology-spec/query/ir";
import { Table, field, contains, length, eq } from "@party-stack/ontology-storage/tables";
import { Effect, Redacted, type Layer } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { expect, inject, test } from "vitest";
import { make } from "./tables.js";
import type { ColumnLayout } from "@party-stack/ontology-storage/driver";

const url = inject("postgresUrl");
const item = Table.make<{ id: string; tags: string[]; score?: number }>({ name: "Item" });
const user = Table.make<{ id: string }>({ name: "User" });
const relation: ColumnLayout = {
    table: item.name,
    objectType: "Item",
    primaryKey: "id",
    columns: [
        { id: "id", name: "id", kind: "string", optional: false },
        { id: "tags", name: "tags", kind: "encoded", optional: false, element: { kind: "string" } },
    ],
    indexes: [
        { name: "tag", kind: "membership", keys: [{ property: "tags", size: false }] },
        { name: "length", kind: "ordered", keys: [{ property: "tags", size: true }] },
        { name: "id", kind: "ordered", keys: [{ property: "id", size: false }] },
    ],
};
const revised: ColumnLayout = {
    ...relation,
    columns: [...relation.columns, { id: "score", name: "score", kind: "integer", optional: true }],
};
const tag = (label: string) => ({ where: contains(field("tags"), label) });
const unique = { name: "id", field: field("id"), unique: true };
const scan = {
    select: [
        q.sub("items", {
            from: { source: { objectType: "Item" }, binding: "item" },
            select: [q.selectField("tags", q.field("item", "tags"))],
        }),
    ],
};

for (const dialect of ["sqlite", "pg"] as const) {
    const provide: Layer.Layer<SqlClient.SqlClient, unknown> =
        dialect === "pg"
            ? PgClient.layer({ url: Redacted.make(url) })
            : SqliteClient.layer({ filename: ":memory:" });
    test(`${dialect} batches projection backfills and erasure across pages without crossing instances`, async () => {
        await Effect.runPromise(
            Effect.gen(function* () {
                const prefix = "b_" + crypto.randomUUID().replaceAll("-", "");
                const a = yield* make({ prefix, instance: "left", maxParameters: 8 });
                const b = yield* make({ prefix, instance: "right", maxParameters: 8 });
                const data = Array.from({ length: 263 }, (_, i) => ({
                    key: String(i),
                    value: {
                        id: String(i),
                        tags: i % 3 === 0 ? ["a", "b", "b"] : i % 3 === 1 ? ["other"] : [],
                    },
                }));
                for (const side of [a, b]) {
                    yield* side.putMany(item, data);
                    yield* side.ensureIndex(item, { name: "tags", field: field("tags"), multiEntry: true });
                    yield* side.ensureIndex(item, unique);
                    expect((yield* side.query(item, tag("a"))).length).toBe(88);
                    expect(yield* side.query(item, { where: eq(field("id"), "262") })).toEqual([data[262]]);
                }
                const keys = [...data.map((row) => row.key).reverse(), "absent", "3"];
                const matches = [...data].reverse().concat(data[3]!);
                expect(yield* a.getMany(item, keys)).toEqual(matches);
                const erase = a.transaction((tx) =>
                    Effect.gen(function* () {
                        expect(yield* tx.getMany(item, keys)).toEqual(matches);
                        yield* tx.deleteMany!(item, keys);
                    })
                );
                yield* erase;
                expect(yield* a.query(item, tag("a"))).toEqual([]);
                expect(yield* b.getMany(item, keys)).toEqual(matches);
                expect(yield* a.insert(item, "old-key", data[3]!.value)).toBe(true);
                expect(yield* b.insert(item, "old-key", data[3]!.value)).toBe(false);
            }).pipe(Effect.scoped, Effect.provide(provide))
        );
    }, 30_000);
    test(`${dialect} scopes transactions, indexes and shape retirement to a logical instance`, async () => {
        await Effect.runPromise(
            Effect.gen(function* () {
                const prefix = "s_" + crypto.randomUUID().replaceAll("-", "");
                const sql = yield* SqlClient.SqlClient;
                const physical = (kind: string) =>
                    dialect === "pg"
                        ? sql`SELECT relname FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND right(relname,5) <> '_pkey' AND starts_with(relname,${prefix.slice(0, 20) + "_" + kind + "_"})`
                        : sql`SELECT name FROM sqlite_master WHERE name GLOB ${prefix.slice(0, 20) + "_" + kind + "_*"}`;
                const concurrency = dialect === "pg" ? ("unbounded" as const) : 1;
                const open = (instance: string) => make({ prefix, instance, maxParameters: 8 });
                const [a, b] = yield* Effect.all([open("a"), open(`a","Item`)], { concurrency });
                // The same definitions and keys exist on both sides. Registering
                // generic indexes must not allocate one physical index per instance.
                yield* Effect.forEach([a, b], (s) => s.ensureIndex(user, unique), { concurrency });
                expect(yield* physical("i")).toHaveLength(2);
                for (const s of [a, b]) {
                    expect(yield* s.insert(user, "key", { id: "common" })).toBe(true);
                    expect(yield* s.insert(user, "conflict", { id: "common" })).toBe(false);
                    expect(yield* s.allocateRevision("log")).toBe(1);
                }
                if (dialect === "pg") {
                    const again = yield* open("a");
                    const writes = yield* Effect.all(
                        [a.insert(user, "r1", { id: "race" }), again.insert(user, "r2", { id: "race" })],
                        { concurrency }
                    );
                    expect(writes.sort()).toEqual([false, true]);
                    expect(yield* b.insert(user, "r1", { id: "race" })).toBe(true);
                }
                expect(yield* a.allocateRevision("log", 10)).toBe(11);
                expect(yield* b.allocateRevision("log")).toBe(2);
                expect(yield* physical("rev")).toHaveLength(0);
                yield* a.dropIndex(user, unique.name);
                expect(yield* a.insert(user, "conflict", { id: "common" })).toBe(true);
                expect(yield* b.insert(user, "conflict", { id: "common" })).toBe(false);
                expect(yield* physical("i")).toHaveLength(2);
                yield* b.dropIndex(user, unique.name);
                expect(yield* physical("i")).toHaveLength(0);
                // Move existing generic data into one native relation.
                const tiny = { id: "same", tags: ["a"] };
                const large = { id: "same", tags: ["b", "b", "long".repeat(50)] };
                yield* a.put(item, "same", tiny);
                yield* b.put(item, "same", large);
                const install = (s: typeof a, layout: ColumnLayout) =>
                    s.transaction((tx) => tx.prepareColumns!(layout));
                yield* Effect.forEach([a, b], (s) => install(s, relation), { concurrency });
                expect(yield* physical("o")).toHaveLength(1);
                expect(yield* physical("a")).toHaveLength(2);
                expect(yield* a.query(item, tag("b"))).toEqual([]);
                expect(yield* b.query(item, tag("a"))).toEqual([]);
                expect(yield* a.query(item, tag("a"))).toEqual([{ key: "same", value: tiny }]);
                expect(yield* b.query(item, { where: eq(length(field("tags")), 3) })).toEqual([
                    { key: "same", value: large },
                ]);
                expect(yield* a.query(scan, { sources: { Item: item } })).toEqual({
                    items: [{ tags: tiny.tags }],
                });
                expect(yield* b.query(scan, { sources: { Item: item } })).toEqual({
                    items: [{ tags: large.tags }],
                });
                expect((yield* a.storedBytes([item])).Item).toBeLessThan(
                    (yield* b.storedBytes([item])).Item!
                );
                yield* a.transaction((tx) =>
                    Effect.gen(function* () {
                        expect(
                            yield* tx.semijoin!(item, {}, [
                                { table: item, rootKey: "id", relatedKey: "id", ...tag("b") },
                            ])
                        ).toEqual([]);
                        expect(
                            yield* tx.semijoin!(item, {}, [
                                { table: item, rootKey: "id", relatedKey: "id", ...tag("a") },
                            ])
                        ).toEqual([{ key: "same", value: tiny }]);
                        expect(
                            yield* tx.aggregate!(item, {
                                keys: [],
                                measures: [{ name: "total", expression: q.count() }],
                                accuracy: "exact",
                            })
                        ).toMatchObject({ rows: [{ total: 1 }] });
                        expect(yield* tx.queryGrouped!(item, field("id"), { limit: 1 })).toEqual([
                            { key: "same", value: tiny },
                        ]);
                    })
                );
                yield* a.ensureIndex(item, unique);
                yield* b.ensureIndex(item, unique);
                expect(yield* a.insert(item, "new", large)).toBe(false);
                const move = a.transaction((tx) =>
                    Effect.gen(function* () {
                        yield* tx.prepareColumns!(revised);
                        yield* tx.put(item, "same", { ...tiny, score: 11 });
                        return yield* Effect.fail("rollback");
                    })
                );
                expect(yield* Effect.result(move)).toMatchObject({ _tag: "Failure", failure: "rollback" });
                expect(yield* physical("o")).toHaveLength(1);
                expect(yield* a.get(item, "same")).toEqual(tiny);
                yield* install(a, revised);
                expect(yield* physical("o")).toHaveLength(2);
                expect(yield* a.get(item, "same")).toEqual(tiny);
                yield* a.put(item, "same", { ...tiny, score: 12 });
                expect(yield* b.get(item, "same")).toEqual(large);
                yield* install(b, revised);
                expect(yield* physical("o")).toHaveLength(1);
                expect(yield* b.get(item, "same")).toEqual(large);
                expect(yield* b.insert(item, "new", large)).toBe(false);
                yield* a.transaction((tx) => tx.deleteMany!(item, ["missing", "same", "same"]));
                expect(yield* a.query(item, tag("b"))).toEqual([]);
                expect(yield* b.query(item, tag("b"))).toHaveLength(1);
                yield* a.putMany(item, [{ key: "same", value: tiny }]);
                yield* a.clear(item);
                expect(yield* b.query(item, tag("b"))).toHaveLength(1);
                yield* a.transaction((tx) => tx.dropColumns!(item.name));
                expect(yield* physical("o")).toHaveLength(1);
                const reopened = yield* open(`a","Item`);
                expect(yield* reopened.query(item, tag("b"))).toEqual([{ key: "same", value: large }]);
                yield* reopened.transaction((tx) => tx.dropColumns!(item.name));
                for (const kind of ["o", "m", "i", "a"]) expect(yield* physical(kind)).toHaveLength(0);
                expect(
                    yield* sql`SELECT * FROM ${sql(prefix + "_definitions")} WHERE table_name LIKE 'layout:%'`
                ).toEqual([]);
            }).pipe(Effect.scoped, Effect.provide(provide))
        );
    }, 30_000);
}
