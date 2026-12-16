import { createLiveOntology } from "@party-stack/ontology";
import { objectSubset, resolveSubsetSnapshot } from "@party-stack/ontology-backend/subset";
import { o } from "@party-stack/ontology-spec";
import {
    and,
    eq,
    evaluateQuery,
    field,
    gte,
    ilike,
    inArray,
    like,
    not,
    or,
} from "@party-stack/ontology-storage";
import { eq as same, queryOnce, upper } from "@tanstack/db";
import { Arbitrary, Effect, Logger, Schema } from "effect";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { createFoundryUsersIntegration } from "../users/index.js";
import { makeFoundryOntologyBackend } from "./makeFoundryOntologyBackend.js";
import type { FoundryUsersIntegration } from "./makeFoundryOntologyBackend.js";
import type { SearchJsonQueryV2 } from "@osdk/foundry.ontologies";
import type { OntologyClient } from "@party-stack/foundry-client";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { Order, Query } from "@party-stack/ontology-storage";

// `requireBoundedWindows` against a stand-in for Foundry's object-set endpoint that does what
// breaks a careless reader: a continuation ignores the page size it asks for and uses its first
// page's, pages can come back short or empty, ranges compare strings by code point while sorts
// compare them by UTF-16 code unit, and a string struct field needs a render hint to compare.

const mocks = vi.hoisted(() => ({
    load: vi.fn(),
    type: vi.fn(),
    getBatch: vi.fn(),
    search: vi.fn(),
    list: vi.fn(),
}));
vi.mock("@osdk/foundry.ontologies", async (original) => ({
    ...(await original<typeof import("@osdk/foundry.ontologies")>()),
    OntologyObjectSets: { load: mocks.load },
    ObjectTypesV2: { get: mocks.type },
}));
vi.mock("@osdk/foundry.admin", () => ({
    Users: { getBatch: mocks.getBatch, search: mocks.search, list: mocks.list },
}));

const property = (name: string, type: OntologyIR["objectTypes"][number]["properties"][number]["type"]) => ({
    name,
    displayName: name,
    type,
});
const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Task",
            displayName: "Task",
            pluralDisplayName: "Tasks",
            primaryKey: "id",
            properties: [
                property("id", o.string({})),
                property("title", o.optional({ type: o.string({}) })),
                property("rank", o.optional({ type: o.integer({}) })),
                property("done", o.optional({ type: o.boolean({}) })),
                property(
                    "details",
                    o.optional({
                        type: o.struct({
                            fields: [property("status", o.optional({ type: o.string({}) }))],
                        }),
                    })
                ),
            ],
        },
        {
            name: "User",
            displayName: "User",
            pluralDisplayName: "Users",
            primaryKey: "id",
            properties: [property("id", o.string({})), property("username", o.string({}))],
        },
    ],
};
interface Stored {
    readonly id: string;
    readonly title?: string;
    readonly rank?: number;
    readonly done?: boolean;
    readonly details?: { readonly status?: string };
}
const codePoints = (a: string, b: string) => {
    const [left, right] = [Array.from(a), Array.from(b)];
    for (let index = 0; index < Math.min(left.length, right.length); index++) {
        const difference = left[index]!.codePointAt(0)! - right[index]!.codePointAt(0)!;
        if (difference) return difference;
    }
    return left.length - right.length;
};
const range = (a: unknown, b: unknown) =>
    typeof a === "string" && typeof b === "string" ? codePoints(a, b) : Number(a) - Number(b);
/** A missing value sorts lowest; strings sort by UTF-16 code unit. */
const sorted = (a: unknown, b: unknown) =>
    a === b ? 0 : a === undefined ? -1 : b === undefined ? 1 : (a as number) < (b as number) ? -1 : 1;
const matches = (row: Stored, filter: SearchJsonQueryV2 | undefined): boolean => {
    if (!filter) return true;
    const node = filter as {
        type: string;
        field?: keyof Stored;
        propertyIdentifier?: { type: string; apiName?: keyof Stored };
        value?: unknown;
    };
    const value =
        node.propertyIdentifier?.type === "structField"
            ? row.details?.status
            : row[(node.field ?? node.propertyIdentifier?.apiName) as keyof Stored];
    switch (node.type) {
        case "and":
            return (node.value as SearchJsonQueryV2[]).every((child) => matches(row, child));
        case "or":
            return (node.value as SearchJsonQueryV2[]).some((child) => matches(row, child));
        case "not":
            return !matches(row, node.value as SearchJsonQueryV2);
        case "isNull":
            return (value === undefined) === node.value;
        case "eq":
            return value === node.value;
        case "in":
            return (node.value as unknown[]).includes(value);
        case "lt":
            return value !== undefined && range(value, node.value) < 0;
        case "lte":
            return value !== undefined && range(value, node.value) <= 0;
        case "gt":
            return value !== undefined && range(value, node.value) > 0;
        case "gte":
            return value !== undefined && range(value, node.value) >= 0;
        case "wildcard": {
            if (typeof value !== "string" || typeof node.value !== "string") return false;
            const prefix = node.value.slice(0, -1);
            return value
                .toLowerCase()
                .split(/[^a-z0-9]+/)
                .some((word) => word.startsWith(prefix));
        }
        default:
            throw new Error(`The stand-in does not evaluate ${node.type}.`);
    }
};
interface Provider {
    /** Rows the next pages hold at most, one entry a page; a page beyond the list is full. */
    pages?: number[];
    unsortable?: string[];
    users?: FoundryUsersIntegration;
    strict?: boolean;
    /** Runs after each page is read. */
    afterPage?: (rows: Stored[]) => void;
}
function foundry(data: readonly Stored[], provider: Provider = {}) {
    const rows = [...data];
    const requests: { pageSize: number; pageToken?: string; returned: number; orderBy?: unknown }[] = [];
    mocks.load.mockImplementation(
        async (
            _client: unknown,
            _ontology: string,
            body: {
                objectSet: { type: string; where?: SearchJsonQueryV2 };
                orderBy?: { fields: { field: keyof Stored; direction?: string }[] };
                pageSize: number;
                pageToken?: string;
            }
        ) => {
            const refused = body.orderBy?.fields.find((term) => provider.unsortable?.includes(term.field));
            if (refused)
                throw { errorName: "PropertiesNotSortable", parameters: { properties: [refused.field] } };
            const found = rows.filter((row) => matches(row, body.objectSet.where));
            found.sort((a, b) => {
                for (const term of body.orderBy?.fields ?? []) {
                    const order = sorted(a[term.field], b[term.field]);
                    if (order) return term.direction === "desc" ? -order : order;
                }
                return 0;
            });
            // The page size is the first page's, whatever a continuation asks for.
            const [start, size] = body.pageToken?.split(":").map(Number) ?? [0, body.pageSize];
            const page = found.slice(start, start! + Math.min(size!, provider.pages?.shift() ?? Infinity));
            requests.push({
                pageSize: body.pageSize,
                pageToken: body.pageToken,
                returned: page.length,
                orderBy: body.orderBy,
            });
            const end = start! + page.length;
            const result = {
                data: page.map((row) => JSON.parse(JSON.stringify(row)) as Stored),
                nextPageToken: end < found.length ? `${end}:${size}:${requests.length}` : undefined,
            };
            provider.afterPage?.(rows);
            return result;
        }
    );
    const backend = Effect.runSync(
        Effect.scoped(
            makeFoundryOntologyBackend({
                client: {
                    baseUrl: "https://foundry.example/",
                    ontologyRid: "ontology",
                    fetch: vi.fn(),
                } as unknown as OntologyClient,
                ir,
                watch: false,
                requireBoundedWindows: provider.strict ?? true,
                users: provider.users,
            })
        )
    );
    return {
        backend,
        requests,
        read: () => requests.reduce((sum, request) => sum + request.returned, 0),
        expected: (query: Query) =>
            evaluateQuery(
                rows.map((row) => ({ key: row.id, value: { ...row } })),
                query
            ).map((row) => row.key),
        load: async (query: Query, objectType = "Task") => {
            const request = objectSubset(objectType, query);
            const snapshot = await Effect.runPromise(backend.loadSubset(request));
            const resolved = await Effect.runPromise(resolveSubsetSnapshot(ir, request, snapshot));
            return resolved.snapshot.rows.map((row) => row.key);
        },
    };
}
const tasks = (count: number, more?: (index: number) => Partial<Stored>): Stored[] =>
    Array.from({ length: count }, (_, index) => ({
        id: `t${String(index).padStart(5, "0")}`,
        title: `Title ${String(index).padStart(5, "0")}`,
        rank: index % 7,
        ...more?.(index),
    }));
const by = (name: string, more: Partial<Order> = {}): Order => ({ field: field(name), ...more });
const refused = { operation: "foundry.loadSubset", kind: "NotImplemented", retryable: false };
const failure = (load: Promise<unknown>) =>
    load.then(
        () => undefined,
        (error: unknown) => error
    );
beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => void vi.restoreAllMocks());

test.each([
    ["a boolean sort", { orderBy: [by("done")] }, 'It sorts by "done" (boolean)'],
    [
        "a struct field sort",
        { orderBy: [{ field: field("details", "status") }] },
        'It sorts by "details.status". Foundry sorts only by top-level properties.',
    ],
    [
        "a later sort that places missing values last",
        { orderBy: [by("rank"), by("title", { nulls: "last" })] },
        'Use nulls: "first" for it.',
    ],
    [
        "a case-insensitive prefix",
        { where: ilike(field("title"), "title%") },
        'ilike on "title" in its filter exactly. Use a case-sensitive prefix',
    ],
    [
        "a pattern inside an exact filter",
        { where: and(eq(field("rank"), 1), or(eq(field("rank"), 2), like(field("title"), "%x"))) },
        'like on "title"',
    ],
    ["a negated pattern", { where: not(like(field("title"), "%x")) }, 'like on "title"'],
    [
        "a range from an emoji",
        { where: gte(field("title"), "\u{1F600}") },
        'gte on "title" in its filter exactly. Its value holds an emoji',
    ],
] as const)("%s is refused before any request, saying what to change", async (_name, query, reason) => {
    const f = foundry(tasks(50));
    const error = await failure(f.load({ ...(query as Query), limit: 5 }));
    expect(error).toMatchObject(refused);
    expect(String(error)).toContain(reason);
    // Values in a filter can be private.
    expect(String(error)).not.toMatch(/title%|%x|\u{1F600}/u);
    expect(f.requests).toEqual([]);
});

test("a sort Foundry rejects names the property, and is not tried again without the sort", async () => {
    const f = foundry(tasks(50), { unsortable: ["title"] });
    const error = await failure(f.load({ orderBy: [by("title")], limit: 5 }));
    expect(error).toMatchObject(refused);
    expect(String(error)).toContain('Foundry cannot sort by "title"');
    expect(mocks.load).toHaveBeenCalledTimes(1);
});

test("a limit of 0 reads nothing, whatever the filter and sort", async () => {
    const f = foundry(tasks(50), {
        users: createFoundryUsersIntegration({ objectType: "User", lens: { operations: [] } }),
    });
    for (const query of [
        {},
        { offset: 3 },
        { orderBy: [by("done")] },
        { where: ilike(field("title"), "%x%") },
    ])
        expect(await f.load({ ...query, limit: 0 })).toEqual([]);
    expect(await f.load({ limit: 0 }, "User")).toEqual([]);
    expect(f.requests).toEqual([]);
    expect(mocks.list).not.toHaveBeenCalled();
});

test("a window as wide as one page is one request, and a wider one is refused before it", async () => {
    const f = foundry(tasks(10_050));
    for (const query of [{ limit: 10_001 }, { limit: 9_990, offset: 11 }]) {
        const error = await failure(f.load({ orderBy: [by("title")], ...query }));
        expect(error).toMatchObject(refused);
        expect(String(error)).toContain("It asks for 10001 rows");
    }
    expect(f.requests).toEqual([]);
    expect(await f.load({ orderBy: [by("title")], limit: 10_000 })).toHaveLength(10_000);
    expect(f.requests.map((request) => [request.pageSize, request.returned])).toEqual([[10_000, 10_000]]);
});

test("by default a wider window reads continuations, which can return more rows than were left", async () => {
    const f = foundry(tasks(25_000), { strict: false });
    expect(await f.load({ orderBy: [by("title")], limit: 10_001 })).toHaveLength(10_001);
    expect(f.requests.map((request) => [request.pageSize, request.returned])).toEqual([
        [10_000, 10_000],
        [1, 10_000],
    ]);
});

test("more primary keys than one page holds are still bounded by the keys", async () => {
    const rows = tasks(12_000);
    const f = foundry(rows);
    const where = inArray(
        field("id"),
        rows.slice(0, 11_000).map((row) => row.id)
    );
    expect(await f.load({ where, orderBy: [by("done")], limit: 11_000 })).toHaveLength(11_000);
    expect(f.read()).toBe(11_000);
});

test("primary keys beside other conditions bound a filter Foundry cannot apply", async () => {
    const f = foundry(tasks(100));
    const query = {
        where: and(inArray(field("id"), ["t00001", "t00002", "t00003"]), ilike(field("title"), "%2")),
        orderBy: [by("done")],
        limit: 3,
    };
    expect(await f.load(query)).toEqual(["t00002"]);
    expect(f.read()).toBeLessThanOrEqual(3);
    await expect(f.load({ ...query, limit: 2 })).rejects.toMatchObject(refused);
    expect(await f.load({ ...query, where: and(inArray(field("id"), []), query.where) })).toEqual([]);
});

test("a short page is finished by another first page, so no more rows are read than asked for", async () => {
    const f = foundry(tasks(100), { pages: [3, 1] });
    const query = { orderBy: [by("rank"), by("title")], limit: 10 };
    expect(await f.load(query)).toEqual(f.expected(query));
    expect(f.requests.map(({ pageSize, pageToken, returned }) => [pageSize, pageToken, returned])).toEqual([
        [10, undefined, 3],
        [7, undefined, 1],
        [6, undefined, 6],
    ]);
});

test("after an empty page the same search continues, and a cursor that does not move is an error", async () => {
    const f = foundry(tasks(100), { pages: [0, 0] });
    const query = { orderBy: [by("title")], limit: 10 };
    expect(await f.load(query)).toEqual(f.expected(query));
    expect(f.requests.map((request) => request.returned)).toEqual([0, 0, 10]);
    mocks.load.mockReset().mockResolvedValue({ data: [], nextPageToken: "same" });
    await expect(f.load(query)).rejects.toMatchObject({ kind: "InvalidResponse", retryable: false });
    expect(mocks.load).toHaveBeenCalledTimes(2);
});

test("a cycle of empty pages fails as soon as a token repeats", async () => {
    const f = foundry([]);
    mocks.load
        .mockReset()
        .mockResolvedValueOnce({ data: [], nextPageToken: "a" })
        .mockResolvedValueOnce({ data: [], nextPageToken: "b" })
        .mockResolvedValueOnce({ data: [], nextPageToken: "a" })
        .mockResolvedValue({ data: [] });
    await expect(f.load({ orderBy: [by("title")], limit: 5 })).rejects.toMatchObject({
        kind: "InvalidResponse",
        retryable: false,
    });
    expect(mocks.load).toHaveBeenCalledTimes(3);
});

test("a page with more rows than it asks for is an error", async () => {
    const f = foundry([]);
    mocks.load.mockReset().mockResolvedValue({ data: tasks(6) });
    await expect(f.load({ orderBy: [by("title")], limit: 5 })).rejects.toMatchObject({
        kind: "InvalidResponse",
        retryable: false,
    });
});

test("a row that moves between two pages fails the read for now", async () => {
    const f = foundry(tasks(20), {
        pages: [3],
        afterPage: (rows) => {
            const index = rows.findIndex((row) => row.id === "t00001");
            rows[index] = { ...rows[index]!, title: "Title 00004b" };
        },
    });
    const query = { orderBy: [by("title")], limit: 6 };
    await expect(f.load(query)).rejects.toMatchObject({ kind: "Unavailable", retryable: true });
    expect(await f.load(query)).toEqual(f.expected(query));
});

/** Sorted by code unit: "z", the emoji, then the private-use character. By code point, the last
 * two are the other way round, so a range from either would skip or repeat the other. */
const symbols: Stored[] = [
    { id: "a", title: "a" },
    { id: "b", title: "b" },
    { id: "z", title: "z" },
    { id: "emoji", title: "\u{1F600}" },
    { id: "private", title: "\uE000" },
    { id: "private2", title: "\uE001" },
];
const order = [by("title")];
const afterEmoji = { values: ["\u{1F600}"], key: "emoji" };
test("a page after an emoji is refused, and a limit that counts the rows before it reads the same rows", async () => {
    const f = foundry(symbols);
    for (const [after, name] of [
        [afterEmoji, "title"],
        [{ values: ["\uE000"], key: "private" }, "title"],
        [{ values: ["b"], key: "\u{1F600}" }, "id"],
    ] as const) {
        const error = await failure(f.load({ orderBy: order, after, limit: 1 }));
        expect(error).toMatchObject(refused);
        expect(String(error)).toContain(`Its cursor's "${name}" holds an emoji`);
    }
    expect(f.requests).toEqual([]);
    const query = { orderBy: order, limit: 5 };
    expect((await f.load(query)).slice(4)).toEqual(["private"]);
    expect(f.read()).toBe(5);
    // The last row of a short page is a cursor too.
    const short = foundry(symbols, { pages: [4] });
    await expect(short.load(query)).rejects.toMatchObject(refused);
    expect(short.read()).toBe(4);
});

test("by default a page after an emoji reads the rows before it again, says so once, and is right", async () => {
    const f = foundry(symbols, { strict: false });
    const warnings: string[] = [];
    const logger = Logger.make(({ message }) => void warnings.push(String(message)));
    const load = async (query: Query) => {
        const request = objectSubset("Task", query);
        const snapshot = await Effect.runPromise(
            f.backend.loadSubset(request).pipe(Effect.provide(Logger.layer([logger])))
        );
        const resolved = await Effect.runPromise(resolveSubsetSnapshot(ir, request, snapshot));
        return resolved.snapshot.rows.map((row) => row.key);
    };
    for (const limit of [1, 2, 3])
        expect(await load({ orderBy: order, after: afterEmoji, limit })).toEqual(
            ["private", "private2"].slice(0, limit)
        );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"title" holds an emoji');
});

// Whatever pages Foundry returns, a bounded window is the query's own rows or a refusal, and the
// rows read in all never exceed its offset and limit.
const Title = Schema.UndefinedOr(Schema.Literals(["", "A", "a", "aa", "\u{1F600}", "\uE000"]));
const Scenario = Schema.Struct({
    rows: Schema.Array(
        Schema.Struct({
            id: Schema.Literals(["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"]),
            title: Title,
            rank: Schema.UndefinedOr(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 }))),
        })
    ).check(Schema.isMaxLength(12)),
    sort: Schema.Literals(["title", "rank", "id"]),
    direction: Schema.Literals(["asc", "desc"]),
    nulls: Schema.Literals(["first", "last"]),
    filtered: Schema.Boolean,
    limit: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8 })),
    offset: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })),
    /** Start after one of the matching rows, instead of an offset. */
    cursor: Schema.UndefinedOr(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 11 }))),
    pages: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 }))).check(
        Schema.isMaxLength(5)
    ),
});
test("a bounded window is exact and never reads past its limit, whatever pages come back", async () => {
    const seen = { served: 0, refused: 0 };
    const check = async (scenario: typeof Scenario.Type) => {
        const rows = [...new Map(scenario.rows.map((row) => [row.id, row as Stored])).values()];
        const f = foundry(rows, { pages: [...scenario.pages] });
        const orderBy = [
            by(scenario.sort, { direction: scenario.direction, nulls: scenario.nulls }),
            by("id"),
        ];
        const base: Query = { orderBy, ...(scenario.filtered ? { where: gte(field("rank"), 1) } : {}) };
        const all = f.expected(base);
        const at = rows.find(
            (row) => row.id === all[scenario.cursor === undefined ? -1 : scenario.cursor % all.length]
        );
        const query: Query = {
            ...base,
            limit: scenario.limit,
            ...(at
                ? { after: { values: [at[scenario.sort], at.id], key: at.id } }
                : { offset: scenario.offset }),
        };
        const loaded = await f.load(query).then(
            (keys) => ({ keys }),
            (error: { kind: string }) => ({ error })
        );
        const bound = scenario.limit && scenario.limit + (query.offset ?? 0);
        if (f.read() > bound) return false;
        if ("keys" in loaded) {
            seen.served++;
            return JSON.stringify(loaded.keys) === JSON.stringify(f.expected(query));
        }
        seen.refused++;
        // Only a cursor on one of the two unsendable titles can be refused.
        return loaded.error.kind === "NotImplemented" && scenario.sort === "title";
    };
    const result = await Effect.runPromise(
        Arbitrary.checkEffect(
            Arbitrary.schema(Scenario),
            (scenario) => Effect.tryPromise(() => check(scenario)),
            { runs: 1500 }
        )
    );
    expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
    expect(seen.served).toBeGreaterThan(1000);
    expect(seen.refused).toBeGreaterThan(5);
}, 60_000);

const status = field("details", "status");
const hinted = (selectable: boolean) => ({
    properties: {
        details: {
            dataType: {
                type: "struct",
                structFieldTypes: [
                    {
                        apiName: "status",
                        typeClasses: selectable ? [{ kind: "render_hint", name: "SELECTABLE" }] : [],
                    },
                ],
            },
        },
    },
});
const staffed = () => tasks(40, (index) => ({ details: { status: index % 4 ? "Closed" : "Open" } }));
test("a hint lookup that fails for now fails the read for now, and the next read recovers", async () => {
    const f = foundry(staffed());
    const query = { where: eq(status, "Open"), orderBy: [by("title")], limit: 5 };
    mocks.type
        .mockRejectedValueOnce({ statusCode: 503 })
        .mockRejectedValueOnce({
            statusCode: 429,
            response: { status: 429, headers: { "retry-after": "7" } },
        })
        .mockResolvedValue(hinted(true));
    const first = await failure(f.load(query));
    expect(first).toMatchObject({ operation: "foundry.loadSubset", kind: "Unavailable", retryable: true });
    expect(String(first)).toContain("Foundry did not say which Task struct fields are Selectable");
    await expect(f.load(query)).rejects.toMatchObject({
        kind: "RateLimited",
        retryable: true,
        retryAfterMs: 7_000,
    });
    expect(f.requests).toEqual([]);
    expect(await f.load(query)).toEqual(f.expected(query));
    expect(await f.load(query)).toEqual(f.expected(query));
    expect(f.requests.map((request) => request.returned)).toEqual([5, 5]);
    // Known from the third read on.
    expect(mocks.type).toHaveBeenCalledTimes(3);
});

test("a struct field without its hint is refused for good, once Foundry says so", async () => {
    const f = foundry(staffed());
    mocks.type.mockResolvedValue(hinted(false));
    for (let attempt = 0; attempt < 2; attempt++) {
        const error = await failure(f.load({ where: eq(status, "Open"), limit: 5 }));
        expect(error).toMatchObject(refused);
        expect(String(error)).toContain(
            'eq on "details.status" in its filter exactly. Give that struct field'
        );
    }
    expect(mocks.type).toHaveBeenCalledTimes(1);
    expect(f.requests).toEqual([]);
});

test("a bounded read asks for hints only when they decide whether its filter is exact", async () => {
    const f = foundry(staffed());
    mocks.type.mockRejectedValue({ statusCode: 503 });
    // Never exact, hinted or not: refused for good, with the failing lookup not consulted, and
    // without advising a hint that would not help.
    for (const [where, reason] of [
        [and(eq(status, "Open"), ilike(field("title"), "%x")), 'ilike on "title"'],
        [ilike(status, "op%"), 'Use a case-sensitive prefix, such as like "abc%".'],
    ] as const) {
        const error = await failure(f.load({ where, limit: 5 }));
        expect(error).toMatchObject(refused);
        expect(String(error)).toContain(reason);
        expect(String(error)).not.toContain("Selectable");
    }
    // Exact either way.
    const missing = { where: not(eq(status, undefined)), orderBy: [by("title")], limit: 5 };
    expect(await f.load(missing)).toEqual(f.expected(missing));
    expect(mocks.type).not.toHaveBeenCalled();
});

test("a hint lookup that retrying cannot fix is a refusal, and a lost sign-in stays one", async () => {
    const f = foundry(staffed());
    const query = { where: eq(status, "Open"), limit: 5 };
    mocks.type.mockRejectedValueOnce({ statusCode: 403 }).mockRejectedValueOnce({ statusCode: 401 });
    await expect(f.load(query)).rejects.toMatchObject(refused);
    await expect(f.load(query)).rejects.toMatchObject({ kind: "Unauthenticated" });
    expect(f.requests).toEqual([]);
});

const users = () => createFoundryUsersIntegration({ objectType: "User", lens: { operations: [] } });
test("users looked up by ID are bounded by the IDs; lists, searches and more IDs than rows are refused", async () => {
    const f = foundry([], { users: users() });
    mocks.getBatch.mockImplementation(async (_client: unknown, batch: { userId: string }[]) => ({
        data: Object.fromEntries(batch.map(({ userId }) => [userId, { id: userId, username: userId }])),
    }));
    expect(await f.load({ where: eq(field("id"), "u1"), limit: 1 }, "User")).toEqual(["u1"]);
    // Sorted here, since every row it could return is read.
    const named = { where: inArray(field("id"), ["u1", "u3", "u2", "u1"]), limit: 3 };
    expect(await f.load({ ...named, orderBy: [by("username", { direction: "desc" })] }, "User")).toEqual([
        "u3",
        "u2",
        "u1",
    ]);
    const narrowed = and(named.where, ilike(field("username"), "u2"));
    expect(await f.load({ where: narrowed, limit: 3 }, "User")).toEqual(["u2"]);
    expect(mocks.getBatch.mock.calls.map((call) => (call[1] as unknown[]).length)).toEqual([1, 3, 3]);
    for (const [query, reason] of [
        [{ ...named, limit: 2 }, "names 3 user IDs for 2 rows"],
        [{ limit: 5 }, "Filter by user ID"],
        [{ where: ilike(field("username"), "u%"), limit: 5 }, "Filter by user ID"],
        [{ where: or(eq(field("id"), "u1"), ilike(field("username"), "u%")), limit: 5 }, "Filter by user ID"],
    ] as const) {
        const error = await failure(f.load(query, "User"));
        expect(error).toMatchObject(refused);
        expect(String(error)).toContain(reason);
    }
    expect(mocks.getBatch).toHaveBeenCalledTimes(3);
    expect(mocks.search).not.toHaveBeenCalled();
    expect(mocks.list).not.toHaveBeenCalled();
});

test.each([NaN, -1, 0.5])("rejects an invalid user count of %s before loading", async (count) => {
    const loadSubset = vi.fn(() => Promise.resolve({ rows: [], complete: true }));
    const f = foundry([], { users: { objectType: "User", loadSubset, maxRows: () => count } });
    await expect(f.load({ limit: 5 }, "User")).rejects.toMatchObject(refused);
    expect(loadSubset).not.toHaveBeenCalled();
});

test("a users integration that does not say how many users it fetches is not trusted with a limit", async () => {
    const loadSubset = vi.fn(() => Promise.resolve({ rows: [], complete: true }));
    const f = foundry([], { users: { objectType: "User", loadSubset } });
    await expect(f.load({ where: eq(field("id"), "u1"), limit: 1 }, "User")).rejects.toMatchObject(refused);
    expect(loadSubset).not.toHaveBeenCalled();
    await f.load({ where: eq(field("id"), "u1") }, "User");
    expect(loadSubset).toHaveBeenCalledTimes(1);
});

const lexical = { direction: "asc", nulls: "last", stringSort: "lexical" } as const;
const openLive = async (f: ReturnType<typeof foundry>) => {
    const live = await createLiveOntology({ ir, backend: f.backend });
    return { live, task: live.objects.Task! };
};
test("from a live query to Foundry: a limit that cannot be sent fails without a request", async () => {
    const f = foundry(tasks(500));
    const { live, task } = await openLive(f);
    try {
        const locale = { ...lexical, stringSort: "locale" } as const;
        await expect(
            queryOnce((q) =>
                q
                    .from({ task })
                    .orderBy(({ task }) => task.title, locale)
                    .limit(5)
            )
        ).rejects.toThrow('It sorts "title" by locale');
        await expect(
            queryOnce((q) =>
                q
                    .from({ task })
                    .where(({ task }) => same(upper(task.title as string), "TITLE 00001"))
                    .orderBy(({ task }) => task.title, lexical)
                    .limit(5)
            )
        ).rejects.toThrow("computes a value with upper()");
        expect(f.requests).toEqual([]);
        const shown = await queryOnce((q) =>
            q
                .from({ task })
                .orderBy(({ task }) => task.title, lexical)
                .limit(5)
        );
        expect(shown).toHaveLength(5);
        expect(f.requests.map((request) => request.pageSize)).toEqual([9]);
    } finally {
        await live.cleanup();
    }
});

test("from a live query to Foundry: by default the same lists still load every matching row", async () => {
    const f = foundry(tasks(500), { strict: false });
    const { live, task } = await openLive(f);
    try {
        const shown = await queryOnce((q) =>
            q
                .from({ task })
                .orderBy(({ task }) => task.title, { ...lexical, stringSort: "locale" })
                .limit(5)
        );
        expect(shown).toHaveLength(5);
        expect(f.requests.map((request) => [request.pageSize, request.returned])).toEqual([[10_000, 500]]);
    } finally {
        await live.cleanup();
    }
});

test("from a live query to Foundry: a failed hint lookup can be tried again", async () => {
    const f = foundry(staffed());
    mocks.type.mockRejectedValueOnce({ statusCode: 503 }).mockResolvedValue(hinted(true));
    const { live, task } = await openLive(f);
    const open = () =>
        queryOnce((q) =>
            q
                .from({ task })
                .where(({ task }) => same((task.details as { status: string }).status, "Open"))
                .orderBy(({ task }) => task.title, lexical)
                .limit(5)
        );
    try {
        await expect(open()).rejects.toMatchObject({ kind: "Unavailable", retryable: true });
        expect(f.requests).toEqual([]);
        expect(await open()).toHaveLength(5);
        expect(f.requests.every((request) => request.pageSize <= 10)).toBe(true);
    } finally {
        await live.cleanup();
    }
});
