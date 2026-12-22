import { Type } from "@party-stack/ontology-spec";
import {
    and,
    contains,
    eq,
    evaluateQuery,
    field,
    gt,
    gte,
    inArray,
    ilike,
    length,
    like,
    lt,
    lte,
    ne,
    not,
    or,
} from "@party-stack/ontology-storage";
import { expect, test } from "vite-plus/test";
import { structFields } from "./structFields.js";
import { analyzeSubsetFilter, exactSubsetFilter, nullFreeProperties, subsetFilter } from "./subsetFilter.js";
import type { ObjectTypeDef, OntologyIR } from "@party-stack/ontology-spec";

test("execution reporting follows effective boolean pushdown, not individual operator support", () => {
    const supported = eq(field("project"), "one");
    const local = eq(field("title"), field("other"));
    expect(analyzeSubsetFilter(and(supported, local)).predicates).toEqual([
        { path: [0], execution: "source" },
        { path: [1], execution: "adapter" },
    ]);
    expect(analyzeSubsetFilter(or(supported, local)).predicates).toEqual([
        { path: [0], execution: "adapter" },
        { path: [1], execution: "adapter" },
    ]);
    expect(analyzeSubsetFilter(not(supported)).predicates).toEqual([{ path: [0], execution: "source" }]);
    expect(analyzeSubsetFilter(not(and(supported, local))).predicates).toEqual([
        { path: [0, 0], execution: "adapter" },
        { path: [0, 1], execution: "adapter" },
    ]);
    expect(
        analyzeSubsetFilter(and(supported, or(local, contains(field("tags"), "urgent")))).predicates
    ).toEqual([
        { path: [0], execution: "source" },
        { path: [1, 0], execution: "adapter" },
        { path: [1, 1], execution: "adapter" },
    ]);
});

test("candidate filtering keeps supported conjuncts without narrowing unsupported disjunctions", () => {
    const project = eq(field("project"), "one");
    const title = eq(field("title"), field("other"));
    expect(subsetFilter(and(project, title))).toEqual({
        type: "and",
        value: [{ type: "eq", field: "project", value: "one" }],
    });
    expect(subsetFilter(or(project, title))).toBeUndefined();
    expect(subsetFilter(eq(field("left"), field("right")))).toBeUndefined();
    expect(subsetFilter(eq(field("parent", "child", "id"), "one"))).toBeUndefined();
});

test("array membership and its negation are exact", () => {
    expect(subsetFilter(contains(field("tags"), "urgent"))).toEqual({
        type: "contains",
        field: "tags",
        value: "urgent",
    });
    expect(subsetFilter(not(contains(field("tags"), "urgent")))).toEqual({
        type: "not",
        value: { type: "contains", field: "tags", value: "urgent" },
    });
    expect(subsetFilter(contains(field("tags"), field("title")))).toBeUndefined();
    expect(subsetFilter(inArray(field("rank"), [1, null]))).toBeUndefined();
    expect(subsetFilter(inArray(field("id"), ["one", "two"]))).toEqual({
        type: "in",
        field: "id",
        value: ["one", "two"],
    });
});

test("ranges are exact, counting a missing value as lower than every value like storage", () => {
    const rank = (type: string) => ({ type, field: "rank", value: 5 });
    const missing = { type: "isNull", field: "rank", value: true };
    // Foundry's ranges exclude null, which storage orders first.
    expect(subsetFilter(gt(5, field("rank")))).toEqual({ type: "or", value: [rank("lt"), missing] });
    expect(subsetFilter(lte(field("rank"), 5))).toEqual({ type: "or", value: [rank("lte"), missing] });
    expect(subsetFilter(gt(field("rank"), 5))).toEqual(rank("gt"));
    expect(subsetFilter(gte(field("rank"), 5))).toEqual(rank("gte"));
    expect(subsetFilter(not(gte(field("rank"), 5)))).toEqual({ type: "not", value: rank("gte") });
    expect(analyzeSubsetFilter(lt(field("rank"), 5)).predicates).toEqual([{ path: [], execution: "source" }]);
});

test("a string range bound holding a character at U+D800 or later stays local", () => {
    // Foundry's string ranges compare by code point, storage's by UTF-16 code unit: they
    // disagree between an emoji and a character in U+E000 to U+FFFF.
    for (const bound of ["a\u{1F600}", "\uE000", "\uFF21"])
        expect(analyzeSubsetFilter(lt(field("title"), bound)).predicates).toEqual([
            { path: [], execution: "adapter" },
        ]);
    expect(subsetFilter(gt(field("title"), "Zed"))).toEqual({ type: "gt", field: "title", value: "Zed" });
    expect(subsetFilter(eq(field("title"), "\u{1F600}"))).toEqual({
        type: "eq",
        field: "title",
        value: "\u{1F600}",
    });
});

test("LIKE sends the leading word as a token prefix, since Foundry wildcards match single tokens", () => {
    // A case-sensitive literal start is sent as a string range instead; see the next test.
    const title = { type: "property", apiName: "title" };
    const word = (value: string) => ({ type: "wildcard", propertyIdentifier: title, value });
    expect(subsetFilter(ilike(field("title"), "Urgent fix%"))).toEqual(word("urgent*"));
    expect(subsetFilter(ilike(field("title"), "a*b?\\%x"))).toEqual(word("a*"));
    expect(subsetFilter(ilike(field("title"), "Exact"))).toEqual(word("exact*"));
    // A case-sensitive pattern that continues after its literal start is narrowed by its range.
    expect(subsetFilter(like(field("title"), "A_B%C%"))).toEqual({
        type: "and",
        value: [
            {
                type: "and",
                value: [
                    { type: "gte", field: "title", value: "A" },
                    { type: "lt", field: "title", value: "B" },
                ],
            },
            word("a*"),
        ],
    });
    // A leading wildcard is refused by Foundry, and a substring can start inside a token.
    for (const pattern of ["%foo%", "_oo", "!x"])
        expect(subsetFilter(ilike(field("title"), pattern))).toBeUndefined();
    // Without wildcards, LIKE is case-sensitive equality.
    expect(subsetFilter(like(field("title"), "Exact Title"))).toEqual({
        type: "eq",
        field: "title",
        value: "Exact Title",
    });
    // A token prefix is a superset, so its negation stays local.
    expect(subsetFilter(not(ilike(field("title"), "foo%")))).toBeUndefined();
    expect(analyzeSubsetFilter(ilike(field("title"), "foo%")).predicates).toEqual([
        { path: [], execution: "candidate" },
    ]);
});

test("a case-sensitive LIKE prefix is sent exactly as a string range, so an OR of them is exact", () => {
    const range = (start: string, end: string) => ({
        type: "and",
        value: [
            { type: "gte", field: "title", value: start },
            { type: "lt", field: "title", value: end },
        ],
    });
    expect(subsetFilter(like(field("title"), "Mar%"))).toEqual(range("Mar", "Mas"));
    // An escaped wildcard is a literal character of the start: "50%" and then anything.
    expect(subsetFilter(like(field("title"), "50\\%%"))).toEqual(range("50%", "50&"));
    expect(subsetFilter(like(field("title"), "a*b?\\%"))).toEqual({
        type: "eq",
        field: "title",
        value: "a*b?%",
    });
    // A search that ignores the case of its first letter.
    const search = or(like(field("title"), "Gol%"), like(field("title"), "gol%"));
    expect(subsetFilter(search)).toEqual({ type: "or", value: [range("Gol", "Gom"), range("gol", "gom")] });
    expect(analyzeSubsetFilter(search).predicates.every(({ execution }) => execution === "source")).toBe(
        true
    );
    expect(subsetFilter(not(like(field("title"), "Mar%")))).toMatchObject({ type: "not" });
    // A bound Foundry compares differently is not sent.
    expect(subsetFilter(like(field("title"), "\uFF21%"))).toBeUndefined();
});

test("LIKE prefix ranges select every string the pattern matches, and only those when exact", () => {
    // Characters whose case mapping is unusual: the Kelvin sign, dotted and dotless i, long s,
    // sharp s, a combining dot, an accented letter, a character below U+D800 and one above.
    const alphabet = [
        "a",
        "A",
        "k",
        "K",
        "\u212A",
        "i",
        "I",
        "\u0130",
        "\u0131",
        "s",
        "S",
        "\u017F",
        "\u00DF",
        "\u0307",
        "\u00E9",
        "\u00C9",
        " ",
        "\uD7FF",
        "\uFF21",
    ];
    const values: string[] = [""];
    for (const a of alphabet) {
        values.push(a);
        for (const b of alphabet) {
            values.push(a + b);
            for (const c of ["a", "K", "\u0130", "s"]) values.push(a + b + c);
        }
    }
    const codePoints = (value: string) => [...value].map((char) => char.codePointAt(0)!);
    const compare = (a: string, b: string) => {
        const [x, y] = [codePoints(a), codePoints(b)];
        for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
        return x.length - y.length;
    };
    // Foundry's semantics for the queries a prefix becomes: string ranges by code point.
    const holds = (query: { type: string; value: unknown }, value: string): boolean => {
        switch (query.type) {
            case "and":
                return (query.value as (typeof query)[]).every((child) => holds(child, value));
            case "or":
                return (query.value as (typeof query)[]).some((child) => holds(child, value));
            case "gte":
                return compare(value, query.value as string) >= 0;
            case "lt":
                return compare(value, query.value as string) < 0;
            // A word prefix only narrows a superset further; ignoring it keeps one.
            case "wildcard":
                return true;
            default:
                throw new Error(`Unexpected ${query.type}`);
        }
    };
    for (const prefix of ["k", "K", "ka", "i", "I", "is", "s", "S", "\u00E9", "a s", "\u0130"])
        for (const insensitive of [false, true]) {
            const pattern = `${prefix}%`;
            const filter = (insensitive ? ilike : like)(field("title"), pattern);
            const query = subsetFilter(filter);
            if (!query) continue;
            const exact = analyzeSubsetFilter(filter).predicates.every(
                ({ execution }) => execution === "source"
            );
            for (const value of values) {
                const matched =
                    evaluateQuery([{ key: "row", value: { title: value } }], { where: filter }).length === 1;
                const sent = holds(query as never, value);
                // Every match is sent; an exact filter sends nothing else.
                expect([pattern, insensitive, value, matched && !sent, exact && sent !== matched]).toEqual([
                    pattern,
                    insensitive,
                    value,
                    false,
                    false,
                ]);
            }
        }
});

test("missing-value checks use Foundry's isNull, which is also true for an empty array", () => {
    const arrays = new Map([
        ["tags", false],
        ["required", true],
    ]);
    const missingRank = { type: "isNull", field: "rank", value: true };
    expect(subsetFilter(eq(field("rank"), undefined), arrays)).toEqual(missingRank);
    for (const negated of [ne(field("rank"), undefined), not(eq(field("rank"), undefined))])
        expect(subsetFilter(negated, arrays)).toEqual({ type: "not", value: missingRank });
    expect(subsetFilter(eq(field("rank"), null), arrays)).toBeUndefined();
    expect(subsetFilter(eq(field("nested", "deeper", "value"), undefined), arrays)).toBeUndefined();

    // On arrays, a missing check alone is a superset: isNull is also true for [].
    const missingTags = { type: "isNull", field: "tags", value: true };
    expect(subsetFilter(eq(field("tags"), undefined), arrays)).toEqual(missingTags);
    expect(analyzeSubsetFilter(eq(field("tags"), undefined), arrays).predicates).toEqual([
        { path: [], execution: "candidate" },
    ]);
    expect(subsetFilter(not(eq(field("tags"), undefined)), arrays)).toBeUndefined();
});

test("array length compared with an emptiness bound is exactly Foundry's isNull", () => {
    const arrays = new Map([
        ["tags", false],
        ["required", true],
    ]);
    const tags = length(field("tags"));
    const none = { type: "isNull", field: "tags", value: true };
    const some = { type: "not", value: none };
    // A missing list has length 0, and Foundry's isNull is true for a missing or empty array.
    for (const empty of [eq(tags, 0), eq(0, tags), lt(tags, 1), lte(tags, 0), gt(1, tags), not(gt(tags, 0))])
        expect(subsetFilter(empty, arrays)).toEqual(
            empty.kind === "not" ? { type: "not", value: some } : none
        );
    for (const nonempty of [gt(tags, 0), gte(tags, 1), ne(tags, 0), lt(0, tags), not(eq(tags, 0))])
        expect(subsetFilter(nonempty, arrays)).toEqual(
            nonempty.kind === "not" ? { type: "not", value: none } : some
        );
    expect(subsetFilter(eq(length(field("required")), 0), arrays)).toEqual({
        type: "isNull",
        field: "required",
        value: true,
    });
    expect(analyzeSubsetFilter(and(gt(tags, 0), eq(field("rank"), 1)), arrays).predicates).toEqual([
        { path: [0], execution: "source" },
        { path: [1], execution: "source" },
    ]);
    // Other lengths, and every string length, stay local.
    for (const local of [eq(tags, 2), gt(tags, 1), lte(tags, 3), eq(length(field("title")), 0)]) {
        expect(subsetFilter(local, arrays)).toBeUndefined();
        expect(analyzeSubsetFilter(local, arrays).predicates).toEqual([{ path: [], execution: "adapter" }]);
    }
});

test("negations of exact filters are sent as Foundry's not, which is a plain complement like storage's", () => {
    const rank = { type: "eq", field: "rank", value: 1 } as const;
    expect(subsetFilter(not(eq(field("rank"), 1)))).toEqual({ type: "not", value: rank });
    expect(subsetFilter(ne(field("rank"), 1))).toEqual({ type: "not", value: rank });
    expect(subsetFilter(ne(1, field("rank")))).toEqual({ type: "not", value: rank });
    expect(subsetFilter(not(or(eq(field("rank"), 1), inArray(field("id"), ["a"]))))).toEqual({
        type: "not",
        value: { type: "or", value: [rank, { type: "in", field: "id", value: ["a"] }] },
    });
    expect(subsetFilter(not(not(eq(field("rank"), 1))))).toEqual({
        type: "not",
        value: { type: "not", value: rank },
    });
    expect(analyzeSubsetFilter(and(ne(field("rank"), 1), not(eq(field("id"), "a")))).predicates).toEqual([
        { path: [0], execution: "source" },
        { path: [1, 0], execution: "source" },
    ]);

    // Negating a superset would drop rows, so partial filters stay local.
    for (const approximate of [
        ilike(field("title"), "foo%_"),
        and(eq(field("rank"), 1), eq(field("title"), field("other"))),
        ne(field("left"), field("right")),
        ne(field("parent", "child", "id"), "a"),
    ]) {
        expect(subsetFilter(not(approximate))).toBeUndefined();
        expect(
            analyzeSubsetFilter(not(approximate)).predicates.every(({ execution }) => execution === "adapter")
        ).toBe(true);
    }
});

test("a guard against null on a property that is never null is answered without being sent", () => {
    // What a range comparison compiles to: the value must be present before it is compared.
    const present = and(ne(field("rank"), undefined), ne(field("rank"), null), gte(field("rank"), 1));
    const nullFree = new Set(["rank"]);
    const guarded = analyzeSubsetFilter(present, new Map(), nullFree);
    expect(guarded.query).toEqual({
        type: "and",
        value: [
            { type: "not", value: { type: "isNull", field: "rank", value: true } },
            { type: "gte", field: "rank", value: 1 },
        ],
    });
    expect(guarded.predicates.map((predicate) => predicate.execution)).toEqual([
        "source",
        "source",
        "source",
    ]);
    // Sent to a watch, the filter is the same as before the guard was understood.
    expect(subsetFilter(present, new Map(), nullFree)).toEqual(subsetFilter(present));
    // A property that may decode to null keeps its guard local, and the filter a superset.
    expect(analyzeSubsetFilter(present).predicates.map((predicate) => predicate.execution)).toEqual([
        "source",
        "adapter",
        "source",
    ]);
    // Alone, or as one branch of an OR, the guard selects every row: nothing is sent.
    expect(analyzeSubsetFilter(not(eq(field("rank"), null)), new Map(), nullFree)).toEqual({
        query: undefined,
        predicates: [{ path: [0], execution: "source" }],
    });
    expect(
        analyzeSubsetFilter(or(ne(field("rank"), null), eq(field("title"), "x")), new Map(), nullFree).query
    ).toBeUndefined();
    // The opposite check selects no row, which is not something to send either.
    expect(analyzeSubsetFilter(eq(field("rank"), null), new Map(), nullFree).predicates[0]!.execution).toBe(
        "adapter"
    );
});

test("declared struct fields are sent with Foundry's struct-field identifier, as properties are by name", () => {
    // `status` is a string Foundry indexes Selectable; `score` an integer, compared exactly without it.
    const structs = new Map([
        ["details.status", { kind: "string", exact: true }],
        ["details.score", { kind: "integer", exact: true }],
    ]);
    const send = (filter: Parameters<typeof subsetFilter>[0]) =>
        subsetFilter(filter, new Map(), new Set(), structs);
    const status = { type: "structField", propertyApiName: "details", structFieldApiName: "status" };
    const score = { type: "structField", propertyApiName: "details", structFieldApiName: "score" };
    expect(send(eq(field("details", "status"), "open"))).toEqual({
        type: "eq",
        propertyIdentifier: status,
        value: "open",
    });
    expect(send(inArray(field("details", "status"), ["open", "closed"]))).toEqual({
        type: "in",
        propertyIdentifier: status,
        value: ["open", "closed"],
    });
    expect(send(ne(field("details", "status"), "open"))).toEqual({
        type: "not",
        value: { type: "eq", propertyIdentifier: status, value: "open" },
    });
    expect(send(gt(field("details", "score"), 5))).toEqual({
        type: "gt",
        propertyIdentifier: score,
        value: 5,
    });
    // Foundry's ranges exclude null, which storage orders first.
    expect(send(lt(field("details", "score"), 5))).toEqual({
        type: "or",
        value: [
            { type: "lt", propertyIdentifier: score, value: 5 },
            { type: "isNull", propertyIdentifier: score, value: true },
        ],
    });
    expect(send(eq(field("details", "score"), undefined))).toEqual({
        type: "isNull",
        propertyIdentifier: score,
        value: true,
    });
    // Without wildcards, LIKE is case-sensitive equality on a struct field too.
    expect(send(like(field("details", "status"), "Open"))).toEqual({
        type: "eq",
        propertyIdentifier: status,
        value: "Open",
    });
    // Exact, so aggregates can use them.
    expect(
        exactSubsetFilter(
            and(eq(field("details", "status"), "open"), gte(field("details", "score"), 1)),
            new Map(),
            new Set(),
            structs
        )
    ).toEqual({
        query: {
            type: "and",
            value: [
                { type: "eq", propertyIdentifier: status, value: "open" },
                { type: "gte", propertyIdentifier: score, value: 1 },
            ],
        },
    });
    expect(
        analyzeSubsetFilter(eq(field("details", "status"), "open"), new Map(), new Set(), structs).predicates
    ).toEqual([{ path: [], execution: "source" }]);
});

test("a string struct field Foundry doesn't index Selectable is compared locally", () => {
    // Without the hint Foundry's eq and in on it match nothing and its ranges compare word tokens.
    const structs = new Map([["details.status", { kind: "string", exact: false }]]);
    const status = { type: "structField", propertyApiName: "details", structFieldApiName: "status" };
    for (const local of [
        eq(field("details", "status"), "open"),
        inArray(field("details", "status"), ["open"]),
        ne(field("details", "status"), "open"),
        not(eq(field("details", "status"), "open")),
        gt(field("details", "status"), "m"),
    ]) {
        expect(subsetFilter(local, new Map(), new Set(), structs)).toBeUndefined();
        expect(exactSubsetFilter(local, new Map(), new Set(), structs)).toBeUndefined();
    }
    // Missing checks and the LIKE word prefix work without the hint.
    expect(subsetFilter(eq(field("details", "status"), undefined), new Map(), new Set(), structs)).toEqual({
        type: "isNull",
        propertyIdentifier: status,
        value: true,
    });
    expect(subsetFilter(ilike(field("details", "status"), "Open%"), new Map(), new Set(), structs)).toEqual({
        type: "wildcard",
        propertyIdentifier: status,
        value: "open*",
    });
    // A LIKE without wildcards can't be sent as equality, so it goes as its word prefix, rechecked locally.
    expect(subsetFilter(like(field("details", "status"), "Open"), new Map(), new Set(), structs)).toEqual({
        type: "wildcard",
        propertyIdentifier: status,
        value: "open*",
    });
    expect(
        analyzeSubsetFilter(like(field("details", "status"), "Open"), new Map(), new Set(), structs)
            .predicates
    ).toEqual([{ path: [], execution: "candidate" }]);
});

test("two-segment paths that aren't declared struct fields stay local", () => {
    // A geopoint decodes to { lat, lon } and a list of structs to an array: neither is a struct field.
    for (const local of [
        gt(field("location", "lat"), 40),
        eq(field("links", "target"), "a"),
        eq(field("details", "missing"), "a"),
        eq(field("details", "missing"), undefined),
        ilike(field("location", "lat"), "4%"),
    ])
        expect(subsetFilter(local, new Map(), new Set(), new Map())).toBeUndefined();
});

test("an optional field of an optional struct is never null once decoded", () => {
    const definition: ObjectTypeDef = {
        name: "Task",
        displayName: "Task",
        pluralDisplayName: "Tasks",
        primaryKey: "id",
        properties: [
            { name: "id", displayName: "ID", type: Type.string({}) },
            {
                name: "details",
                displayName: "Details",
                type: Type.optional({
                    type: Type.struct({
                        fields: [
                            {
                                name: "score",
                                displayName: "Score",
                                type: Type.optional({ type: Type.integer({}) }),
                            },
                            { name: "status", displayName: "Status", type: Type.string({}) },
                        ],
                    }),
                }),
            },
            {
                name: "required",
                displayName: "Required",
                type: Type.struct({
                    fields: [
                        { name: "note", displayName: "Note", type: Type.optional({ type: Type.string({}) }) },
                    ],
                }),
            },
        ],
    };
    const ir: OntologyIR = {
        types: [],
        linkTypes: [],
        actionTypes: [],
        functions: [],
        objectTypes: [definition],
    };
    const nullFree = nullFreeProperties(ir, definition);
    expect([...nullFree].sort()).toEqual(["details", "details.score", "id"]);
    // What a range comparison compiles to: its guard against null is true of every row.
    const score = field("details", "score");
    const present = and(ne(score, undefined), ne(score, null), gte(score, 1));
    const structs = structFields(ir, definition);
    expect(exactSubsetFilter(present, new Map(), nullFree, structs)).toBeDefined();
    expect(exactSubsetFilter(present, new Map(), new Set(), structs)).toBeUndefined();
});
