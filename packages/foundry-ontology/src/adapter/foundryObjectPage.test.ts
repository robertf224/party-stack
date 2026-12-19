import { inspect } from "node:util";
import { o, type OntologyIR, type TypeDef } from "@party-stack/ontology";
import { Effect } from "effect";
import { expect, test, vi } from "vite-plus/test";
import {
    createOntologyClient,
    makeFoundryBackend,
    makeFoundryOntologyBackend,
    type FoundrySnapshotPageRequest,
    type FoundrySnapshotReader,
    type FoundryUsersIntegration,
} from "../index.js";

const objectType = (name: string, id: TypeDef) => ({
    name,
    displayName: name,
    pluralDisplayName: `${name}s`,
    primaryKey: "id",
    properties: [
        { name: "id", displayName: "ID", type: id },
        { name: "label", displayName: "Label", type: o.string({}) },
        { name: "done", displayName: "Done", type: o.optional({ type: o.boolean({}) }) },
        { name: "notes", displayName: "Notes", type: o.encrypted({ type: o.string({}) }) },
    ],
});
const ir: OntologyIR = {
    actionTypes: [],
    functions: [],
    linkTypes: [],
    types: [{ name: "TaskId", type: o.integer({}) }],
    objectTypes: [
        objectType("Task", o.integer({})),
        objectType("NamedKeyTask", o.ref({ name: "TaskId" })),
        objectType("Measurement", o.double({})),
        objectType("Facility", o.string({})),
    ],
};
const query = { objectType: "Task", select: ["label"], pageSize: 3 };
const source = { baseUrl: "https://foundry.example/", ontologyRid: "ontology" };

function reader(
    serve: (request: Request) => Promise<Response>,
    options: { readonly users?: FoundryUsersIntegration; readonly source?: typeof source } = {}
) {
    const open = makeFoundryOntologyBackend({
        client: createOntologyClient({
            ...(options.source ?? source),
            fetch: (input, init) => serve(new Request(input, init)),
        }),
        ir,
        users: options.users,
        watch: false,
    });
    return (request: FoundrySnapshotPageRequest) =>
        Effect.scoped(
            open.pipe(
                Effect.flatMap((backend) => {
                    const snapshots: FoundrySnapshotReader = backend;
                    return snapshots.readSnapshotPage(request);
                })
            )
        );
}

/** The cursor a first page returns for this request. */
async function startSnapshot(request: FoundrySnapshotPageRequest, pageToken = "saved-token") {
    const read = reader(async () => Response.json({ data: [], nextPageToken: pageToken }));
    const { nextCursor } = await Effect.runPromise(read(request));
    return nextCursor!;
}
const cursorText = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const cursorFields = (cursor: string) =>
    JSON.parse(Buffer.from(cursor, "base64url").toString()) as Record<string, unknown>;

test("a connected backend reads snapshots through its selected egress", async () => {
    const fetch = vi.fn(() => Effect.succeed(Response.json({ data: [{ id: 42, label: "Review" }] })));
    const page = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const backend = yield* makeFoundryBackend({
                    baseUrl: "https://foundry.example/",
                    ontologyId: "ontology",
                    ir,
                    context: {},
                    watch: false,
                    egress: { fetch, createWebSocket: () => Effect.die("unexpected watch") },
                });
                return yield* backend.readSnapshotPage(query);
            })
        )
    );
    expect(fetch).toHaveBeenCalledOnce();
    expect(page.rows).toEqual([{ key: 42, value: { id: 42, label: "Review" } }]);
    expect(page.nextCursor).toBeUndefined();
});

test("does not treat the integrated user directory as a Foundry object set", async () => {
    const serve = vi.fn(async () => Response.json({ data: [] }));
    const read = reader(serve, {
        users: { objectType: "Task", loadSubset: async () => ({ rows: [], complete: true }) },
    });
    await expect(Effect.runPromise(read(query))).rejects.toMatchObject({ kind: "NotImplemented" });
    expect(serve).not.toHaveBeenCalled();
});

test("reads a single projected page and resumes short pages on a new backend", async () => {
    const requests: unknown[] = [];
    const serve = async (request: Request) => {
        expect(request.url).toBe("https://foundry.example/api/v2/ontologies/ontology/objectSets/loadObjects");
        requests.push(await request.json());
        return Response.json(
            requests.length === 1
                ? {
                      data: [{ id: "0", done: "false", label: "Draft", notes: "unused", __apiName: "Task" }],
                      nextPageToken: "part:two",
                  }
                : { data: [{ id: "1", label: "Review" }] }
        );
    };
    const where = { type: "eq", field: "done", value: false } as const;
    const orderBy = { fields: [{ field: "id" }] };
    const request = { ...query, select: ["label", "id", "done", "label"], where, orderBy };
    const first = await Effect.runPromise(reader(serve)(request));
    const expected = {
        objectSet: { type: "filter", objectSet: { type: "base", objectType: "Task" }, where },
        orderBy,
        select: ["done", "id", "label"],
        selectV2: [],
        snapshot: true,
        excludeRid: true,
        pageSize: 3,
    };
    expect(requests).toEqual([expected]);
    expect(first).toEqual({
        rows: [{ key: 0, value: { id: 0, label: "Draft", done: false } }],
        nextCursor: expect.any(String),
    });
    const resumed = await Effect.runPromise(reader(serve)({ ...request, cursor: first.nextCursor }));
    expect(requests).toEqual([expected, { ...expected, pageToken: "part:two" }]);
    expect(resumed.rows).toEqual([{ key: 1, value: { id: 1, label: "Review" } }]);
    expect(resumed.nextCursor).toBeUndefined();
});

test("continues after an empty page, with the size the snapshot started with", async () => {
    const requests: unknown[] = [];
    const read = reader(async (request) => {
        requests.push(await request.json());
        return Response.json(
            requests.length === 1
                ? { data: [], nextPageToken: "more" }
                : { data: [{ id: "3", label: "Extra" }] }
        );
    });
    const request = { ...query, select: [] };
    const first = await Effect.runPromise(read(request));
    expect(first).toEqual({ rows: [], nextCursor: expect.any(String) });
    const last = await Effect.runPromise(read({ ...request, pageSize: 1, cursor: first.nextCursor }));
    expect(requests).toMatchObject([
        { select: ["id"], pageSize: 3 },
        { select: ["id"], pageSize: 3, pageToken: "more" },
    ]);
    expect(last).toEqual({ rows: [{ key: 3, value: { id: 3 } }], nextCursor: undefined });
});

test("retains the property source of an encrypted value", async () => {
    const ciphertext = "CIPHER::sample::example::CIPHER";
    const read = reader(async () =>
        Response.json({ data: [{ id: "9", notes: ciphertext, label: "unused" }] })
    );
    const { rows } = await Effect.runPromise(read({ ...query, select: ["notes"] }));
    expect(rows).toEqual([
        {
            key: 9,
            value: {
                id: 9,
                notes: { ciphertext, source: { objectType: "Task", primaryKey: 9, property: "notes" } },
            },
        },
    ]);
});

test.each([
    { objectType: "Other" },
    { select: ["unknown"] },
    { pageSize: 0 },
    { pageSize: 1.5 },
    { where: { type: "eq", field: "id", value: 1n } as const },
])("rejects an invalid request before fetching ($#)", async (invalid) => {
    const serve = vi.fn(async () => Response.json({ data: [] }));
    await expect(Effect.runPromise(reader(serve)({ ...query, ...invalid }))).rejects.toMatchObject({
        kind: "InvalidRequest",
        retryable: false,
    });
    expect(serve).not.toHaveBeenCalled();
});

const filtered: FoundrySnapshotPageRequest = {
    ...query,
    select: ["label", "done"],
    where: {
        type: "and",
        value: [
            { type: "eq", field: "label", value: "private-filter-value" },
            { type: "gte", field: "id", value: 1 },
        ],
    },
    orderBy: { fields: [{ field: "label", direction: "asc" }, { field: "id" }] },
};

test.each<[string, Partial<FoundrySnapshotPageRequest>, typeof source?]>([
    ["object type", { objectType: "Facility" }],
    ["added property", { select: ["label", "done", "notes"] }],
    ["removed property", { select: ["label"] }],
    ["filter value", { where: { type: "eq", field: "label", value: "Other" } }],
    ["removed filter", { where: undefined }],
    ["order direction", { orderBy: { fields: [{ field: "label", direction: "desc" }, { field: "id" }] } }],
    ["order priority", { orderBy: { fields: [{ field: "id" }, { field: "label", direction: "asc" }] } }],
    ["removed order", { orderBy: undefined }],
    ["server", {}, { ...source, baseUrl: "https://other.example/" }],
    ["ontology", {}, { ...source, ontologyRid: "other-ontology" }],
] satisfies [string, Partial<FoundrySnapshotPageRequest>, typeof source?][])(
    "rejects a cursor from a different query before fetching: %s",
    async (_, change, otherSource) => {
        const cursor = await startSnapshot(filtered);
        const serve = vi.fn(async () => Response.json({ data: [] }));
        const read = reader(serve, { source: otherSource });
        await expect(Effect.runPromise(read({ ...filtered, ...change, cursor }))).rejects.toMatchObject({
            kind: "InvalidRequest",
            retryable: false,
            message: "This snapshot cursor belongs to a different query or source.",
        });
        expect(serve).not.toHaveBeenCalled();
    }
);

test("resumes a query that is written differently but sends the same request", async () => {
    const cursor = await startSnapshot(filtered);
    const requests: unknown[] = [];
    const read = reader(
        async (request) => {
            requests.push(await request.json());
            return Response.json({ data: [] });
        },
        { source: { ...source, baseUrl: "https://foundry.example" } }
    );
    await Effect.runPromise(read({ ...filtered, cursor }));
    await Effect.runPromise(
        read({
            ...filtered,
            select: ["done", "label", "id", "done"],
            where: {
                value: [
                    { value: "private-filter-value", field: "label", type: "eq" },
                    { value: 1, field: "id", type: "gte" },
                ],
                type: "and",
            },
            orderBy: {
                fields: [
                    { direction: "asc", field: "label" },
                    { field: "id", direction: undefined },
                ],
            },
            cursor,
        })
    );
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
});

test("a cursor holds the page token and size, without the source or filter", async () => {
    const cursor = await startSnapshot(filtered);
    expect(cursorFields(cursor)).toEqual({
        version: 1,
        query: expect.stringMatching(/^[0-9a-f]{64}$/),
        pageSize: 3,
        pageToken: "saved-token",
    });
});

// Apps keep cursors across releases. If this fails, the ones they saved no longer resume: restore
// the format, or raise the cursor version so they fail as expired.
test("resumes a saved version 1 cursor", async () => {
    const saved =
        "eyJ2ZXJzaW9uIjoxLCJxdWVyeSI6ImQxYzg4ZmVlNjI3Y2FkZGRiYjU4ZmJlYWFmYWY1OTI1NjZlZDdkZGU1YjE3ZTNhMDk0YjgxMTFhYmU2YmE0YjciLCJwYWdlU2l6ZSI6MywicGFnZVRva2VuIjoic2F2ZWQtdG9rZW4ifQ";
    const requests: unknown[] = [];
    const read = reader(async (request) => {
        requests.push(await request.json());
        return Response.json({ data: [{ id: "7", label: "Saved" }] });
    });
    const page = await Effect.runPromise(read({ ...filtered, cursor: saved }));
    expect(requests).toMatchObject([{ pageToken: "saved-token", pageSize: 3 }]);
    expect(page.rows).toEqual([{ key: 7, value: { id: 7, label: "Saved" } }]);
});

test("rejects malformed cursors before fetching, without repeating them in the error", async () => {
    const saved = await startSnapshot(query);
    const fields = cursorFields(saved);
    const malformed: unknown[] = [
        "",
        null,
        "saved-token",
        saved.slice(0, -8),
        { pageToken: "saved-token", pageSize: 3 },
        cursorText("saved-token"),
        cursorText({ pageToken: "saved-token", pageSize: 3 }),
        cursorText({ ...fields, version: "1" }),
        cursorText({ ...fields, query: undefined }),
        cursorText({ ...fields, pageToken: "" }),
        cursorText({ ...fields, pageSize: 0 }),
        cursorText({ ...fields, pageSize: 1.5 }),
    ];
    const serve = vi.fn(async () => Response.json({ data: [] }));
    for (const cursor of malformed) {
        const error = await Effect.runPromise(
            Effect.flip(reader(serve)({ ...query, cursor: cursor as string }))
        );
        expect(error).toMatchObject({
            kind: "InvalidRequest",
            retryable: false,
            message: "Invalid snapshot cursor.",
        });
        expect(inspect(error, { depth: null })).not.toContain("saved-token");
    }
    expect(serve).not.toHaveBeenCalled();
});

test("expires a cursor from an unsupported version before fetching", async () => {
    const serve = vi.fn(async () => Response.json({ data: [] }));
    const cursor = cursorText({ version: 2, position: "saved-token" });
    await expect(Effect.runPromise(reader(serve)({ ...query, cursor }))).rejects.toMatchObject({
        kind: "ResultExpired",
        retryable: false,
    });
    expect(serve).not.toHaveBeenCalled();
});

test.each([
    ["Task", ""],
    ["Task", " "],
    ["Task", "1.5"],
    ["Task", 1.5],
    ["Task", "007"],
    ["Task", "1e3"],
    ["Task", "9007199254740993"],
    ["Task", 2 ** 53],
    ["Task", true],
    ["NamedKeyTask", ""],
    ["NamedKeyTask", "9007199254740993"],
    ["Measurement", ""],
    ["Measurement", " "],
])("fails a page with a %s key that isn't an exact number: %j", async (type, id) => {
    const read = reader(async () => Response.json({ data: [{ id: "1" }, { id }], nextPageToken: "more" }));
    await expect(Effect.runPromise(read({ ...query, objectType: type }))).rejects.toMatchObject({
        kind: "InvalidResponse",
        retryable: false,
        message: "Foundry returned an object key that isn't an exact number.",
    });
});

test.each([
    ["Task", "0", 0],
    ["Task", "-12", -12],
    ["Task", 12, 12],
    ["Task", "9007199254740991", Number.MAX_SAFE_INTEGER],
    ["NamedKeyTask", "12", 12],
    ["Measurement", "1.50", 1.5],
    ["Measurement", 0.1, 0.1],
    ["Facility", "", ""],
    ["Facility", " ", " "],
    ["Facility", "007", "007"],
    ["Facility", "1.5", "1.5"],
    ["Facility", "9007199254740993", "9007199254740993"],
])("keeps a valid %s key: %j", async (type, id, key) => {
    const read = reader(async () => Response.json({ data: [{ id }] }));
    const { rows } = await Effect.runPromise(read({ ...query, objectType: type }));
    expect(rows).toEqual([{ key, value: { id: key } }]);
});

test("rejects a numeric value for a string key without changing its identity", async () => {
    const read = reader(async () => Response.json({ data: [{ id: 1 }] }));
    await expect(Effect.runPromise(read({ ...query, objectType: "Facility" }))).rejects.toMatchObject({
        kind: "InvalidResponse",
        retryable: false,
    });
});

test.each([
    { data: [{ id: 1 }, { id: "1" }] },
    { data: [{ id: 1 }, { label: "Missing key" }] },
    { data: [{ id: "bad" }] },
    { data: [{}], nextPageToken: 123 },
    { data: [], nextPageToken: "" },
    { data: null },
    { data: [null] },
    { data: [1, 2, 3, 4].map((id) => ({ id })) },
])("fails malformed or oversized pages without returning partial rows ($#)", async (data) => {
    const read = reader(async () => Response.json(data));
    await expect(Effect.runPromise(read(query))).rejects.toMatchObject({
        operation: "foundry.readSnapshotPage",
        kind: "InvalidResponse",
        retryable: false,
    });
});

test.each([
    // Start over: the saved snapshot is gone.
    [400, "INVALID_ARGUMENT", "InvalidPageToken", "resumed", "ResultExpired", false],
    [409, "CONFLICT", "Ontology:ConsistentSnapshotError", "resumed", "ResultExpired", false],
    // Try the same request again: no snapshot was started.
    [409, "CONFLICT", "ConsistentSnapshotError", "first", "Unavailable", true],
    [409, "CONFLICT", "Ontology:ConsistentSnapshotError", "first", "Unavailable", true],
    [400, "INVALID_ARGUMENT", "InvalidPageToken", "first", "InvalidRequest", false],
    [400, "INVALID_ARGUMENT", "InvalidPageSize", "first", "InvalidRequest", false],
    [409, "CONFLICT", "OtherConflict", "first", "Conflict", false],
    [403, "PERMISSION_DENIED", "Forbidden", "resumed", "Forbidden", false],
    [404, "NOT_FOUND", "PropertiesNotFound", "resumed", "SchemaMismatch", false],
    [503, "UNAVAILABLE", "Unavailable", "resumed", "Unavailable", true],
] as const)(
    "classifies %s %s %s on a %s page as %s",
    async (status, errorCode, errorName, page, kind, retryable) => {
        const cursor = page === "resumed" ? await startSnapshot(query) : undefined;
        const serve = vi.fn(async () => Response.json({ errorCode, errorName }, { status }));
        await expect(Effect.runPromise(reader(serve)({ ...query, cursor }))).rejects.toMatchObject({
            operation: "foundry.readSnapshotPage",
            kind,
            retryable,
        });
        expect(serve).toHaveBeenCalledOnce();
    }
);

test("says how to read past Object Storage V1's limit instead of asking for a new snapshot", async () => {
    const cursor = await startSnapshot(query);
    const read = reader(async () =>
        Response.json({ errorCode: "INVALID_ARGUMENT", errorName: "ObjectsExceededLimit" }, { status: 400 })
    );
    for (const request of [query, { ...query, cursor }])
        await expect(Effect.runPromise(read(request))).rejects.toMatchObject({
            kind: "InvalidRequest",
            retryable: false,
            message: expect.stringMatching(/10,000 objects.*Narrow the filter/),
        });
});

test("rejects a non-advancing token", async () => {
    const cursor = await startSnapshot(query, "same");
    const read = reader(async () => Response.json({ data: [], nextPageToken: "same" }));
    await expect(Effect.runPromise(read({ ...query, cursor }))).rejects.toMatchObject({
        kind: "ResultExpired",
    });
});

test("interrupting the page read aborts the underlying request", async () => {
    let onStart!: (signal: AbortSignal) => void;
    const started = new Promise<AbortSignal>((resolve) => {
        onStart = resolve;
    });
    const read = reader(async ({ signal }) => {
        onStart(signal);
        return new Promise<Response>((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason))
        );
    });
    const controller = new AbortController();
    const request = Effect.runPromiseExit(read(query), { signal: controller.signal });
    const signal = await started;
    controller.abort();
    expect((await request)._tag).toBe("Failure");
    expect(signal.aborted).toBe(true);
});
