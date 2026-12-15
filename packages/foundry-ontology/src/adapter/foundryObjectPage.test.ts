import { o, type OntologyIR } from "@party-stack/ontology";
import { Effect } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { createOntologyClient, makeFoundryObjectPageReader } from "../index.js";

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

function reader(serve: (request: Request) => Promise<Response>) {
    return makeFoundryObjectPageReader(
        createOntologyClient({
            baseUrl: "https://foundry.example/",
            ontologyRid: "ontology",
            fetch: (input, init) => serve(new Request(input, init)),
        }),
        ir
    );
}

test("reads a single projected page and resumes short pages in a new reader", async () => {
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
        pageSize: 3,
        nextPageToken: "part:two",
    });
    const resumed = await Effect.runPromise(reader(serve)({ ...request, pageToken: first.nextPageToken }));
    expect(requests).toEqual([expected, { ...expected, pageToken: "part:two" }]);
    expect(resumed.rows).toEqual([{ key: 1, value: { id: 1, label: "Review" } }]);
    expect(resumed.nextPageToken).toBeUndefined();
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
    const first = await Effect.runPromise(read({ ...query, select: [], fallbackPageSize: 2 }));
    expect(first).toEqual({ rows: [], pageSize: 2, nextPageToken: "more" });
    const last = await Effect.runPromise(
        read({ ...query, select: [], pageSize: first.pageSize, pageToken: first.nextPageToken })
    );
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
    { pageToken: "" },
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
        operation: "foundry.loadObjectPage",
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
        await expect(
            Effect.runPromise(reader(serve)({ ...query, pageToken, fallbackPageSize: 1 }))
        ).rejects.toMatchObject({ kind, retryable: false });
        expect(serve).toHaveBeenCalledOnce();
    }
);

test("rejects a non-advancing token", async () => {
    const read = reader(async () => Response.json({ data: [], nextPageToken: "same" }));
    await expect(Effect.runPromise(read({ ...query, pageToken: "same" }))).rejects.toMatchObject({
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
