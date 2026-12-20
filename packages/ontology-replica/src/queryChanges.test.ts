import { it } from "@effect/vitest";
import { eq, evaluateQuery, field, type Key, type Query, type Row } from "@party-stack/ontology-storage";
import { orderedChanges, windowChanges } from "@party-stack/ontology-storage/query";
import { Effect, Schema } from "effect";
import { expect, test } from "vitest";
import { queryMaterializer, resultChanges } from "./queryChanges.js";

const rank = Schema.Int.check(Schema.isBetween({ minimum: -4, maximum: 4 }));
const mutation = Schema.Struct({
    key: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
    rank: Schema.Union([rank, Schema.Undefined, Schema.Null]),
    color: Schema.Literals(["r", "g", "b"]),
    hidden: Schema.Boolean,
    remove: Schema.Boolean,
});
type Task = typeof mutation.Type;
const project = ({ value }: Row<Task>) => ({ color: value.color });
const start = (n: number): Map<Key, Task> =>
    new Map(
        Array.from({ length: n }, (_, key) => [
            key,
            { key, rank: key % 3, color: "r", hidden: false, remove: false },
        ])
    );
const snapshot = (state: Map<Key, Task>, query: Query) =>
    evaluateQuery(
        [...state].map(([key, value]) => ({ key, value })),
        query
    );

it.effect.prop(
    "keyed projections and correlated replacements match fresh execution after every transaction",
    [
        Schema.Struct({
            direction: Schema.Literals(["asc", "desc"]),
            nulls: Schema.Literals(["first", "last"]),
            commits: Schema.Array(
                Schema.Array(mutation).check(Schema.isMinLength(1), Schema.isMaxLength(10))
            ).check(Schema.isMinLength(5), Schema.isMaxLength(18)),
        }),
    ],
    ([scenario]) =>
        Effect.sync(() => {
            const state = start(65);
            const query: Query = {
                orderBy: [{ field: field("rank"), direction: scenario.direction, nulls: scenario.nulls }],
            };
            const plan = orderedChanges(query, project);
            const view = queryMaterializer();
            const other = queryMaterializer();
            const fallback = resultChanges();
            const applySnapshot = () => {
                const rows = snapshot(state, query);
                const tasks = rows.map(project);
                const keys = rows.map((row) => row.key);
                const batch = fallback({ tasks }, new WeakMap([[tasks, keys]]));
                other.apply(batch);
                return { tasks };
            };
            view.apply({
                reset: true,
                roots: { tasks: { kind: "rows", ...plan.start(snapshot(state, query)) } },
            });
            expect(view.read()).toEqual(applySnapshot());
            for (const writes of scenario.commits) {
                const before = view.read();
                const saved = structuredClone(before);
                const edited = new Set<Key>();
                for (const task of writes) {
                    if (task.remove) state.delete(task.key);
                    else state.set(task.key, task);
                    edited.add(task.key);
                }
                const delta = plan.update(
                    [...edited].flatMap((key) => (state.has(key) ? [{ key, value: state.get(key)! }] : [])),
                    [...edited].filter((key) => !state.has(key))
                );
                expect(delta.rows.length + delta.removed.length).toBeLessThanOrEqual(edited.size);
                view.apply({ reset: false, roots: { tasks: { kind: "rows", ...delta } } });
                const expected = applySnapshot();
                expect(view.read()).toEqual(expected);
                expect(other.read()).toEqual(expected);
                expect(before).toEqual(saved);
            }
        })
);

it.effect.prop(
    "incremental prefix edits, offset crossings and refills match independent full scans",
    [
        Schema.Struct({
            direction: Schema.Literals(["asc", "desc"]),
            nulls: Schema.Literals(["first", "last"]),
            offset: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 12 })),
            limit: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 30 })),
            cursor: Schema.Boolean,
            commits: Schema.Array(
                Schema.Array(mutation).check(Schema.isMinLength(1), Schema.isMaxLength(8))
            ).check(Schema.isMinLength(8), Schema.isMaxLength(25)),
        }),
    ],
    ([s]) =>
        Effect.sync(() => {
            const base = start(42);
            const query: Query = {
                where: eq(field("hidden"), false),
                orderBy: [{ field: field("rank"), direction: s.direction, nulls: s.nulls }],
                ...(s.cursor ? { after: { values: [1], key: 14 } } : { offset: s.offset }),
                limit: s.limit,
            };
            const window = windowChanges<Task>(query);
            const ordered = orderedChanges(query, (row: Row<Task>) => row.value);
            const output = queryMaterializer();
            const initial = window.start(snapshot(base, window.scan));
            output.apply({ reset: true, roots: { tasks: { kind: "rows", ...ordered.start(initial) } } });
            expect(output.read().tasks).toEqual(snapshot(base, query).map((row) => row.value));
            for (const batch of s.commits) {
                const edited = new Set<Key>();
                for (const record of batch) {
                    if (record.remove) base.delete(record.key);
                    else base.set(record.key, record);
                    edited.add(record.key);
                }
                const step = window.update([...edited].map((key) => ({ key, value: base.get(key) })));
                if (step.refill) {
                    expect(step.refill.limit).toBeLessThanOrEqual(edited.size);
                    expect(step.refill.after).toBeDefined();
                }
                const { rows, removed } = step.finish(step.refill ? snapshot(base, step.refill) : []);
                const delta = ordered.update(rows, removed);
                output.apply({ reset: false, roots: { tasks: { kind: "rows", ...delta } } });
                expect(output.read().tasks).toEqual(snapshot(base, query).map((row) => row.value));
            }
        })
);

test("one change in 100k rows projects only its own value and identifies its new predecessor", () => {
    let projected = 0;
    const plan = orderedChanges({ orderBy: [{ field: field("rank") }] }, (row: Row<Task>) => {
        projected++;
        return project(row);
    });
    const tasks = start(100_000);
    const rows = snapshot(tasks, { orderBy: [{ field: field("rank") }] });
    plan.start(rows);
    const moved = { ...tasks.get(1)!, rank: 42 };
    const delta = plan.update([{ key: 1, value: moved }], []);
    expect(projected).toBe(100_001);
    expect(delta).toEqual({
        removed: [],
        rows: [{ key: 1, value: { color: "r" }, after: rows.at(-1)!.key }],
    });
    expect(plan.update([{ key: 1, value: { ...moved, hidden: true } }], [])).toEqual({
        rows: [],
        removed: [],
    });
});

test("progress preserves identity and a reset discards every old root", () => {
    const state = queryMaterializer();
    state.apply({
        reset: true,
        roots: { n: { kind: "value", value: 1 }, items: { kind: "rows", rows: [], removed: [] } },
    });
    const first = state.read();
    state.apply({ reset: false, revision: 12, roots: {} });
    expect(state.read()).toBe(first);
    state.apply({ reset: false, revision: 13, roots: { n: { kind: "value", value: 2 } } });
    expect(state.read().items).toBe(first.items);
    expect(first.n).toBe(1);
    state.apply({ reset: true, roots: { items: { kind: "rows", rows: [], removed: [] } } });
    expect(state.read()).toEqual({ items: [] });
});

it.effect.prop(
    "bulk reorders preserve unchanged cursors across sparse edits, ties, deletes and reinserts",
    [
        Schema.Struct({
            dir: Schema.Literals(["asc", "desc"]),
            salt: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1000 })),
            size: Schema.Int.check(Schema.isBetween({ minimum: 250, maximum: 400 })),
        }),
    ],
    ([{ dir, salt, size }]) =>
        Effect.sync(() => {
            const state = start(size);
            const query: Query = { orderBy: [{ field: field("rank"), direction: dir }] };
            const plan = orderedChanges(query, project);
            const material = queryMaterializer();
            const verify = () => {
                const sorted = snapshot(state, query);
                expect(material.read()).toEqual({ rows: sorted.map(project) });
                expect(plan.snapshot().rows.map((r) => r.key)).toEqual(sorted.map((r) => r.key));
                expect(plan.size).toBe(sorted.length);
            };
            material.apply({
                reset: true,
                roots: { rows: { kind: "rows", ...plan.start(snapshot(state, query)) } },
            });
            const change = (edits: number[], removed: number[]) => {
                for (const key of removed) state.delete(key);
                const rows = edits.map((key) => {
                    const value: Task =
                        key === 0
                            ? { ...state.get(0)!, color: "b" }
                            : {
                                  key,
                                  rank: key % 7 ? (key * 31 + salt) % 23 : null,
                                  color: key % 2 ? "g" : "b",
                                  hidden: false,
                                  remove: false,
                              };
                    state.set(key, value);
                    return { key, value };
                });
                const delta = plan.update(rows, removed);
                material.apply({ reset: false, roots: { rows: { kind: "rows", ...delta } } });
                verify();
                return delta;
            };
            change([0], []); // change only the projection, keeping its old cursor
            const keys = Array.from({ length: size }, (_, i) => i + 1);
            change(
                keys.filter((k) => k % 2 === 0).reverse(),
                keys.filter((k) => k % 5 === 0)
            );
            change([1], [3]);
            expect(plan.replace(snapshot(state, query))).toEqual({ rows: [], removed: [] });
            change([], keys);
            change(keys, []);
            change([3], [0]);
        })
);
