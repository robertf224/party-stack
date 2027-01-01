import { readObjects, queryData } from "@party-stack/ontology-backend";
import { objectSubset, resolveSubsetSnapshot } from "@party-stack/ontology-backend/subset";
import { Type } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import {
    and,
    eq,
    evaluateQuery,
    field,
    gte,
    ilike,
    inArray,
    isNull,
    isUndefined,
    like,
    lt,
    not,
    or,
} from "@party-stack/ontology-storage";
import { Arbitrary, Effect, Schema } from "effect";
import { Temporal } from "temporal-polyfill";
import { expect, test, vi } from "vite-plus/test";
import { makeFoundryBackend } from "./backend.js";
import { requiresPresent } from "./orderedWindow.js";
import type { SearchJsonQueryV2, SearchOrderByV2 } from "@osdk/foundry.ontologies";
import type { OntologyClient } from "@party-stack/foundry-client";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { Order, Query } from "@party-stack/ontology-storage";

// A stand-in for Foundry's object search. Its filters behave as `subsetFilter.ts` records
// that Foundry's do, and it orders as `orderedWindow.ts` records Foundry does: strings by
// character code, a missing value lowest, and rows that tie on every requested field in no
// particular order (scrambled here, so nothing may depend on it). Every search request is
// recorded, so a test can state how many rows a load asked Foundry for.

const mocks = vi.hoisted(() => ({ search: vi.fn(), aggregate: vi.fn() }));
vi.mock("@osdk/foundry.ontologies", () => ({
    OntologyObjectSets: { load: mocks.search, aggregate: mocks.aggregate },
}));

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
                { name: "id", displayName: "Id", type: Type.string({}) },
                { name: "title", displayName: "Title", type: Type.optional({ type: Type.string({}) }) },
                { name: "rank", displayName: "Rank", type: Type.optional({ type: Type.integer({}) }) },
                {
                    name: "updatedAt",
                    displayName: "Updated",
                    type: Type.optional({ type: Type.timestamp({}) }),
                },
                { name: "done", displayName: "Done", type: Type.optional({ type: Type.boolean({}) }) },
                { name: "tags", displayName: "Tags", type: Type.list({ elementType: Type.string({}) }) },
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
/** Foundry's order for rows that tie on every requested field: none in particular. */
const scramble = (id: unknown) =>
    [...String(id)].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) % 9973, 7);
function foundry(rows: readonly Stored[], ordering: Ordering = {}, definition = ir) {
    const requests: Request[] = [];
    let data = rows.map((row) => ({ ...row }));
    // A missing value is the lowest value.
    const compare = (a: unknown, b: unknown) =>
        a === undefined || b === undefined ? (a === b ? 0 : a === undefined ? -1 : 1) : plain(a, b);
    mocks.search.mockReset().mockImplementation(
        async (
            _client: unknown,
            _ontology: string,
            body: {
                objectSet: { type: string; where?: SearchJsonQueryV2 };
                orderBy?: SearchOrderByV2;
                pageSize: number;
                pageToken?: string;
                select: string[];
            }
        ) => {
            const unsortable = body.orderBy?.fields.find((term) => ordering.unsortable?.includes(term.field));
            if (unsortable)
                throw { errorName: "PropertiesNotSortable", parameters: { properties: [unsortable.field] } };
            const where = body.objectSet.type === "filter" ? body.objectSet.where : undefined;
            const found = data.filter((row) => matches(row, where));
            if (body.orderBy)
                found.sort((a, b) => {
                    for (const term of body.orderBy!.fields) {
                        const result = compare(a[term.field], b[term.field]);
                        if (result) return term.direction === "desc" ? -result : result;
                    }
                    return scramble(a.id) - scramble(b.id);
                });
            const start = Number(body.pageToken ?? 0);
            const page = found.slice(start, start + body.pageSize);
            requests.push({
                where,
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
                ir: definition,
                context: {},
                watch: false,
                // Reads with no row budget; `boundedWindow.test.ts` covers the default one.
                maxOverfetchFactor: Infinity,
                maxUnboundedRows: Infinity,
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
        backend,
        requests,
        replace: (next: readonly Stored[]) => {
            data = next.map((row) => ({ ...row }));
        },
        /** Rows read from Foundry. */
        fullRows: () => requests.reduce((sum, r) => sum + r.returned, 0),
        expected: (query: Query) => evaluateQuery(decoded(), query).map((row) => row.key),
        load: async (query: Query) => {
            const request = objectSubset("Task", query);
            const raw = await Effect.runPromise(readObjects(backend, request));
            const resolved = await Effect.runPromise(resolveSubsetSnapshot(definition, request, raw));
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

test("an ordered, limited subset over a large type asks Foundry for only its window, in one request", async () => {
    const f = foundry(tasks(3_000));
    const query = { orderBy: recent, limit: 100 };
    const loaded = await f.load(query);
    expect(loaded.keys).toEqual(f.expected(query));
    expect(f.requests.map((request) => [request.pageSize, request.returned])).toEqual([[100, 100]]);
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
    ["the primary key", [{ field: field("id") }], 1],
    ["no order at all", undefined, 1],
    ["a string, missing values first as Foundry places them", [{ field: field("title"), nulls: "first" }], 1],
    ["a string, missing values last", [{ field: field("title"), nulls: "last" }], 2],
    ["a string descending, missing values last", [{ field: field("title"), direction: "desc" }], 1],
    [
        "an integer with ties, missing values first",
        [{ field: field("rank"), direction: "desc", nulls: "first" }],
        2,
    ],
    ["a timestamp, then the key descending", [recent[0]!, { field: field("id"), direction: "desc" }], 1],
    ["two fields placed as Foundry places them", [{ field: field("rank") }, { field: field("title") }], 1],
] as const)("a window ordered by %s is bounded", async (_name, orderBy, most) => {
    // Every twentieth row is missing its title, rank and timestamp.
    const rows = tasks(400, (index) =>
        index % 20 === 3 ? { title: undefined, rank: undefined, updatedAt: undefined } : {}
    );
    const f = foundry(rows);
    const query: Query = { orderBy: orderBy as Order[] | undefined, limit: 30 };
    const loaded = await f.load(query);
    expect(loaded.keys).toEqual(f.expected(query));
    expect(loaded.raw.pushdown).toMatchObject({ pagination: "source" });
    expect(f.fullRows()).toBe(30);
    // A leading field the query places missing values for where Foundry does not is read as
    // two segments, the second only when the first does not fill the window.
    expect(f.requests.length).toBeLessThanOrEqual(most);
});

test("a broad parent filter on a sparse link only transfers the probes, the referenced parents and the result window", async () => {
    const task = ir.objectTypes[0]!;
    const definition: OntologyIR = {
        ...ir,
        objectTypes: [
            {
                ...task,
                properties: [
                    ...task.properties,
                    {
                        name: "parentId",
                        displayName: "Parent",
                        type: Type.optional({ type: Type.string({}) }),
                    },
                ],
            },
        ],
        linkTypes: [
            {
                id: "subtasks",
                source: { objectType: "Task", name: "children", displayName: "Children" },
                target: { objectType: "Task", name: "parent", displayName: "Parent" },
                foreignKey: "parentId",
                cardinality: "many",
            },
        ],
    };
    const f = foundry(
        tasks(2048, (n) => ({ parentId: n === 5 || n === 10 ? "t1001" : n === 15 ? "t1002" : undefined })),
        {},
        definition
    );
    mocks.aggregate.mockResolvedValueOnce({
        data: ["t1001", "t1002"].map((parentId) => ({ group: { parentId }, metrics: [] })),
        accuracy: "ACCURATE",
    });
    const result = await Effect.runPromise(
        queryData(f.backend, {
            select: [
                q.sub("tasks", {
                    from: { source: { objectType: "Task" }, binding: "task" },
                    where: q.exists({
                        from: { source: q.related(q.local("task"), "parent"), binding: "parent" },
                        where: q.eq(q.field("parent", "rank"), q.literal(0)),
                        select: [],
                    }),
                    orderBy: [{ expression: q.field("task", "id"), direction: "desc" }],
                    page: { limit: 1 },
                    select: [q.selectField("id", q.field("task", "id"))],
                }),
            ],
        })
    );
    expect(result).toEqual({ tasks: [{ id: "t0010" }] });
    expect(mocks.aggregate).toHaveBeenCalledOnce();
    // A probe of each side, a check for references outside the grouped keys, the referenced
    // parents, then the window. The first page of tasks references no parent.
    expect(f.requests.map((request) => [request.pageSize, request.returned])).toEqual([
        [17, 17],
        [17, 17],
        [1, 0],
        [2, 1],
        [1, 1],
    ]);
});

test("a window made only of rows missing the leading field asks for those rows alone", async () => {
    const f = foundry(tasks(300, (index) => (index < 120 ? { title: undefined } : {})));
    const query: Query = { orderBy: [{ field: field("title"), nulls: "last" }], limit: 50 };
    // Foundry would put the 120 rows missing a title first; the query puts them last.
    const descending: Query = {
        orderBy: [{ field: field("title"), direction: "desc", nulls: "first" }],
        limit: 50,
    };
    for (const q of [query, descending]) {
        f.requests.length = 0;
        const loaded = await f.load(q);
        expect(loaded.keys).toEqual(f.expected(q));
        expect(loaded.raw.pushdown).toMatchObject({ pagination: "source" });
    }
    // Descending with missing values first: the missing segment fills the window.
    expect(f.requests).toHaveLength(1);
    expect(f.fullRows()).toBe(50);
});

test("a short window whose filter needs the leading field skips the missing-values request", async () => {
    // A title search that matches a few rows, ordered by title with missing titles last: no row
    // missing a title can match a LIKE on it, so one request answers the window.
    const f = foundry(
        tasks(300, (index) => (index % 3 === 0 ? { title: undefined } : { title: `t${index}` }))
    );
    const query: Query = {
        where: or(like(field("title"), "t1%"), like(field("title"), "T1%")),
        orderBy: [{ field: field("title"), nulls: "last" }],
        limit: 200,
    };
    const loaded = await f.load(query);
    expect(loaded.keys).toEqual(f.expected(query));
    expect(loaded.keys.length).toBeLessThan(200);
    expect(f.requests).toHaveLength(1);
});

test("requiresPresent: only filters no missing value can satisfy", () => {
    const title = field("title");
    for (const filter of [
        like(title, "a%"),
        ilike(title, "%a"),
        eq(title, "a"),
        gte(title, "a"),
        or(like(title, "a%"), like(title, "A%")),
        and(eq(field("rank"), 1), like(title, "a%")),
        not(isUndefined(title)),
        not(isNull(title)),
    ])
        expect(requiresPresent(filter, "title"), JSON.stringify(filter)).toBe(true);
    for (const filter of [
        undefined,
        eq(title, undefined),
        isNull(title),
        lt(title, "m"),
        inArray(title, ["a"]),
        or(like(title, "a%"), eq(field("rank"), 1)),
        like(field("other"), "a%"),
        not(like(title, "a%")),
    ])
        expect(requiresPresent(filter, "title"), JSON.stringify(filter)).toBe(false);
});

test("strings order by character code, capitals first, as storage's lexical order does", async () => {
    const f = foundry(tasks(200, (index) => ({ title: `${index % 2 ? "a" : "B"}${index}` })));
    const query: Query = { orderBy: [{ field: field("title") }], limit: 20 };
    const loaded = await f.load(query);
    expect(loaded.keys).toEqual(f.expected(query));
    expect(f.requests).toHaveLength(1);
    expect(loaded.raw.pushdown).toMatchObject({ pagination: "source" });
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

test("a window with fewer rows than its limit is the whole filtered result", async () => {
    const f = foundry(tasks(40));
    const query: Query = { where: gte(field("rank"), 5), orderBy: recent, limit: 100 };
    const loaded = await f.load(query);
    expect(loaded.keys).toEqual(f.expected(query));
    expect(loaded.keys.length).toBeLessThan(100);
    expect(f.requests).toHaveLength(1);
    expect(loaded.raw.fulfilledSubset).toEqual(objectSubset("Task", { ...query }));
});

test("a window after a cursor is one request, from the row after it", async () => {
    const f = foundry(tasks(300, (index) => (index % 9 === 0 ? { title: undefined } : {})));
    for (const orderBy of [
        [{ field: field("title") }, { field: field("id") }],
        [{ field: field("rank"), direction: "desc" }, { field: field("id") }],
        recent,
    ] as Order[][]) {
        const first = f.expected({ orderBy, limit: 40 });
        const last = f.expected({ orderBy }).indexOf(first.at(-1)!);
        const row = tasks(300, (index) => (index % 9 === 0 ? { title: undefined } : {})).find(
            (candidate) => candidate.id === first.at(-1)
        )!;
        const decodedValue = (name: string) =>
            name === "updatedAt" && typeof row.updatedAt === "string"
                ? Temporal.Instant.from(row.updatedAt)
                : row[name];
        const query: Query = {
            orderBy,
            limit: 25,
            after: {
                values: orderBy.map((term) => decodedValue(term.field.path[0]!)),
                key: row.id as string,
            },
        };
        f.requests.length = 0;
        const loaded = await f.load(query);
        expect(loaded.keys).toEqual(f.expected({ orderBy }).slice(last + 1, last + 26));
        expect(f.requests).toHaveLength(1);
        expect(loaded.raw.pushdown).toMatchObject({ pagination: "source" });
    }
});

test("a property Foundry cannot sort is loaded in full each time, with nothing remembered", async () => {
    const f = foundry(tasks(120), { unsortable: ["title"] });
    const query: Query = { orderBy: [{ field: field("title") }], limit: 10 };
    for (let attempt = 0; attempt < 2; attempt++) {
        f.requests.length = 0;
        const loaded = await f.load(query);
        expect(loaded.keys).toEqual(f.expected(query));
        expect(loaded.raw.pushdown).toMatchObject({ sorting: "engine", pagination: "engine" });
        // The ordered request fails, then every row is read.
        expect(f.requests.map((request) => request.orderBy !== undefined)).toEqual([false]);
    }
});

test.each([
    ["an order by a boolean", { orderBy: [{ field: field("done") }, { field: field("id") }], limit: 5 }],
    [
        "a later field placed where Foundry does not place missing values",
        { orderBy: [{ field: field("rank") }, { field: field("title"), nulls: "last" }], limit: 5 },
    ],
    ["no limit", { orderBy: recent }],
] as const)("%s keeps the full load", async (_name, query) => {
    const f = foundry(tasks(150, (index) => (index % 4 ? {} : { title: undefined })));
    const loaded = await f.load(query as Query);
    expect(loaded.keys).toEqual(f.expected(query as Query));
    expect(f.requests.every((request) => request.orderBy === undefined)).toBe(true);
    expect(loaded.raw.pushdown?.pagination).not.toBe("source");
});

test("a filter Foundry answers with a superset reads pages, checked here, until the window is full", async () => {
    // `like "Title 00%done"` is sent as the range of titles starting with "Title 00" (one in
    // ten), and only one in ten of those ends with "done".
    const f = foundry(
        tasks(3_000, (index) => ({
            title: `${index % 10 ? "Title 9" : "Title 00"} ${index} ${Math.floor(index / 10) % 10 ? "open" : "done"}`,
        }))
    );
    const query: Query = { where: like(field("title"), "Title 00%done"), orderBy: recent, limit: 20 };
    const loaded = await f.load(query);
    expect(loaded.keys).toEqual(f.expected(query));
    expect(loaded.raw.pushdown).toMatchObject({ pagination: "source" });
    // Pages of 20, 40, 80 and 160 rows: four requests and 300 rows, not 3,000.
    expect(f.requests.map((request) => request.pageSize)).toEqual([20, 40, 80, 160]);
    expect(f.fullRows()).toBe(300);
});

test("a LIKE prefix window is read in one page; an ILIKE prefix is read as a word-prefix superset", async () => {
    const f = foundry(
        tasks(3_000, (index) => ({ title: `${index % 10 ? "Title 9" : "Title 00"} ${index}` }))
    );
    const exact: Query = { where: like(field("title"), "Title 00%"), orderBy: recent, limit: 20 };
    expect((await f.load(exact)).keys).toEqual(f.expected(exact));
    expect(f.requests).toHaveLength(1);
    f.requests.length = 0;
    const narrowed: Query = { where: ilike(field("title"), "title 00%"), orderBy: recent, limit: 20 };
    expect((await f.load(narrowed)).keys).toEqual(f.expected(narrowed));
});

// Under Foundry's rules, the rows a load returns are the rows the query selects from the
// whole source, and every order the adapter accepts is bounded.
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
    /** Start after the row at this position of the full order, instead of an offset. */
    cursor: Schema.UndefinedOr(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 13 }))),
    filtered: Schema.Literals(["none", "exact", "superset"]),
});
const check = async (scenario: typeof Scenario.Type) => {
    const rows = [...new Map(scenario.rows.map((row) => [row.id, row])).values()];
    const f = foundry(rows);
    const orderBy = scenario.terms.map((term): Order => ({
        field: field(term.name),
        ...(term.direction ? { direction: term.direction } : {}),
        ...(term.nulls ? { nulls: term.nulls } : {}),
    }));
    // Storage's order, made total by the key, as the cursor's position is defined.
    const total: Order[] = [...orderBy, { field: field("id") }];
    const where =
        scenario.filtered === "exact"
            ? gte(field("rank"), 1)
            : scenario.filtered === "superset"
              ? like(field("title"), "a%")
              : undefined;
    const base: Query = { ...(where ? { where } : {}), orderBy: total };
    const all = f.expected(base);
    const at = scenario.cursor !== undefined && scenario.cursor < all.length ? scenario.cursor : undefined;
    const row = at === undefined ? undefined : rows.find((candidate) => candidate.id === all[at]);
    const query: Query = {
        ...base,
        limit: scenario.limit,
        ...(row
            ? {
                  after: {
                      values: total.map((term) => row[term.field.path[0] as keyof typeof row]),
                      key: row.id,
                  },
              }
            : scenario.offset
              ? { offset: scenario.offset }
              : {}),
    };
    const loaded = await f.load(query);
    if (JSON.stringify(loaded.keys) !== JSON.stringify(f.expected(query))) return false;
    if (scenario.limit === 0) return f.fullRows() === 0;
    const bounded = loaded.raw.pushdown?.pagination === "source";
    if (
        bounded &&
        scenario.filtered !== "superset" &&
        f.fullRows() > scenario.limit + (row ? 0 : scenario.offset)
    )
        return false;
    // Unbounded only for a later field placed where Foundry would not put missing values.
    const keyAt = total.findIndex((term) => term.field.path[0] === "id");
    const placedOtherwise = total
        .slice(1, keyAt)
        .some(
            (term) =>
                (term.nulls ?? (term.direction === "desc" ? "last" : "first")) !==
                (term.direction === "desc" ? "last" : "first")
        );
    return bounded || placedOtherwise;
};
test("a load returns the query's rows under Foundry's ordering, and is bounded", async () => {
    const result = await Effect.runPromise(
        Arbitrary.checkEffect(
            Arbitrary.schema(Scenario),
            (scenario) => Effect.tryPromise(() => check(scenario)),
            { runs: 1500 }
        )
    );
    expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
    // 1,500 generated windows take about 300 ms alone, and far longer on a CI runner busy with
    // the rest of the workspace: Vitest's 5 second default made the release flaky.
}, 60_000);
