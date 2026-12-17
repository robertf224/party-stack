import { createLiveOntology } from "@party-stack/ontology";
import { readBudget } from "@party-stack/ontology-backend";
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
import { Arbitrary, Effect, Logger, References, Schema, Tracer } from "effect";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { makeFoundryBackend as makeConnectedBackend } from "../backend.js";
import { createFoundryUsersIntegration } from "../users/index.js";
import { makeFoundryOntologyBackend } from "./makeFoundryOntologyBackend.js";
import type { FoundryUsersIntegration } from "./makeFoundryOntologyBackend.js";
import type { SearchJsonQueryV2 } from "@osdk/foundry.ontologies";
import type { OntologyClient } from "@party-stack/foundry-client";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { Order, Query } from "@party-stack/ontology-storage";

// Read limits against a stand-in for Foundry's object-set endpoint that does what breaks a
// careless reader: a continuation ignores the page size it asks for and uses its first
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
    limits?: { maxOverfetchFactor?: number; maxUnboundedRows?: number };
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
            // Model a keyed lookup without making the stand-in scan thousands of IDs for every row.
            const where = body.objectSet.where;
            const ids =
                where?.type === "in" && where.field === "id" ? new Set<unknown>(where.value) : undefined;
            const found = rows.filter((row) => (ids ? ids.has(row.id) : matches(row, where)));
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
                ...provider.limits,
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
            // Rejected sorts are expected in the generated scenarios.
            const snapshot = await Effect.runPromise(
                backend.loadSubset(request).pipe(Effect.provideService(References.MinimumLogLevel, "Error"))
            );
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
/** No read may fetch more rows than it asks for. */
const exact = { maxOverfetchFactor: 1, maxUnboundedRows: 0 };

/** Every other title ends in "x". */
const marked = () =>
    tasks(50, (index) => (index % 2 ? {} : { title: `Title ${String(index).padStart(5, "0")}x` }));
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
        { where: ilike(field("title"), "title 0001%") },
        'ilike on "title" in its filter exactly, so it reads rows that may not match. Use a case-sensitive prefix',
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
        'gte on "title" in its filter exactly, so it reads rows that may not match. Its value holds an emoji',
    ],
] as const)(
    "%s is answered from a bounded read within the budget, and fails past it saying what to change",
    async (_name, shape, reason) => {
        const query = { ...(shape as Query), limit: 5 };
        // 50 rows fit the default budget of 10,000.
        const fits = foundry(marked());
        expect(await fits.load(query)).toEqual(fits.expected(query));
        expect(fits.read()).toBeLessThanOrEqual(50);

        const tight = foundry(marked(), { limits: exact });
        const error = await failure(tight.load(query));
        expect(error).toMatchObject(refused);
        expect(String(error)).toContain("This read of Task would fetch more than 5 rows");
        expect(String(error)).toContain(reason);
        // Values in a filter can be private.
        expect(String(error)).not.toMatch(/title 0001%|%x|\u{1F600}/u);
        expect(tight.read()).toBeLessThanOrEqual(6);
    }
);
test("a sort Foundry rejects is read by primary key within the budget and sorted here", async () => {
    const f = foundry(tasks(50), { unsortable: ["title"] });
    const query = { orderBy: [by("title", { direction: "desc" })], limit: 5 };
    expect(await f.load(query)).toEqual(f.expected(query));
    // Foundry rejected the first request, which asked for five rows by title.
    expect(mocks.load.mock.calls[0]![2]).toMatchObject({ pageSize: 5 });
    expect(f.requests.map((request) => [request.pageSize, request.orderBy])).toEqual([
        [10_000, { fields: [{ field: "id", direction: "asc" }] }],
    ]);
    const tight = foundry(tasks(50), { unsortable: ["title"], limits: { maxUnboundedRows: 20 } });
    const error = await failure(tight.load(query));
    expect(error).toMatchObject(refused);
    expect(String(error)).toContain('Foundry cannot sort by "title"');
    expect(tight.read()).toBeLessThanOrEqual(21);
});
test("a rejected sort after the missing rows shares their budget and counts every request", async () => {
    const query = { orderBy: [by("title", { direction: "desc", nulls: "first" })], limit: 5 };
    const options = { unsortable: ["title"], limits: exact };
    const data = tasks(5, (index) => (index < 4 ? { title: undefined } : {}));
    const f = foundry(data, options);
    const spans: Tracer.Span[] = [];
    const tracer = Tracer.make({
        span(options) {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
        },
    });
    const request = objectSubset("Task", query);
    const snapshot = await Effect.runPromise(
        f.backend.loadSubset(request).pipe(Effect.provideService(Tracer.Tracer, tracer))
    );
    const resolved = await Effect.runPromise(resolveSubsetSnapshot(ir, request, snapshot));
    expect(resolved.snapshot.rows.map((row) => row.key)).toEqual(f.expected(query));
    // Four missing titles by ID, a rejected sort by title, then only the remaining titles by ID.
    expect(f.requests.map(({ pageSize, returned }) => [pageSize, returned])).toEqual([
        [5, 4],
        [2, 1],
    ]);
    expect(snapshot.fetchedRows).toBe(f.read());
    expect(mocks.load).toHaveBeenCalledTimes(3);
    expect(spans.find((span) => span.name === "Foundry.loadSubset")?.attributes.get("requests")).toBe(3);

    const more = foundry([...data, { id: "extra", title: "Extra" }], options);
    await expect(more.load(query)).rejects.toMatchObject(refused);
    expect(more.read()).toBe(6);
});

test("a sort rejected between pages charges rows discarded before the fallback", async () => {
    const read = (budget: number) => {
        const unsortable: string[] = [];
        return foundry(tasks(5), {
            limits: { maxUnboundedRows: budget },
            pages: [2],
            unsortable,
            afterPage: () => unsortable.push("title"),
        });
    };
    const query = { orderBy: [by("title")], limit: 5 };
    const fits = read(7);
    const snapshot = await Effect.runPromise(fits.backend.loadSubset(objectSubset("Task", query)));
    expect(snapshot.rows).toHaveLength(5);
    expect(snapshot.fetchedRows).toBe(7);
    expect(fits.read()).toBe(7);

    const tight = read(5);
    await expect(tight.load(query)).rejects.toMatchObject(refused);
    expect(tight.read()).toBe(6);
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

test("a read without a limit fetches at most one row more than maxUnboundedRows", async () => {
    const all = foundry(tasks(10_000));
    expect(await all.load({})).toHaveLength(10_000);
    expect(all.requests.map((request) => [request.pageSize, request.returned])).toEqual([[10_000, 10_000]]);
    const more = foundry(tasks(10_050));
    const error = await failure(more.load({ where: gte(field("rank"), 0) }));
    expect(error).toMatchObject(refused);
    expect(String(error)).toContain("It has no limit");
    // The rest is asked for as a first page of the one row left to read, never a continuation.
    expect(more.requests.map(({ pageSize, pageToken, returned }) => [pageSize, pageToken, returned])).toEqual(
        [
            [10_000, undefined, 10_000],
            [1, undefined, 1],
        ]
    );
});

test("a read naming primary keys can exceed the unbounded cap without a limit", async () => {
    const named = foundry(tasks(12_000));
    const where = inArray(
        field("id"),
        tasks(11_000).map((row) => row.id)
    );
    expect(await named.load({ where })).toHaveLength(11_000);
    expect(named.read()).toBe(11_000);
});

test("a window Foundry sorts and filters reads its own rows by first pages, however wide", async () => {
    const f = foundry(tasks(25_000), { limits: exact });
    const query = { orderBy: [by("title")], where: gte(field("rank"), 0), limit: 14_990, offset: 10 };
    expect(await f.load(query)).toEqual(f.expected(query));
    expect(f.requests.map(({ pageSize, pageToken, returned }) => [pageSize, pageToken, returned])).toEqual([
        [10_000, undefined, 10_000],
        [5_000, undefined, 5_000],
    ]);
});

test("without limits a wider window reads continuations, which can return more rows than were left", async () => {
    const f = foundry(tasks(25_000), { limits: { maxUnboundedRows: Infinity } });
    expect(await f.load({ orderBy: [by("title")], limit: 10_001 })).toHaveLength(10_001);
    expect(f.requests.map((request) => [request.pageSize, request.returned])).toEqual([
        [10_000, 10_000],
        [1, 10_000],
    ]);
});

test("the overfetch factor bounds an approximate filter, and maxUnboundedRows caps it", async () => {
    // Foundry is sent "title" as a word prefix: the first matches are rows 40 to 43, so the window
    // needs 44 rows.
    const query = { where: ilike(field("title"), "title 0004%"), orderBy: [by("id")], limit: 4 };
    for (const [limits, fits] of [
        [{ maxOverfetchFactor: 2 }, false],
        [{ maxOverfetchFactor: 11 }, true],
        [{ maxOverfetchFactor: 11, maxUnboundedRows: 20 }, false],
        [{}, true],
    ] as const) {
        const f = foundry(tasks(100), { limits });
        const budget = readBudget({ maxOverfetchFactor: Infinity, maxUnboundedRows: 10_000, ...limits }, 4);
        const outcome = await f.load(query).then(
            (keys) => keys,
            (error: unknown) => String(error)
        );
        const exceeded = expect.stringContaining(`would fetch more than ${budget} rows`);
        expect(outcome).toEqual(fits ? f.expected(query) : exceeded);
        expect(f.read()).toBeLessThanOrEqual(budget + 1);
    }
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
    const query = {
        where: and(inArray(field("id"), ["t00001", "t00002", "t00003"]), ilike(field("title"), "%2")),
        orderBy: [by("done")],
        limit: 2,
    };
    const f = foundry(tasks(100));
    expect(await f.load(query)).toEqual(["t00002"]);
    expect(f.read()).toBeLessThanOrEqual(3);
    // Three keys for two rows, with no rows to spare.
    const tight = foundry(tasks(100), { limits: exact });
    await expect(tight.load(query)).rejects.toMatchObject(refused);
    expect(tight.read()).toBeLessThanOrEqual(3);
    expect(await f.load({ ...query, where: and(inArray(field("id"), []), query.where) })).toEqual([]);
});

test("a short page is finished by another first page, so no more rows are read than asked for", async () => {
    const f = foundry(tasks(100), { pages: [3, 1], limits: exact });
    const query = { orderBy: [by("rank"), by("title")], limit: 10 };
    expect(await f.load(query)).toEqual(f.expected(query));
    expect(f.requests.map(({ pageSize, pageToken, returned }) => [pageSize, pageToken, returned])).toEqual([
        [10, undefined, 3],
        [7, undefined, 1],
        [6, undefined, 6],
    ]);
});

test("after an empty page the same search continues, and a cursor that does not move is an error", async () => {
    const f = foundry(tasks(100), { pages: [0, 0], limits: exact });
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

test("a page with more rows than it asks for, or rows without keys, is an error", async () => {
    const f = foundry([]);
    mocks.load.mockReset().mockResolvedValue({ data: tasks(6) });
    await expect(f.load({ orderBy: [by("title")], limit: 5 })).rejects.toMatchObject({
        kind: "InvalidResponse",
        retryable: false,
    });
    mocks.load.mockReset().mockResolvedValue({ data: [{ title: "no key" }] });
    await expect(f.load({})).rejects.toMatchObject({ kind: "InvalidResponse", retryable: false });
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
    { id: "private", title: "" },
    { id: "private2", title: "" },
];
const order = [by("title")];
const afterEmoji = { values: ["\u{1F600}"], key: "emoji" };
test("a page after an emoji reads the rows before it again within the budget, or fails", async () => {
    for (const [after, name] of [
        [afterEmoji, "title"],
        [{ values: [""], key: "private" }, "title"],
        [{ values: ["b"], key: "\u{1F600}" }, "id"],
    ] as const) {
        const query = { orderBy: order, after, limit: 1 };
        const f = foundry(symbols);
        expect(await f.load(query)).toEqual(f.expected(query));
        const tight = foundry(symbols, { limits: exact });
        const error = await failure(tight.load(query));
        expect(error).toMatchObject(refused);
        expect(String(error)).toContain(`A cursor on "${name}" holds an emoji`);
        expect(tight.read()).toBeLessThanOrEqual(2);
    }
    const query = { orderBy: order, limit: 5 };
    const f = foundry(symbols, { limits: exact });
    expect((await f.load(query)).slice(4)).toEqual(["private"]);
    expect(f.read()).toBe(5);
    // The last row of a short page is a cursor too: its search goes on by token when a whole page
    // fits the budget.
    const short = foundry(symbols, { pages: [4] });
    expect(await short.load(query)).toEqual(short.expected(query));
    expect(short.requests.map((request) => [request.pageSize, request.pageToken !== undefined])).toEqual([
        [5, false],
        [5, true],
    ]);
    const tight = foundry(symbols, { pages: [4], limits: exact });
    await expect(tight.load(query)).rejects.toThrow('A cursor on "title" holds an emoji');
    expect(tight.read()).toBe(4);
});

test("without limits a page after an emoji reads the rows before it again, says so once, and is right", async () => {
    const f = foundry(symbols, { limits: { maxUnboundedRows: Infinity } });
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

// Whatever pages Foundry returns, a budgeted read is the query's own rows or a failure, and never
// fetches more than one row past its budget.
const Title = Schema.UndefinedOr(Schema.Literals(["", "A", "a", "aa", "one A", "\u{1F600}", ""]));
const Scenario = Schema.Struct({
    rows: Schema.Array(
        Schema.Struct({
            id: Schema.Literals(["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"]),
            title: Title,
            rank: Schema.UndefinedOr(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 }))),
        })
    ).check(Schema.isMaxLength(12)),
    sort: Schema.Literals(["title", "rank", "id", "done"]),
    rejectSort: Schema.Boolean,
    direction: Schema.Literals(["asc", "desc"]),
    nulls: Schema.Literals(["first", "last"]),
    filtered: Schema.Literals(["none", "exact", "superset"]),
    limit: Schema.UndefinedOr(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8 }))),
    offset: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })),
    /** Start after one of the matching rows, instead of an offset. */
    cursor: Schema.UndefinedOr(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 11 }))),
    pages: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 }))).check(
        Schema.isMaxLength(5)
    ),
    /** 0 for no factor but maxUnboundedRows. */
    factor: Schema.Literals([1, 1.5, 0]),
    unbounded: Schema.Literals([0, 3, 10_000]),
});
test("a budgeted read is exact or fails, and never fetches more than one row past its budget", async () => {
    const seen = { served: 0, failed: 0 };
    const check = async (scenario: typeof Scenario.Type) => {
        const rows = [...new Map(scenario.rows.map((row) => [row.id, row as Stored])).values()];
        const limits = {
            maxOverfetchFactor: scenario.factor || Infinity,
            maxUnboundedRows: scenario.unbounded,
        };
        const f = foundry(rows, {
            pages: [...scenario.pages],
            limits,
            unsortable: scenario.rejectSort ? ["title", "rank"] : [],
        });
        const orderBy = [
            by(scenario.sort, { direction: scenario.direction, nulls: scenario.nulls }),
            by("id"),
        ];
        // Foundry matches a word prefix anywhere, including the A in "one A".
        const where =
            scenario.filtered === "exact"
                ? gte(field("rank"), 1)
                : scenario.filtered === "superset"
                  ? ilike(field("title"), "a%")
                  : undefined;
        const base: Query = { orderBy, ...(where ? { where } : {}) };
        const all = f.expected(base);
        const at =
            scenario.limit === undefined
                ? undefined
                : rows.find(
                      (row) =>
                          row.id === all[scenario.cursor === undefined ? -1 : scenario.cursor % all.length]
                  );
        const query: Query = {
            ...base,
            ...(scenario.limit === undefined ? {} : { limit: scenario.limit }),
            ...(at
                ? {
                      after: {
                          // A missing value is a cursor's too, as `cursorOf` reads it.
                          values: [at[scenario.sort as keyof Stored], at.id] as (string | number)[],
                          key: at.id,
                      },
                  }
                : scenario.limit === undefined
                  ? {}
                  : { offset: scenario.offset }),
        };
        const loaded = await f.load(query).then(
            (keys) => ({ keys }),
            (error: { kind: string }) => ({ error })
        );
        const asked = scenario.limit === undefined ? Infinity : scenario.limit + (query.offset ?? 0);
        const budget = scenario.limit === 0 ? 0 : readBudget(limits, asked);
        if (f.read() > budget + 1) return false;
        if ("keys" in loaded) {
            seen.served++;
            return JSON.stringify(loaded.keys) === JSON.stringify(f.expected(query));
        }
        seen.failed++;
        return loaded.error.kind === "NotImplemented";
    };
    const result = await Effect.runPromise(
        Arbitrary.checkEffect(
            Arbitrary.schema(Scenario),
            (scenario) => Effect.tryPromise(() => check(scenario)),
            { runs: 1500 }
        )
    );
    expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
    expect(seen.served).toBeGreaterThan(500);
    expect(seen.failed).toBeGreaterThan(100);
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
test("a missing hint only makes a read retryable when that hint could help it fit", async () => {
    const query = { where: eq(status, "Open"), orderBy: [by("title")], limit: 5 };
    const tight = foundry(staffed(), { limits: exact });
    mocks.type.mockRejectedValueOnce({ statusCode: 503 }).mockResolvedValue(hinted(true));
    await expect(tight.load(query)).rejects.toMatchObject({ kind: "Unavailable", retryable: true });
    expect(await tight.load(query)).toEqual(tight.expected(query));
    expect(mocks.type).toHaveBeenCalledTimes(2);

    // If the candidate rows fit, they can still be checked locally.
    const roomy = foundry(staffed());
    mocks.type.mockRejectedValueOnce({ statusCode: 503 });
    expect(await roomy.load(query)).toEqual(roomy.expected(query));

    // An unsupported comparison cannot benefit from retrieving the hint.
    const inexact = foundry(staffed(), { limits: exact });
    mocks.type.mockRejectedValueOnce({ statusCode: 503 });
    await expect(inexact.load({ ...query, where: ilike(status, "%op%") })).rejects.toMatchObject(refused);
});

test("a failed metadata lookup preserves an authentication error on a refused read", async () => {
    const tight = foundry(staffed(), { limits: exact });
    mocks.type.mockRejectedValueOnce({ statusCode: 401 });
    await expect(tight.load({ where: eq(status, "Open"), limit: 5 })).rejects.toMatchObject({
        kind: "Unauthenticated",
    });
});

test("a struct field Foundry cannot compare exactly is read as a superset within the budget", async () => {
    const query = { where: eq(status, "Open"), orderBy: [by("title")], limit: 5 };
    const f = foundry(staffed());
    mocks.type.mockResolvedValue(hinted(false));
    expect(await f.load(query)).toEqual(f.expected(query));
    const tight = foundry(staffed(), { limits: { maxOverfetchFactor: 2 } });
    mocks.type.mockResolvedValue(hinted(false));
    const error = await failure(tight.load(query));
    expect(error).toMatchObject(refused);
    expect(String(error)).toContain('eq on "details.status" in its filter exactly');
    expect(String(error)).toContain("Selectable render hint");
    expect(tight.read()).toBeLessThanOrEqual(11);
    // With the hint, the same read is exact.
    const hintedRead = foundry(staffed(), { limits: exact });
    mocks.type.mockResolvedValue(hinted(true));
    expect(await hintedRead.load(query)).toEqual(hintedRead.expected(query));
    expect(hintedRead.read()).toBe(5);
});

const users = () => createFoundryUsersIntegration({ objectType: "User", lens: { operations: [] } });
const directory = (count: number) =>
    Array.from({ length: count }, (_, index) => ({ id: `u${index}`, username: `u${index}` }));
test("users are listed, searched and looked up within the budget, and the read fails past it", async () => {
    mocks.getBatch.mockImplementation(async (_client: unknown, batch: { userId: string }[]) => ({
        data: Object.fromEntries(batch.map(({ userId }) => [userId, { id: userId, username: userId }])),
    }));
    const page = (data: unknown[]) => ({ data });
    mocks.list.mockImplementation(async () => page(directory(5)));
    mocks.search.mockImplementation(async () => page(directory(5)));
    const fits = foundry([], { users: users() });
    expect(await fits.load({}, "User")).toHaveLength(5);
    expect(await fits.load({ where: ilike(field("username"), "u%"), limit: 2 }, "User")).toHaveLength(2);
    // Sorted here, since every row it could return is read.
    const named = { where: inArray(field("id"), ["u1", "u3", "u2", "u1"]), limit: 3 };
    expect(await fits.load({ ...named, orderBy: [by("username", { direction: "desc" })] }, "User")).toEqual([
        "u3",
        "u2",
        "u1",
    ]);
    // A list without limits asks for no page size, as before.
    expect(mocks.list.mock.calls[0]![1]).toEqual({ pageToken: undefined, pageSize: 500 });

    const tight = foundry([], { users: users(), limits: { maxUnboundedRows: 3 } });
    mocks.list.mockClear();
    const error = await failure(tight.load({}, "User"));
    expect(error).toMatchObject(refused);
    expect(String(error)).toContain("This read of User would fetch more than 3 rows");
    // It asks for one user more than may be read.
    expect(mocks.list.mock.calls.map((call) => call[1])).toEqual([{ pageToken: undefined, pageSize: 4 }]);
    await expect(tight.load({ where: ilike(field("username"), "u%") }, "User")).rejects.toMatchObject(
        refused
    );
    // Three IDs ask for three users themselves; a limit of 2 does not.
    expect(await tight.load({ where: named.where }, "User")).toHaveLength(3);
    const exactUsers = foundry([], { users: users(), limits: exact });
    await expect(exactUsers.load({ ...named, limit: 2 }, "User")).rejects.toMatchObject(refused);
    expect(await exactUsers.load(named, "User")).toHaveLength(3);
});

test("user ID batches request only the remaining budget, including after missing IDs", async () => {
    const f = foundry([], { users: users(), limits: exact });
    mocks.getBatch.mockImplementation(async (_client: unknown, batch: { userId: string }[]) => ({
        data: Object.fromEntries(
            batch.filter(({ userId }) => userId !== "missing").map(({ userId }) => [userId, { id: userId }])
        ),
    }));
    const ids = inArray(field("id"), ["missing", "a", "b", "c", "d", "e"]);
    await expect(f.load({ where: ids, limit: 2 }, "User")).rejects.toMatchObject(refused);
    // Two returned rows, then a single additional ID to distinguish overflow.
    expect(mocks.getBatch.mock.calls.map((call) => call[1])).toEqual([
        [{ userId: "missing" }, { userId: "a" }, { userId: "b" }],
        [{ userId: "c" }],
    ]);
    mocks.getBatch.mockClear();
    // The smallest term of an AND is the one the budget counted.
    expect(await f.load({ where: and(ids, eq(field("id"), "e")) }, "User")).toEqual(["e"]);
    expect(mocks.getBatch.mock.calls.map((call) => call[1])).toEqual([[{ userId: "e" }]]);
});

test.each([undefined, 0])(
    "a users integration cannot bypass maxRows with fetchedRows %s",
    async (fetchedRows) => {
        const loadSubset = vi.fn(
            (
                _client: unknown,
                _query: Query,
                _signal: AbortSignal,
                _options?: { readonly maxRows?: number }
            ) =>
                Promise.resolve({
                    rows: directory(5).map((user) => ({ key: user.id, value: user })),
                    complete: true,
                    fetchedRows,
                })
        );
        const f = foundry([], { users: { objectType: "User", loadSubset }, limits: { maxUnboundedRows: 3 } });
        await expect(f.load({}, "User")).rejects.toMatchObject(refused);
        expect(loadSubset.mock.calls[0]![3]).toEqual({ maxRows: 3 });
        const open = foundry([], {
            users: { objectType: "User", loadSubset },
            limits: { maxUnboundedRows: Infinity },
        });
        expect(await open.load({}, "User")).toHaveLength(5);
        expect(loadSubset.mock.calls[1]![3]).toBeUndefined();
    }
);

test("the public Foundry constructors pass their limits on to reads and to the users integration", async () => {
    const loadSubset = vi.fn(() => Promise.resolve({ rows: [], complete: true }));
    const read = (limits: { maxOverfetchFactor?: number; maxUnboundedRows?: number }) =>
        Effect.scoped(
            Effect.gen(function* () {
                const backend = yield* makeConnectedBackend({
                    baseUrl: "https://foundry.example/",
                    ontologyId: "ontology",
                    egress: { fetch: vi.fn(), createWebSocket: vi.fn() },
                    ir,
                    context: {},
                    watch: false,
                    ...limits,
                    users: { objectType: "User", loadSubset },
                });
                yield* backend.loadSubset(objectSubset("User", { limit: 5 }));
                return backend.readLimits;
            })
        );
    expect(await Effect.runPromise(read({ maxUnboundedRows: 7 }))).toEqual({
        maxOverfetchFactor: Infinity,
        maxUnboundedRows: 7,
    });
    expect(loadSubset.mock.calls.at(-1)).toContainEqual({ maxRows: 7 });
    for (const limits of [
        { maxOverfetchFactor: 0 },
        { maxOverfetchFactor: Number.NaN },
        { maxUnboundedRows: -1 },
        { maxUnboundedRows: 0.5 },
    ])
        await expect(Effect.runPromise(read(limits))).rejects.toMatchObject({
            kind: "InvalidConfiguration",
        });
});

const lexical = { direction: "asc", nulls: "last", stringSort: "lexical" } as const;
const locale = { ...lexical, stringSort: "locale" } as const;
const openLive = async (f: ReturnType<typeof foundry>) => {
    const live = await createLiveOntology({ ir, backend: f.backend });
    return { live, task: live.objects.Task! };
};
test("from a live query to Foundry: a limit that cannot be sent loads a bounded read", async () => {
    const f = foundry(tasks(500));
    const { live, task } = await openLive(f);
    try {
        expect(
            await queryOnce((q) =>
                q
                    .from({ task })
                    .orderBy(({ task }) => task.title, lexical)
                    .limit(5)
            )
        ).toHaveLength(5);
        // Five rows and the replica's four spare ones.
        expect(f.requests.map((request) => request.pageSize)).toEqual([9]);
        f.requests.length = 0;
        const shown = await queryOnce((q) =>
            q
                .from({ task })
                .orderBy(({ task }) => task.title, locale)
                .limit(5)
        );
        expect(shown).toHaveLength(5);
        // 10,001 rows and the replica's spare ones, by primary key: all 500 fit in one page.
        expect(f.requests.map((request) => [request.pageSize, request.returned])).toEqual([[10_000, 500]]);
    } finally {
        await live.cleanup();
    }
});
test("from a live query to Foundry: the view keeps the backend's limits and fails past them", async () => {
    const f = foundry(tasks(500), { limits: { maxUnboundedRows: 100 } });
    const { live, task } = await openLive(f);
    try {
        await expect(
            queryOnce((q) =>
                q
                    .from({ task })
                    .orderBy(({ task }) => task.title, locale)
                    .limit(5)
            )
        ).rejects.toThrow("Loading Task would fetch more than 100 rows");
        await expect(
            queryOnce((q) =>
                q
                    .from({ task })
                    .where(({ task }) => same(upper(task.title as string), "TITLE 00001"))
                    .orderBy(({ task }) => task.title, lexical)
                    .limit(5)
            )
        ).rejects.toThrow("computes a value with upper()");
        // 101 rows and 13 spare ones.
        expect(f.requests.every((request) => request.returned <= 114)).toBe(true);
    } finally {
        await live.cleanup();
    }
});
