import { objectSubset, resolveSubsetSnapshot } from "@party-stack/ontology-backend/subset";
import { o } from "@party-stack/ontology-spec";
import { eq, evaluateQuery, field, gte, like } from "@party-stack/ontology-storage";
import { Arbitrary, Effect, Schema } from "effect";
import { Temporal } from "temporal-polyfill";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { foundryWindowRetryMs, makeFoundryBackend } from "./backend.js";
import type { SearchJsonQueryV2, SearchOrderByV2 } from "@osdk/foundry.ontologies";
import type { OntologyClient } from "@party-stack/foundry-client";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { Order, Query } from "@party-stack/ontology-storage";

// A stand-in for Foundry's object search. Its filters behave as `subsetFilter.ts` records
// that Foundry's do; its ordering is deliberately configurable, because Foundry's is not part
// of its contract: where it places a missing value, and how it collates strings. Every search
// request is recorded, so a test can state how many rows a load asked Foundry for.

const mocks = vi.hoisted(() => ({ search: vi.fn() }));
vi.mock("@osdk/foundry.ontologies", () => ({ OntologyObjectsV2: { search: mocks.search } }));

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    queryFunctionTypes: [],
    objectTypes: [
        {
            name: "Task",
            displayName: "Task",
            pluralDisplayName: "Tasks",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "Id", type: o.string({}) },
                { name: "title", displayName: "Title", type: o.optional({ type: o.string({}) }) },
                { name: "rank", displayName: "Rank", type: o.optional({ type: o.integer({}) }) },
                { name: "updatedAt", displayName: "Updated", type: o.optional({ type: o.timestamp({}) }) },
                { name: "done", displayName: "Done", type: o.optional({ type: o.boolean({}) }) },
                { name: "tags", displayName: "Tags", type: o.list({ elementType: o.string({}) }) },
            ],
        },
    ],
};
type Stored = Record<string, string | number | boolean | undefined>;
interface Request {
    readonly where: SearchJsonQueryV2 | undefined;
    readonly orderBy: SearchOrderByV2 | undefined;
    readonly pageSize: number;
    readonly select: readonly string[];
    readonly returned: number;
}
interface Ordering {
    /** Where Foundry's own ordering puts a missing value, whatever the direction. */
    readonly nulls: "first" | "last";
    readonly collation: "binary" | "case-insensitive";
    readonly unsortable?: readonly string[];
}
const plain = (a: unknown, b: unknown) => (a === b ? 0 : (a as number) < (b as number) ? -1 : 1);
const matches = (row: Stored, filter: SearchJsonQueryV2 | undefined): boolean => {
    if (!filter) return true;
    const node = filter as { type: string; field?: string; value?: unknown };
    const value = node.field === undefined ? undefined : row[node.field];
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
            return value !== undefined && value === node.value;
        case "in":
            return value !== undefined && (node.value as unknown[]).includes(value);
        // Ranges exclude a missing value and compare strings case-sensitively.
        case "lt":
            return value !== undefined && plain(value, node.value) < 0;
        case "lte":
            return value !== undefined && plain(value, node.value) <= 0;
        case "gt":
            return value !== undefined && plain(value, node.value) > 0;
        case "gte":
            return value !== undefined && plain(value, node.value) >= 0;
        // A prefix of any lowercased word: a superset of what a LIKE pattern selects.
        case "wildcard": {
            const text =
                row[
                    (node as unknown as { propertyIdentifier: { apiName: string } }).propertyIdentifier
                        .apiName
                ];
            const prefix = String(node.value).replace(/\*$/, "");
            return (
                typeof text === "string" &&
                text
                    .toLowerCase()
                    .split(/[^a-z0-9]+/)
                    .some((word) => word.startsWith(prefix))
            );
        }
        default:
            throw new Error(`The stand-in does not evaluate ${node.type}.`);
    }
};
function foundry(rows: readonly Stored[], ordering: Ordering = { nulls: "last", collation: "binary" }) {
    const requests: Request[] = [];
    let data = rows.map((row) => ({ ...row }));
    const compare = (a: unknown, b: unknown) => {
        if (a === undefined || b === undefined)
            return a === b ? 0 : (a === undefined ? -1 : 1) * (ordering.nulls === "first" ? 1 : -1);
        if (typeof a === "string" && typeof b === "string" && ordering.collation === "case-insensitive")
            return plain(a.toLowerCase(), b.toLowerCase()) || plain(a, b);
        return plain(a, b);
    };
    mocks.search.mockReset().mockImplementation(
        async (
            _client: unknown,
            _ontology: string,
            _type: string,
            body: {
                where?: SearchJsonQueryV2;
                orderBy?: SearchOrderByV2;
                pageSize: number;
                pageToken?: string;
                select: string[];
            }
        ) => {
            const unsortable = body.orderBy?.fields.find((term) => ordering.unsortable?.includes(term.field));
            if (unsortable)
                throw { errorName: "PropertiesNotSortable", parameters: { properties: [unsortable.field] } };
            const found = data.filter((row) => matches(row, body.where));
            // A missing value is placed by Foundry's rule alone, not reversed with the direction.
            if (body.orderBy)
                found.sort((a, b) => {
                    for (const term of body.orderBy!.fields) {
                        const [x, y] = [a[term.field], b[term.field]];
                        const result = compare(x, y);
                        if (!result) continue;
                        return x === undefined || y === undefined || term.direction !== "desc"
                            ? result
                            : -result;
                    }
                    return 0;
                });
            const start = Number(body.pageToken ?? 0);
            const page = found.slice(start, start + body.pageSize);
            requests.push({
                where: body.where,
                orderBy: body.orderBy,
                pageSize: body.pageSize,
                select: body.select,
                returned: page.length,
            });
            return {
                data: page.map((row) =>
                    Object.fromEntries(Object.entries(row).filter(([name]) => body.select.includes(name)))
                ),
                nextPageToken: start + page.length < found.length ? String(start + page.length) : undefined,
            };
        }
    );
    const backend = Effect.runSync(
        Effect.scoped(
            makeFoundryBackend({
                client: { baseUrl: "https://foundry.example/", ontologyRid: "ontology" } as OntologyClient,
                ir,
                context: {},
                watch: false,
                submitAction: () => {
                    throw new Error("Unexpected action");
                },
                // As the real codec does for a timestamp.
                decodeObject: (_type, value) =>
                    typeof value.updatedAt === "string"
                        ? { ...value, updatedAt: Temporal.Instant.from(value.updatedAt) }
                        : value,
            })
        )
    );
    const decoded = () =>
        data.map((row) => ({
            key: row.id as string,
            value:
                typeof row.updatedAt === "string"
                    ? { ...row, updatedAt: Temporal.Instant.from(row.updatedAt) }
                    : { ...row },
        }));
    return {
        requests,
        replace: (next: readonly Stored[]) => {
            data = next.map((row) => ({ ...row }));
        },
        /** Rows read in full, as opposed to the keys read to prove a window. */
        fullRows: () =>
            requests.filter((request) => request.select.length > 1).reduce((sum, r) => sum + r.returned, 0),
        expected: (query: Query) => evaluateQuery(decoded(), query).map((row) => row.key),
        load: async (query: Query) => {
            const request = objectSubset("Task", query);
            const raw = await Effect.runPromise(backend.loadSubset(request));
            const resolved = await Effect.runPromise(resolveSubsetSnapshot(ir, request, raw));
            return { raw, keys: resolved.snapshot.rows.map((row) => row.key) };
        },
    };
}
const tasks = (count: number, more?: (index: number) => Stored): Stored[] =>
    Array.from({ length: count }, (_, index) => ({
        id: `t${String(index).padStart(4, "0")}`,
        title: `Title ${String(count - index).padStart(4, "0")}`,
        rank: index % 7,
        // In the text form the codec's `Temporal.Instant` prints, as Foundry compares instants.
        updatedAt: Temporal.Instant.fromEpochMilliseconds(Date.UTC(2020, 0, 1) + index * 60_000).toString(),
        ...more?.(index),
    }));
const recent: Order[] = [
    { field: field("updatedAt"), direction: "desc", nulls: "last" },
    { field: field("id"), direction: "asc" },
];
afterEach(() => {
    vi.useRealTimers();
});

test("an ordered, limited subset over a large type asks Foundry for only its window", async () => {
    const f = foundry(tasks(3_000));
    const query = { orderBy: recent, limit: 100 };
    const loaded = await f.load(query);
    expect(loaded.keys).toEqual(f.expected(query));
    // One page of 100 rows, then the 100 keys that prove no other row belongs before the last.
    expect(
        f.requests.map((request) => [request.pageSize, request.select.length > 1, request.returned])
    ).toEqual([
        [100, true, 100],
        [101, false, 100],
    ]);
    expect(f.requests[0]!.orderBy).toEqual({
        fields: [
            { field: "updatedAt", direction: "desc" },
            { field: "id", direction: "asc" },
        ],
    });
    expect(loaded.raw.fetchedRows).toBe(100);
    expect(loaded.raw.fulfilledSubset).toEqual(objectSubset("Task", query));
    expect(loaded.raw.pushdown).toMatchObject({ sorting: "source", pagination: "source" });
});

test.each([
    ["the primary key", [{ field: field("id") }]],
    ["no order at all", undefined],
    ["a string, missing values first", [{ field: field("title"), nulls: "first" }, { field: field("id") }]],
    [
        "a string descending, missing values last",
        [{ field: field("title"), direction: "desc", nulls: "last" }],
    ],
    [
        "an integer with ties",
        [{ field: field("rank"), direction: "desc", nulls: "first" }, { field: field("id") }],
    ],
    ["a timestamp, then the key descending", [recent[0]!, { field: field("id"), direction: "desc" }]],
    [
        "two fields",
        [
            { field: field("rank"), nulls: "last" },
            { field: field("title"), nulls: "last" },
        ],
    ],
] as const)(
    "a window ordered by %s is bounded wherever Foundry puts missing values",
    async (_name, orderBy) => {
        for (const nulls of ["first", "last"] as const) {
            // Every twentieth row is missing its title, rank and timestamp.
            const rows = tasks(400, (index) =>
                index % 20 === 3 ? { title: undefined, rank: undefined, updatedAt: undefined } : {}
            );
            const f = foundry(rows, { nulls, collation: "binary" });
            const query: Query = { orderBy: orderBy as Order[] | undefined, limit: 30 };
            const loaded = await f.load(query);
            expect(loaded.keys).toEqual(f.expected(query));
            expect(loaded.raw.pushdown).toMatchObject({ pagination: "source" });
            expect(f.fullRows()).toBe(30);
        }
    }
);

test("a window made only of rows missing the leading field is still bounded", async () => {
    const f = foundry(
        tasks(300, (index) => (index < 120 ? { title: undefined } : {})),
        { nulls: "last", collation: "binary" }
    );
    const query: Query = {
        orderBy: [{ field: field("title"), nulls: "first" }, { field: field("id") }],
        limit: 50,
    };
    const loaded = await f.load(query);
    expect(loaded.keys).toEqual(f.expected(query));
    expect(loaded.raw.pushdown).toMatchObject({ pagination: "source" });
    // The missing segment filled the window: the rows that have a title are never asked for.
    expect(f.requests.filter((request) => request.select.length > 1)).toHaveLength(1);
    expect(f.fullRows()).toBe(50);
});

test("an exact filter is sent with the window, and an offset widens it", async () => {
    const f = foundry(tasks(500));
    const query: Query = { where: eq(field("rank"), 3), orderBy: recent, limit: 10, offset: 5 };
    const loaded = await f.load(query);
    expect(loaded.keys).toEqual(f.expected(query));
    expect(f.fullRows()).toBe(15);
    expect(loaded.raw.fulfilledSubset).toEqual(
        objectSubset("Task", { where: query.where, orderBy: recent, limit: 15 })
    );
});

test("a window with fewer rows than its limit is complete without a proof", async () => {
    const f = foundry(tasks(40));
    const query: Query = { where: gte(field("rank"), 5), orderBy: recent, limit: 100 };
    const loaded = await f.load(query);
    expect(loaded.keys).toEqual(f.expected(query));
    expect(loaded.keys.length).toBeLessThan(100);
    expect(f.requests.every((request) => request.select.length > 1)).toBe(true);
    expect(loaded.raw.fulfilledSubset).toEqual(objectSubset("Task", { ...query }));
    expect(loaded.raw.pushdown).toMatchObject({ pagination: "source" });
});

test("an order Foundry collates differently is loaded in full, and not asked for again for a while", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const rows = tasks(200, (index) => ({ title: `${index % 2 ? "a" : "B"}${index}` }));
    const f = foundry(rows, { nulls: "last", collation: "case-insensitive" });
    const query: Query = {
        orderBy: [{ field: field("title"), nulls: "last" }, { field: field("id") }],
        limit: 20,
    };
    const loaded = await f.load(query);
    // Foundry's first twenty mix both cases; storage's are all upper case. The proof fails
    // twice (a change between the two requests could explain one failure), then every row
    // is loaded and ordered locally.
    expect(loaded.keys).toEqual(f.expected(query));
    expect(loaded.raw.pushdown).toMatchObject({ sorting: "engine", pagination: "engine" });
    expect(loaded.raw.fulfilledSubset).toEqual(objectSubset("Task", {}));
    expect(f.requests.map((request) => request.orderBy !== undefined)).toEqual([
        true,
        false,
        true,
        false,
        false,
    ]);
    f.requests.length = 0;
    expect((await f.load(query)).keys).toEqual(f.expected(query));
    expect(f.requests).toHaveLength(1);
    // Another order of the same type is unaffected.
    f.requests.length = 0;
    expect((await f.load({ orderBy: recent, limit: 20 })).raw.pushdown).toMatchObject({
        pagination: "source",
    });
    vi.setSystemTime(Date.now() + foundryWindowRetryMs + 1);
    f.requests.length = 0;
    await f.load(query);
    expect(f.requests.some((request) => request.orderBy !== undefined)).toBe(true);
});

test("a property Foundry cannot sort is loaded in full, and never asked for in order again", async () => {
    const f = foundry(tasks(120), { nulls: "last", collation: "binary", unsortable: ["title"] });
    const query: Query = {
        orderBy: [{ field: field("title"), nulls: "last" }, { field: field("id") }],
        limit: 10,
    };
    const loaded = await f.load(query);
    expect(loaded.keys).toEqual(f.expected(query));
    expect(loaded.raw.pushdown).toMatchObject({ sorting: "engine", pagination: "engine" });
    f.requests.length = 0;
    expect((await f.load(query)).keys).toEqual(f.expected(query));
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]!.orderBy).toBeUndefined();
});

test.each([
    [
        "a filter Foundry answers with a superset",
        { where: like(field("title"), "Title 00%"), orderBy: recent, limit: 5 },
    ],
    ["an order by a boolean", { orderBy: [{ field: field("done") }, { field: field("id") }], limit: 5 }],
    ["a cursor", { orderBy: [{ field: field("id") }], limit: 5, after: { values: ["t0010"], key: "t0010" } }],
    ["no limit", { orderBy: recent }],
] as const)("%s keeps the full load", async (_name, query) => {
    const f = foundry(tasks(150));
    const loaded = await f.load(query as Query);
    expect(loaded.keys).toEqual(f.expected(query as Query));
    expect(f.requests.every((request) => request.orderBy === undefined)).toBe(true);
    expect(loaded.raw.pushdown?.pagination).not.toBe("source");
});

test("a row that changes between the window and its proof costs one more attempt, not a full load", async () => {
    const rows = tasks(300);
    const f = foundry(rows);
    const query: Query = {
        orderBy: [{ field: field("rank"), nulls: "last" }, { field: field("id") }],
        limit: 20,
    };
    // After the first ordered page, a row outside it moves to the front of the order.
    const search = mocks.search.getMockImplementation()!;
    let calls = 0;
    mocks.search.mockImplementation(async (...args: unknown[]) => {
        const result = await search(...args);
        if (++calls === 1) f.replace(rows.map((row) => (row.id === "t0299" ? { ...row, rank: -1 } : row)));
        return result;
    });
    const loaded = await f.load(query);
    expect(loaded.keys).toEqual(f.expected(query));
    expect(loaded.keys[0]).toBe("t0299");
    expect(loaded.raw.pushdown).toMatchObject({ pagination: "source" });
    expect(f.fullRows()).toBe(40);
});

// Whatever Foundry's ordering rules are, the rows a load returns are the rows the query
// selects from the whole source; and when its rules agree with storage's, the load is bounded.
const Id = Schema.Literals(["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"]);
const Scenario = Schema.Struct({
    rows: Schema.Array(
        Schema.Struct({
            id: Id,
            title: Schema.UndefinedOr(Schema.Literals(["", "A", "B", "a", "aa", "b"])),
            rank: Schema.UndefinedOr(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))),
        })
    ).check(Schema.isMaxLength(14)),
    terms: Schema.Array(
        Schema.Struct({
            name: Schema.Literals(["title", "rank", "id"]),
            direction: Schema.UndefinedOr(Schema.Literals(["asc", "desc"])),
            nulls: Schema.UndefinedOr(Schema.Literals(["first", "last"])),
        })
    ).check(Schema.isMaxLength(3)),
    limit: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 9 })),
    offset: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })),
    filtered: Schema.Boolean,
    nulls: Schema.Literals(["first", "last"]),
    collation: Schema.Literals(["binary", "case-insensitive"]),
});
const check = async (scenario: typeof Scenario.Type) => {
    const rows = [...new Map(scenario.rows.map((row) => [row.id, row])).values()];
    const f = foundry(rows, { nulls: scenario.nulls, collation: scenario.collation });
    const orderBy = scenario.terms.map((term): Order => ({
        field: field(term.name),
        ...(term.direction ? { direction: term.direction } : {}),
        ...(term.nulls ? { nulls: term.nulls } : {}),
    }));
    const query: Query = {
        ...(scenario.filtered ? { where: gte(field("rank"), 1) } : {}),
        orderBy,
        limit: scenario.limit,
        ...(scenario.offset ? { offset: scenario.offset } : {}),
    };
    const loaded = await f.load(query);
    if (JSON.stringify(loaded.keys) !== JSON.stringify(f.expected(query))) return false;
    const bounded = loaded.raw.pushdown?.pagination === "source";
    if (bounded && f.fullRows() > scenario.limit + scenario.offset) return false;
    // Foundry orders as storage does when it collates the same way and is never left to place
    // a missing value: the leading field's are read apart, so only later fields matter.
    const keyAt = scenario.terms.findIndex((term) => term.name === "id");
    const later = scenario.terms.slice(1, keyAt < 0 ? undefined : keyAt);
    const agrees =
        scenario.collation === "binary" &&
        later.every(
            (term) =>
                rows.every((row) => row[term.name] !== undefined) ||
                (term.nulls ?? (term.direction === "desc" ? "last" : "first")) === scenario.nulls
        );
    return bounded || !agrees;
};
test("a load returns the query's rows under any Foundry ordering, and is bounded when the orderings agree", async () => {
    const result = await Effect.runPromise(
        Arbitrary.checkEffect(
            Arbitrary.schema(Scenario),
            (scenario) => Effect.tryPromise(() => check(scenario)),
            { runs: 1500 }
        )
    );
    expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
});
