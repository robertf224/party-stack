import { expect, test } from "vitest";
import {
    and,
    contains,
    eq,
    field,
    fieldExpression,
    gt,
    inArray,
    length,
    lt,
    ne,
    not,
    textMatch,
    or,
    type Filter,
} from "../model.js";
import { applyQuery, validateQuery } from "./evaluate.js";
import {
    fieldValues,
    filterOperand,
    lengthComparison,
    lengthEmptiness,
    mapFilterFields,
    rebindFilter,
} from "./filter.js";

const rows: { key: string; value: { tags?: string[]; title?: string } }[] = [
    { key: "missing", value: {} },
    { key: "empty", value: { tags: [], title: "" } },
    { key: "one", value: { tags: ["a"], title: "a" } },
    { key: "two", value: { tags: ["a", "a"], title: "ab" } },
];
const keys = (where: Filter) => applyQuery(rows, { where }).map((row) => row.key);

test("length counts list elements and string code units, and a missing value has length 0", () => {
    expect(keys(eq(length(field("tags")), 0))).toEqual(["empty", "missing"]);
    expect(keys(gt(length(field("tags")), 0))).toEqual(["one", "two"]);
    expect(keys(eq(length(field("tags")), 2))).toEqual(["two"]);
    expect(keys(lt(1, length(field("title"))))).toEqual(["two"]);
    expect(keys(inArray(length(field("tags")), [0, 2]))).toEqual(["empty", "missing", "two"]);
    // A missing list is still distinguishable from an empty one.
    expect(keys(and(ne(field("tags"), undefined), eq(length(field("tags")), 0)))).toEqual(["empty"]);
    expect(keys(not(eq(length(field("tags")), 0)))).toEqual(["one", "two"]);
    expect(keys(and())).toHaveLength(4);
    expect(keys(or())).toEqual([]);
});

test("the storage subset admits only row fields, literals and field lengths", () => {
    validateQuery({ where: eq(length(field("tags")), 0) });
    validateQuery({ where: contains(field("tags"), "a") });
    const other = (path: string[]) => ({
        kind: "getAt",
        value: { source: { kind: "localReference", value: { name: "other" } }, path },
    });
    for (const where of [
        { kind: "eq", value: { left: other(["tags"]), right: { kind: "literal", value: { value: 1 } } } },
        {
            kind: "eq",
            value: {
                left: { kind: "length", value: { expression: { kind: "literal", value: { value: [] } } } },
                right: { kind: "literal", value: { value: 0 } },
            },
        },
        {
            kind: "add",
            value: { left: fieldExpression(field("n")), right: { kind: "literal", value: { value: 1 } } },
        },
        eq(field("tags"), ["a"] as never),
        contains(length(field("tags")) as never, 1),
    ])
        expect(() => validateQuery({ where } as never)).toThrow();
});

test("operand views, length bounds and field values read the shared expression nodes", () => {
    expect(filterOperand(length(field("tags")))).toEqual({ kind: "length", field: field("tags") });
    expect(filterOperand(fieldExpression(field("a", "b")))).toEqual({
        kind: "field",
        field: field("a", "b"),
    });
    expect(lengthComparison(gt(1, length(field("tags"))))).toEqual({
        op: "lt",
        field: field("tags"),
        bound: 1,
    });
    expect(lengthComparison(eq(field("tags"), 0))).toBeUndefined();
    expect([0, 0.5, 1, 2].map((n) => lengthEmptiness("lt", n))).toEqual([undefined, true, true, undefined]);
    expect([-1, 0, 0.5, 1].map((n) => lengthEmptiness("gt", n))).toEqual([
        undefined,
        false,
        false,
        undefined,
    ]);
    expect(lengthEmptiness("eq", 0)).toBe(true);
    expect(lengthEmptiness("ne", 0)).toBe(false);
    expect(lengthEmptiness("eq", 1)).toBeUndefined();
    expect(fieldValues(inArray(field("id"), ["a", "b"]), ["id"])).toEqual(["a", "b"]);
    expect(fieldValues(eq("a", field("id")), ["id"])).toEqual(["a"]);
    expect(fieldValues(eq(field("other"), "a"), ["id"])).toBeUndefined();
});

test("filters move between bindings and lenses without changing their operators", () => {
    const filter = and(eq(field("a"), 1), gt(length(field("tags")), 0));
    const rebound = rebindFilter(filter, "o");
    expect(JSON.stringify(rebound)).not.toContain('"row"');
    expect(JSON.stringify(rebound).match(/"o"/g)).toHaveLength(2);
    expect(rebindFilter(filter, "row")).toBe(filter);
    expect(mapFilterFields(filter, (path) => ["source", ...path])).toEqual(
        and(eq(field("source", "a"), 1), gt(length(field("source", "tags")), 0))
    );
});

test("phrase prefixes match adjacent tokens anywhere, with only the last token partial", () => {
    const rows = [
        "West CAFÉ-Center",
        "West café care center",
        "A garden center",
        "café_center",
        "café.center",
        "paracafé center",
        undefined,
    ].map((title, key) => ({ key, value: { title } }));
    const search = (text: string) => {
        const where = textMatch(field("title"), text, { mode: "phrasePrefix" });
        validateQuery({ where });
        return applyQuery(rows, { where }).map((row) => row.key);
    };
    expect(search("CAFÉ")).toEqual([0, 1, 3, 4]);
    expect(search("café ce")).toEqual([0]);
    expect(search("west café")).toEqual([0, 1]);
    expect(search("  ")).toEqual([]);
    expect(search("%*")).toEqual([]);
    expect(search("afé")).toEqual([]);
    expect(search("café_c")).toEqual([3]);
    expect(search("café.c")).toEqual([4]);
    expect(
        mapFilterFields(textMatch(field("title"), "gar", { mode: "phrasePrefix" }), () => ["name"])
    ).toEqual(textMatch(field("name"), "gar", { mode: "phrasePrefix" }));
});

test("full-text matching defaults to all terms and distinguishes order, adjacency and partial words", () => {
    const rows = [
        "Garden center",
        "Center garden",
        "Garden event center",
        "Garden",
        "Gardens center",
        null,
    ].map((title, key) => ({ key, value: { title } }));
    const search = (query: string, mode?: "all" | "any" | "phrase" | "phrasePrefix") =>
        applyQuery(rows, { where: textMatch(field("title"), query, { mode }) }).map((r) => r.key);
    expect(search("garden center")).toEqual([0, 1, 2]);
    expect(search("garden center", "any")).toEqual([0, 1, 2, 3, 4]);
    expect(search("garden center", "phrase")).toEqual([0]);
    expect(search("garden cen", "phrase")).toEqual([]);
    expect(search("garden cen", "phrasePrefix")).toEqual([0]);
    expect(search("", "any")).toEqual([]);
    expect(() =>
        validateQuery({ where: textMatch(field("title"), "garden", { mode: "unknown" as never }) })
    ).toThrow("Unknown text match mode");
});
