import { o, type OntologyIR } from "@party-stack/ontology";
import { Effect } from "effect";
import { expect, test, vi } from "vite-plus/test";
import {
    createOntologyClient,
    makeFoundryBackend,
    makeFoundryOntologyBackend,
    type FoundrySnapshotPageRequest,
    type FoundryUsersIntegration,
} from "../index.js";

const ir: OntologyIR = {
    actionTypes: [],
    functions: [],
    linkTypes: [],
    types: [],
    objectTypes: [
        {
            name: "Task",
            displayName: "Task",
            pluralDisplayName: "Tasks",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: o.integer({}) },
                { name: "label", displayName: "Label", type: o.string({}) },
                { name: "done", displayName: "Done", type: o.optional({ type: o.boolean({}) }) },
                { name: "notes", displayName: "Notes", type: o.encrypted({ type: o.string({}) }) },
            ],
        },
    ],
};
const query = { objectType: "Task", select: ["label"], pageSize: 3 };

function reader(serve: (request: Request) => Promise<Response>, users?: FoundryUsersIntegration) {
    const open = makeFoundryOntologyBackend({
        client: createOntologyClient({
            baseUrl: "https://foundry.example/",
            ontologyRid: "ontology",
            fetch: (input, init) => serve(new Request(input, init)),
        }),
        ir,
        users,
        watch: false,
    });
    return (request: FoundrySnapshotPageRequest) =>
        Effect.scoped(open.pipe(Effect.flatMap((backend) => backend.readSnapshotPage(request))));
}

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
        objectType: "Task",
        loadSubset: async () => ({ rows: [], complete: true }),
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
        select: ["id", "label", "done"],
        selectV2: [],
        snapshot: true,
        excludeRid: true,
        pageSize: 3,
    };
    expect(requests).toEqual([expected]);
    expect(first).toEqual({
        rows: [{ key: 0, value: { id: 0, label: "Draft", done: false } }],
        nextCursor: { pageSize: 3, pageToken: "part:two" },
    });
    const resumed = await Effect.runPromise(
        reader(serve)({ ...request, cursor: structuredClone(first.nextCursor) })
    );
    expect(requests).toEqual([expected, { ...expected, pageToken: "part:two" }]);
    expect(resumed.rows).toEqual([{ key: 1, value: { id: 1, label: "Review" } }]);
    expect(resumed.nextCursor).toBeUndefined();
});

test("falls back once for a rejected initial size and preserves a continuation on an empty page", async () => {
    const requests: unknown[] = [];
    const read = reader(async (request) => {
        requests.push(await request.json());
        if (requests.length === 1)
            return Response.json(
                { errorCode: "INVALID_ARGUMENT", errorName: "InvalidPageSize" },
                { status: 400 }
            );
        return Response.json(
            requests.length === 2
                ? { data: [], nextPageToken: "more" }
                : { data: [{ id: "3", label: "Extra" }] }
        );
    });
    const request = { ...query, select: [], fallbackPageSize: 2 };
    const first = await Effect.runPromise(read(request));
    expect(first).toEqual({ rows: [], nextCursor: { pageSize: 2, pageToken: "more" } });
    const last = await Effect.runPromise(read({ ...request, cursor: first.nextCursor }));
    expect(requests).toMatchObject([
        { select: ["id"], pageSize: 3 },
        { select: ["id"], pageSize: 2 },
        { select: ["id"], pageSize: 2, pageToken: "more" },
    ]);
    expect(last.rows).toEqual([{ key: 3, value: { id: 3 } }]);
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
    { cursor: { pageToken: "", pageSize: 3 } },
    { cursor: { pageToken: "more", pageSize: 0 } },
    { cursor: { pageToken: "more", pageSize: 1.5 } },
    { fallbackPageSize: 4 },
])("rejects an invalid request before fetching ($#)", async (invalid) => {
    const serve = vi.fn(async () => Response.json({ data: [] }));
    await expect(Effect.runPromise(reader(serve)({ ...query, ...invalid }))).rejects.toMatchObject({
        kind: "InvalidRequest",
    });
    expect(serve).not.toHaveBeenCalled();
});

test.each([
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
    [400, "INVALID_ARGUMENT", "InvalidPageToken", "saved", "ResultExpired"],
    [409, "CONFLICT", "Ontology:ConsistentSnapshotError", "saved", "ResultExpired"],
    [400, "INVALID_ARGUMENT", "InvalidPageToken", undefined, "InvalidRequest"],
    [400, "INVALID_ARGUMENT", "InvalidPageSize", "saved", "InvalidRequest"],
    [403, "PERMISSION_DENIED", "Forbidden", "saved", "Forbidden"],
    [404, "NOT_FOUND", "PropertiesNotFound", "saved", "SchemaMismatch"],
] as const)(
    "classifies %s %s %s with token %s as %s",
    async (status, errorCode, errorName, pageToken, kind) => {
        const serve = vi.fn(async () => Response.json({ errorCode, errorName }, { status }));
        const cursor = pageToken && { pageToken, pageSize: 3 };
        await expect(
            Effect.runPromise(reader(serve)({ ...query, cursor, fallbackPageSize: 1 }))
        ).rejects.toMatchObject({ kind, retryable: false });
        expect(serve).toHaveBeenCalledOnce();
    }
);

test("rejects a non-advancing token", async () => {
    const read = reader(async () => Response.json({ data: [], nextPageToken: "same" }));
    await expect(
        Effect.runPromise(read({ ...query, cursor: { pageToken: "same", pageSize: 3 } }))
    ).rejects.toMatchObject({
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
