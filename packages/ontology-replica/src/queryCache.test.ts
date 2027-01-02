import { it } from "@effect/vitest";
import { evaluateQuery, field, eq, type Query, type Key, type Row } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { overlay } from "@party-stack/ontology-storage/overlay";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect, Schema } from "effect";
import { expect } from "vitest";
import { queryCache, type ReplicaHead } from "./queryCache.js";

type Item = Record<string, unknown>;
const value = (key: number, rank: number | null = key, open = true) => ({
    key,
    value: { rank, open, privateText: "do not persist this projection" },
});
const setup = Effect.fnUntraced(function* (query: Query, count = 30) {
    const tables = yield* Memory.make();
    const head = Table.make<ReplicaHead>({ name: "head" });
    const view = overlay(Table.make<Item>({ name: "objects" }), { name: "overlay" });
    const journal = Table.make<unknown>({ name: "query-input-v1" });
    const cache = Table.make<unknown>({ name: "query-membership-v1" });
    const pages = queryCache(tables, (x) => x, head);
    const open = (scope = "one", scan = query, owner = "source") => pages.open(scope, "Item", scan, owner);
    const rows = new Map<Key, Item>();
    for (let i = 0; i < count; i++) rows.set(i, value(i, i % 5).value);
    const all = (): Row<Item>[] => [...rows].map(([key, value]) => ({ key, value }));
    const expected = () => evaluateQuery(all(), query);
    yield* tables.put(head, "head", { revision: 0, visibleRevision: 0, sourceId: "source" });
    yield* tables.putMany(view.base, all());
    const first = open();
    yield* first.advance({ reset: true, revision: 0, rows: expected(), removed: [] });
    let revision = 0;
    const commit = Effect.fnUntraced(function* (
        edits: readonly { key: number; value?: Item }[],
        reset = false
    ) {
        const next = revision + 1;
        yield* tables.transaction((tx) =>
            Effect.gen(function* () {
                const current = (yield* tx.get(head, "head"))!;
                for (const edit of edits) {
                    if (edit.value !== undefined) yield* tx.put(view.base, edit.key, edit.value);
                    else yield* tx.delete(view.base, edit.key);
                }
                const trackThrough = yield* pages.record(tx, current, next, {
                    reset,
                    changes: edits.map((edit) => ({ objectType: "Item", ...edit })),
                });
                yield* tx.put(head, "head", {
                    sourceId: "source",
                    revision: next,
                    visibleRevision: next,
                    trackThrough,
                });
            })
        );
        for (const edit of edits) {
            if (edit.value === undefined) rows.delete(edit.key);
            else rows.set(edit.key, edit.value);
        }
        revision = next;
    });
    const restore = (page = open()) => tables.read((tx) => page.restore(tx, view, revision));
    return { tables, first, open, commit, expected, restore, head, cache, journal };
});

const mutation = Schema.Struct({
    key: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 49 })),
    rank: Schema.Union([Schema.Null, Schema.Int.check(Schema.isBetween({ minimum: -9, maximum: 9 }))]),
    remove: Schema.Boolean,
    open: Schema.Boolean,
});
it.effect.prop(
    "a restarted window agrees with a fresh scan after coalesced edits at both boundaries",
    [
        Schema.Struct({
            direction: Schema.Literals(["asc", "desc"]),
            nulls: Schema.Literals(["first", "last"]),
            limit: Schema.Int.check(Schema.isBetween({ minimum: 3, maximum: 16 })),
            cursor: Schema.Boolean,
            edits: Schema.Array(
                Schema.Array(mutation).check(Schema.isMinLength(1), Schema.isMaxLength(10))
            ).check(Schema.isMinLength(2), Schema.isMaxLength(6)),
        }),
    ],
    ([s]) =>
        Effect.gen(function* () {
            const query: Query = {
                where: eq(field("open"), true),
                orderBy: [{ field: field("rank"), direction: s.direction, nulls: s.nulls }],
                ...(s.cursor ? { after: { values: [2], key: 8 } } : {}),
                limit: s.limit,
            };
            const f = yield* setup(query);
            const initial = f.expected();
            for (const edits of s.edits) {
                // Keep a single identity unchanged so a leading frontier is always available.
                yield* f.commit(
                    edits
                        .filter((edit) => edit.key !== initial[0]?.key)
                        .map((edit) =>
                            edit.remove ? { key: edit.key } : value(edit.key, edit.rank, edit.open)
                        )
                );
                expect(yield* f.restore()).toEqual(f.expected());
            }
        })
);

it.effect("a changed last member, a tie and a rejected write cannot cross the checkpoint fence", () =>
    Effect.gen(function* () {
        const query = { orderBy: [{ field: field("rank") }], limit: 3 };
        const f = yield* setup(query);
        yield* f.commit([{ key: 10 }, value(6, 0), value(0, 18)]);
        expect((yield* f.restore())?.map((row) => row.key)).toEqual([5, 6, 15]);
        expect(yield* f.restore(f.open("two"))).toBeUndefined();
        expect(yield* f.restore(f.open("one", { ...query, limit: 4 }))).toBeUndefined();
        const before = yield* f.tables.query(f.cache);
        // Simulate another definition/identity occupying the same ring slot.
        const saved = before[0]!;
        yield* f.tables.put(f.cache, saved.key, { ...(saved.value as object), binding: "other" });
        expect(yield* f.restore()).toBeUndefined();
        yield* f.tables.put(f.cache, saved.key, saved.value);
        for (const [wrong, revision] of [
            [f.open(), 0],
            [f.open("one", query, "other"), 1],
        ] as const)
            yield* wrong.advance({ revision, reset: true, rows: [], removed: [] });
        expect(yield* f.tables.query(f.cache)).toEqual(before);
        expect(JSON.stringify([before, yield* f.tables.query(f.journal)])).not.toContain("privateText");
        yield* f.commit([value(0), value(5), value(10)]);
        expect(yield* f.restore()).toBeUndefined();
    })
);

it.effect(
    "an idle checkpoint expires, a live checkpoint advances, and a reset clears all recoverable keys",
    () =>
        Effect.gen(function* () {
            const a = yield* setup({});
            const b = yield* setup({});
            for (let i = 1; i <= 130; i++) {
                yield* a.commit([value(0, i)]);
                yield* b.commit([value(0, i)]);
                yield* b.first.advance({ revision: i, reset: false, rows: [value(0, i)], removed: [] });
            }
            expect(yield* a.restore()).toBeUndefined();
            expect(yield* a.tables.query(a.journal)).toEqual([]);
            expect((yield* a.tables.get(a.head, "head"))?.trackThrough).toBeUndefined();
            expect(yield* b.restore()).toEqual(b.expected());
            expect((yield* b.tables.query(b.journal)).length).toBeLessThanOrEqual(128);
            yield* b.commit([], true);
            expect(yield* b.restore()).toBeUndefined();
            expect(yield* b.tables.query(b.cache)).toEqual([]);
            expect(yield* b.tables.query(b.journal)).toEqual([]);
        })
);

it.effect("an oversized initial membership is left to storage", () =>
    Effect.gen(function* () {
        const f = yield* setup({}, 4097);
        expect(yield* f.restore()).toBeUndefined();
        expect(yield* f.tables.query(f.cache)).toEqual([]);
        yield* f.commit([value(0, 100)]);
        expect(yield* f.tables.query(f.journal)).toEqual([]);
    })
);
