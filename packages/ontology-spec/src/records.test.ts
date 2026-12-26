import { expect, test } from "vitest";
import { Expression } from "./ir/index.js";
import { compileLens, projectFields } from "./lenses.js";
import { compileRecord, inputPath, recordExpression } from "./records.js";

test("a record projection and its patch preserve sibling fields and hidden defaults", () => {
    const lens = compileLens(projectFields("id", { title: ["data", "name"] }));
    const source = { id: "a", data: { name: "before", pinned: true }, version: 3 };
    expect(lens.patch(source, lens.read(source))).toEqual(source);
    const updated = lens.patch(source, { title: "after" });
    expect(lens.read(updated)).toEqual({ id: "a", title: "after" });
    expect(updated.data.pinned).toBe(true);
    expect(source.data.name).toBe("before");
    expect(() => lens.patch(source, { version: 4 })).toThrow("not selected");
    expect(() => projectFields("data", { alias: "data" })).toThrow("Overlapping");
    expect(() => projectFields({ alias: ["data", "name"] }, "data")).toThrow("Overlapping");
    expect(() => projectFields("id", "id")).toThrow("Duplicate");
});

test("write-back requires a path even for a deterministic conversion", () => {
    const expr = recordExpression({
        priority: Expression.cast({ target: "integer", expression: inputPath("old") }),
        pinned: Expression.literal({ value: false }),
    });
    const convert = compileRecord(expr);
    expect(convert({ old: "10" })).toEqual({ priority: 10, pinned: false });
    expect(convert({ old: "-2147483648" }).priority).toBe(-2147483648);
    for (const old of [1.2, "", "1.0", "2e3", " 5", "0x2", "-2147483649", "2147483648"])
        expect(() => convert({ old })).toThrow(/integer|Integer/);
    expect(() => compileLens(expr)).toThrow("direct input path");
    expect(() => compileRecord(recordExpression({ now: Expression.now({}) }))).toThrow("Unsupported");
});

test("inherited names are data only when explicitly present", () => {
    const lens = compileLens(projectFields({ alias: ["nested", "constructor"] }));
    expect(lens.read({ nested: {} })).toEqual({});
    expect(lens.patch({ nested: {} }, { alias: 1 })).toEqual({ nested: { constructor: 1 } });
});
