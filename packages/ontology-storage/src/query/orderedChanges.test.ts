import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect, test } from "vitest";
import { field } from "../model.js";
import { applyQuery as evaluateQuery } from "./evaluate.js";
import { orderedChanges } from "./orderedChanges.js";
import { windowChanges } from "./windowChanges.js";
import type { Row } from "../model.js";

const row = (key: string, rank: number) => ({ key, value: { rank, display: "same" } });
type Value = ReturnType<typeof row>["value"];
const order = { orderBy: [{ field: field("rank") }] };

test("a hidden order change moves a duplicate projection and deleting the new head leaves no stale key", () => {
    const output = orderedChanges(order, (r: Row<Value>) => r.value.display);
    output.start([row("a", 0), row("b", 0), row("c", 1)]);
    expect(output.update([row("a", 1)], [])).toEqual({
        rows: [{ key: "a", value: "same", after: "b" }],
        removed: [],
    });
    expect(output.update([row("c", 0)], ["b"])).toEqual({
        rows: [{ key: "c", value: "same", after: null }],
        removed: ["b"],
    });
    expect(output.size).toBe(2);
});
test("an unchanged row crosses the offset when another row moves past the previous boundary", () => {
    const window = windowChanges<Value>({ ...order, limit: 2, offset: 1 });
    expect(window.start([row("a", 0), row("b", 1), row("c", 1)])).toEqual([row("b", 1), row("c", 1)]);
    const moved = window.update([row("a", 3)]);
    expect(moved.refill).toMatchObject({ after: { values: [1], key: "c" }, limit: 1 });
    expect(moved.finish([row("d", 2)])).toEqual({ removed: ["b"], rows: [row("d", 2)] });
    const inserted = window.update([row("a", 0)]);
    expect(inserted.refill).toBeUndefined();
    expect(inserted.finish([])).toEqual({ removed: ["d"], rows: [row("b", 1)] });
});

test("merging a dense batch keeps a previously edited value whose position never changed", () => {
    const state = orderedChanges(order, (r: Row<Value>) => r.value.display);
    state.start(Array.from({ length: 100 }, (_, i) => row(String(i), i)));
    const first = { key: "0", value: { rank: 0, display: "renamed" } };
    state.update([first], []);
    const incoming = Array.from({ length: 70 }, (_, i) => row(String(i + 1), -i - 1));
    const delta = state.update(incoming, ["71"]);
    expect(delta.removed).toEqual(["71"]);
    expect(delta.rows.map((r) => r.key)).toEqual(incoming.map((r) => r.key).reverse());
    expect(delta.rows[1]?.after).toBe("70");
    expect(state.snapshot().rows.map((r) => r.key)).toEqual([
        ...incoming.map((r) => r.key).reverse(),
        "0",
        ...Array.from({ length: 28 }, (_, i) => String(72 + i)),
    ]);
    expect(state.snapshot().rows[70]).toEqual({ key: "0", value: "renamed", after: "1" });
    expect(state.update([row("1", 200)], []).rows[0]?.after).toBe("99");
});

test("a group outside the page moves through both boundaries with no visible change to itself", () => {
    const plan = orderedChanges(order, (r: Row<Value>) => r.value.display, { offset: 10, limit: 10 });
    const initial = plan.start(Array.from({ length: 100 }, (_, i) => row(String(i), i)));
    expect(initial.rows.map((r) => r.key)).toEqual(Array.from({ length: 10 }, (_, i) => String(i + 10)));
    expect(initial.rows[0]?.after).toBeNull();
    expect(plan.update([row("99", -1)], [])).toEqual({
        rows: [{ key: "9", after: null, value: "same" }],
        removed: ["19"],
    });
    expect(plan.update([], ["99"])).toEqual({
        rows: [{ key: "19", after: "18", value: "same" }],
        removed: ["9"],
    });
    expect(plan.update([row("72", 78)], [])).toEqual({ rows: [], removed: [] });
});

const bound = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 130 }));
it.effect.prop(
    "ranked deltas reproduce fresh pages through ties, shifts, removals and bulk turnover",
    [
        Schema.Struct({
            seed: bound,
            offset: bound,
            limit: Schema.Union([bound, Schema.Undefined]),
            desc: Schema.Boolean,
            sizes: Schema.Array(bound).check(Schema.isMinLength(3), Schema.isMaxLength(12)),
        }),
    ],
    ([{ seed, offset, limit, desc, sizes }]) =>
        Effect.sync(() => {
            const query = {
                orderBy: [{ field: field("rank"), direction: desc ? ("desc" as const) : ("asc" as const) }],
            };
            const state = new Map(Array.from({ length: 100 }, (_, i) => [String(i), row(String(i), i % 8)]));
            const plan = orderedChanges(query, (r: Row<Value>) => r.value.display, { offset, limit });
            const visible: { key: string | number; value: string }[] = [];
            const verify = (delta: ReturnType<typeof plan.update>) => {
                for (const key of delta.removed) {
                    const at = visible.findIndex((r) => r.key === key);
                    expect(at).toBeGreaterThanOrEqual(0);
                    visible.splice(at, 1);
                }
                for (const { key, after, value } of delta.rows) {
                    const at = visible.findIndex((r) => r.key === key);
                    if (at >= 0) visible.splice(at, 1);
                    const index = after === null ? -1 : visible.findIndex((r) => r.key === after);
                    if (after !== null) expect(index).toBeGreaterThanOrEqual(0);
                    visible.splice(index + 1, 0, { key, value });
                }
                const fresh = evaluateQuery([...state.values()], { ...query, offset, limit });
                expect(visible).toEqual(fresh.map(({ key, value }) => ({ key, value: value.display })));
                expect(plan.snapshot().rows.map((r) => r.key)).toEqual(fresh.map((r) => r.key));
            };
            verify(plan.start(evaluateQuery([...state.values()], query)));
            for (const [step, n] of [1, 2, 74, ...sizes].entries()) {
                const changes = [],
                    removed = [];
                for (let j = 0; j < n; j++) {
                    const i = (step * 17 + seed + j * 29) % 137;
                    const key = String(i);
                    if ((i + seed + step) % 6 === 0) {
                        state.delete(key);
                        removed.push(key);
                    } else {
                        const next = row(key, (step * 23 + seed + i) % 11);
                        next.value.display = String((step + i) % 3);
                        state.set(key, next);
                        changes.push(next);
                    }
                }
                verify(plan.update(changes, removed));
            }
        })
);
