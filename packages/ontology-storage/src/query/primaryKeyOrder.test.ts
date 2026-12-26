import { it } from "@effect/vitest";
import { Arbitrary, Effect, Result, Schema } from "effect";
import { expect, test } from "vitest";
import * as Memory from "../memory/tables.js";
import { Table, and, eq, field, inArray, not, or, type Key, type Query } from "../model.js";
import { applyQuery, cursorOf } from "./evaluate.js";
import { primaryKeyOrder } from "./primaryKeyOrder.js";

const ordered = (direction: "asc" | "desc" = "asc"): Query => ({
    orderBy: [
        { field: field("rank"), direction },
        { field: field("id"), nulls: "first" },
    ],
    offset: 2,
    limit: 7,
});

test("only a final ascending declared primary key and a matching full cursor are redundant", () => {
    const query = ordered("desc");
    expect(primaryKeyOrder(query, "id").orderBy).toEqual(query.orderBy!.slice(0, -1));
    const after = { values: [3, "a"], key: "a" };
    expect(primaryKeyOrder({ ...query, after }, "id").after).toEqual({ values: [3], key: "a" });
    for (const key of [-12, -0, 0.5, 23, "", "a", "💛"]) {
        const keyed = { ...query, after: { values: [3, key], key } };
        expect(primaryKeyOrder(keyed, "id").after).toEqual({ values: [3], key });
    }
    for (const unchanged of [
        { ...query, orderBy: [{ field: field("id"), direction: "desc" as const }] },
        { ...query, orderBy: [{ field: field("other") }] },
        { ...query, after: { values: [3, "different"], key: "a" } },
        { ...query, after: { values: ["a"], key: "a" } },
        { ...query, after: { values: [3, "a", "extra"], key: "a" } },
        { ...query, after: { values: [3, NaN], key: NaN } },
    ])
        expect(primaryKeyOrder(unchanged, "id")).toBe(unchanged);
    expect(primaryKeyOrder(query, "anotherKey")).toBe(query);
});

test("translation is tied to the declared table, not an index name or alternate decoder", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const base = Table.make<{ id: string; rank: number }>({ name: "declared-pk", keyField: "id" });
            const alternative = Table.make<{ id: string; rank: number }>({
                name: base.name,
                codec: {
                    encode: (value) => value,
                    decode: (input) => {
                        const row = input as { id: string; rank: number };
                        return { ...row, id: row.id === "a" ? "z" : "a" };
                    },
                },
            });
            yield* tables.putMany(base, [
                { key: "a", value: { id: "a", rank: 1 } },
                { key: "b", value: { id: "b", rank: 1 } },
            ]);
            yield* tables.read((tx) =>
                Effect.gen(function* () {
                    const query: Query = { orderBy: [{ field: field("id") }], limit: 2 };
                    expect((yield* tx.query(base, query)).map((row) => row.key)).toEqual(["a", "b"]);
                    expect((yield* tx.query(alternative, query)).map((row) => row.key)).toEqual(["b", "a"]);
                })
            );
        })
    );
});

it.effect.prop(
    "declared PK elision preserves arbitrary valid string and number key cursors",
    [
        Arbitrary.schema(
            Schema.Struct({
                descending: Schema.Boolean,
                keys: Schema.Array(Schema.Union([Schema.String, Schema.Number.check(Schema.isFinite())])),
                offset: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8 })),
            })
        ),
    ],
    ([input]) =>
        Effect.sync(() => {
            const keys: Key[] = [...new Set<Key>(input.keys)];
            const rows = keys.map((key, n) => ({ key, value: { id: key, rank: n % 3 } }));
            const query = { ...ordered(input.descending ? "desc" : "asc"), offset: input.offset };
            for (const scan of [
                query,
                ...rows.slice(0, 8).map((row) => ({ ...query, after: cursorOf(row, query) })),
            ])
                expect(applyQuery(rows, primaryKeyOrder(scan, "id"))).toEqual(applyQuery(rows, scan));
        }),
    { arbitrary: { runs: 160, size: 8, seed: "declared-pk-order-v1" } }
);

it.effect.prop(
    "bounded key probes preserve filters, order and pagination against a scan",
    [
        Schema.Struct({
            keys: Schema.Array(
                Schema.Union([
                    Schema.Int.check(Schema.isBetween({ minimum: -8, maximum: 8 })),
                    Schema.Literals(["1", "a", "", "z", "💛"]),
                ])
            ),
            descending: Schema.Boolean,
            cursor: Schema.Boolean,
        }),
    ],
    ([input]) =>
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const table = Table.make<{ id: Key; rank: number }>({ name: "keyed", keyField: "id" });
            const keys: Key[] = ["a", "1", "", "💛", ...Array.from({ length: 17 }, (_, i) => i - 8)];
            const rows = keys.map((key, i) => ({ key, value: { id: key, rank: i % 3 } }));
            yield* tables.putMany(table, rows);
            const id = field("id");
            const member = inArray(id, [...input.keys, "1", 1, 1, -0, null, undefined, true]);
            const rank = eq(field("rank"), 1);
            const query = ordered(input.descending ? "desc" : "asc");
            for (const where of [
                member,
                and(rank, member),
                and(member, eq(1, id)),
                or(member, rank),
                not(member),
                and(member, or(rank, eq(id, "a"))),
                and(inArray(id, []), rank),
                eq(null, id),
            ]) {
                const scan = {
                    ...query,
                    where,
                    ...(input.cursor ? { after: cursorOf(rows[5]!, query) } : {}),
                };
                expect(yield* tables.query(table, scan)).toEqual(applyQuery(rows, scan));
            }
        }),
    { arbitrary: { runs: 80, size: 16, seed: "key-probes-v1" } }
);

it.effect("declared key probes decode only distinct candidate rows and still check the storage version", () =>
    Effect.gen(function* () {
        const tables = yield* Memory.make();
        const table = Table.make<{ id: number; rank: number }>({ name: "probes", keyField: "id" });
        const rows = Array.from({ length: 1024 }, (_, id) => ({ key: id, value: { id, rank: id % 7 } }));
        yield* tables.putMany(table, rows);
        let decoded = 0;
        const probe = {
            ...table,
            decode: (data: string) => {
                decoded++;
                return table.decode(data);
            },
        };
        const where = and(eq(field("rank"), 2), inArray(field("id"), [2, 9, 2, 4, 5000]));
        expect(yield* tables.query(probe, { where })).toEqual([rows[2], rows[9]]);
        expect(decoded).toBe(3);
        decoded = 0;
        expect(yield* tables.query(probe, { where: eq(4, field("id")) })).toEqual([rows[4]]);
        expect(decoded).toBe(1);
        const incompatible = { ...table, version: 2 };
        expect(
            yield* Effect.result(tables.query(incompatible, { where: inArray(field("id"), []) }))
        ).toMatchObject({
            _tag: "Failure",
            failure: { reason: { _tag: "SchemaMismatch" } },
        });
    })
);

it.effect("a declared key is checked after codec normalization for single and bulk writes", () =>
    Effect.gen(function* () {
        const tables = yield* Memory.make();
        const rows = Table.make<{ id: string }>({
            name: "declared",
            keyField: "id",
            codec: {
                encode: (value) => value,
                decode: (input) => ({ id: (input as { id: string }).id.trim() }),
            },
        });
        yield* tables.put(rows, "a", { id: " a " });
        for (const write of [
            tables.put(rows, "b ", { id: "b " }),
            tables.putMany(rows, [{ key: "z", value: { id: "b" } }]),
            tables.insert(rows, "x", { id: "y" }),
        ]) {
            const result = yield* Effect.result(write);
            expect(Result.isFailure(result) && result.failure.operation).toBe("key");
        }
        expect(yield* tables.query(rows)).toEqual([{ key: "a", value: { id: "a" } }]);
    })
);
