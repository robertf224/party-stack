import { expect, test } from "vitest";
import { field } from "../model.js";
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
