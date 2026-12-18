import { createOntologyClient } from "@party-stack/foundry-client";
import { expect, it, vi } from "vite-plus/test";
import { readFoundryActionTypePage } from "./index.js";
import type { ActionTypeV2 } from "@osdk/foundry.ontologies";

const task: ActionTypeV2 = {
    apiName: "create-task",
    displayName: "Create task",
    status: "ACTIVE",
    rid: "task-action",
    parameters: {},
    operations: [],
};

function setup() {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const client = createOntologyClient({
        baseUrl: "https://foundry.example",
        ontologyRid: "ontology",
        fetch,
    });
    const request = (index = 0) => new Request(...fetch.mock.calls[index]!);
    return { client, fetch, request };
}

it("reads one page through the SDK without loading full metadata or losing function-backed actions", async () => {
    const { client, fetch, request } = setup();
    fetch.mockResolvedValue(Response.json({ data: [task], nextPageToken: "more" }));
    const page = await readFoundryActionTypePage(client, {
        text: "createTask",
        pageSize: 12,
        pageToken: "start",
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(request().url).toBe(
        "https://foundry.example/api/v2/ontologies/ontology/actionTypes/search?preview=true"
    );
    expect(await request().json()).toEqual({
        pageSize: 12,
        pageToken: "start",
        orderBy: { field: "actionTypeDisplayName", direction: "asc" },
        fuzziness: { type: "off" },
        where: {
            type: "or",
            value: [
                { type: "actionTypeApiName", value: { type: "contains", value: "create-task" } },
                { type: "actionTypeDisplayName", value: { type: "contains", value: "createTask" } },
            ],
        },
    });
    expect(page.actions).toMatchObject([{ id: "task-action", name: "createTask", logic: [] }]);
    expect(page.nextPageToken).toBe("more");
});

it("checks stop-word substrings locally and retains the input filter", async () => {
    const { client, fetch, request } = setup();
    fetch.mockResolvedValue(
        Response.json({ data: [task, { ...task, apiName: "edit", displayName: "Edit" }] })
    );
    const object = { filter: "inputObjectTypeRid", rid: "task" } as const;
    const page = await readFoundryActionTypePage(client, { text: "at", object });
    expect(request().url).toContain("/actionTypes/search?");
    expect(await request().json()).toMatchObject({ where: { type: "inputObjectTypeRid", value: "task" } });
    expect(page.actions.map((action) => action.name)).toEqual(["createTask"]);
});

it("keeps the cursor after local filtering removes every candidate", async () => {
    const { client, fetch } = setup();
    fetch.mockResolvedValue(Response.json({ data: [task], nextPageToken: "next" }));
    const page = await readFoundryActionTypePage(client, { text: "edit task" });
    expect(page).toEqual({ actions: [], nextPageToken: "next" });
    expect(fetch).toHaveBeenCalledOnce();
});

it("reads rules only for affected objects and continues after an empty provider page", async () => {
    const { client, fetch, request } = setup();
    const rule = {
        type: "createObject",
        objectTypeApiName: "Task",
        propertyArguments: {},
        structPropertyArguments: {},
    };
    fetch
        .mockResolvedValueOnce(Response.json({ data: [], nextPageToken: "next" }))
        .mockResolvedValueOnce(Response.json({ data: [{ actionType: task, fullLogicRules: [rule] }] }));
    const options = { text: "task", object: { filter: "affectedObjectTypeRid", rid: "task" } } as const;
    const first = await readFoundryActionTypePage(client, options);
    expect(first).toEqual({ actions: [], nextPageToken: "next" });
    expect(fetch).toHaveBeenCalledOnce();
    const second = await readFoundryActionTypePage(client, { ...options, pageToken: first.nextPageToken });
    expect(request(1).url).toContain("/actionTypes/searchFullMetadata?");
    expect(await request(1).json()).toMatchObject({
        where: { type: "and", value: [{ type: "affectedObjectTypeRid", value: "task" }, { type: "or" }] },
        pageToken: "next",
    });
    expect(second.actions[0]?.logic).toMatchObject([{ kind: "createObject", value: { objectType: "Task" } }]);
    expect(fetch).toHaveBeenCalledTimes(2);
});

it("lets a new search finish while the first page is blocked and cancels only the old request", async () => {
    const { client, fetch } = setup();
    let started!: (signal: AbortSignal) => void;
    const requestStarted = new Promise<AbortSignal>((resolve) => {
        started = resolve;
    });
    fetch
        .mockImplementationOnce(async (input, init) => {
            const { signal } = new Request(input, init);
            started(signal);
            return new Promise<Response>((_, reject) => {
                signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
        })
        .mockResolvedValueOnce(Response.json({ data: [task] }));
    const controller = new AbortController();
    const slow = readFoundryActionTypePage(client, {}, controller.signal);
    const pending = await requestStarted;
    try {
        const fast = await readFoundryActionTypePage(client, { text: "task" });
        expect(fast.actions).toHaveLength(1);
        expect(pending.aborted).toBe(false);
    } finally {
        controller.abort();
    }
    expect(pending.aborted).toBe(true);
    await expect(slow).rejects.toMatchObject({ name: "AbortError" });
    await expect(readFoundryActionTypePage(client, {}, controller.signal)).rejects.toMatchObject({
        name: "AbortError",
    });
    expect(fetch).toHaveBeenCalledTimes(2);
});

it.each([0, 2.5, 101])("rejects an invalid page size of %s before fetching", async (pageSize) => {
    const { client, fetch } = setup();
    await expect(readFoundryActionTypePage(client, { pageSize })).rejects.toThrow(RangeError);
    expect(fetch).not.toHaveBeenCalled();
});

it.each([
    { data: null },
    { data: [{}] },
    { data: [], nextPageToken: 12 },
    { data: [], nextPageToken: "same" },
])("rejects a malformed page or repeated cursor %j", async (response) => {
    const { client, fetch } = setup();
    fetch.mockResolvedValue(Response.json(response));
    await expect(readFoundryActionTypePage(client, { pageToken: "same" })).rejects.toMatchObject({
        kind: "InvalidResponse",
        retryable: false,
    });
    expect(fetch).toHaveBeenCalledOnce();
});

it("propagates a failed search without retrying or starting a full catalog read", async () => {
    const { client, fetch } = setup();
    fetch.mockResolvedValue(Response.json({ errorCode: "PERMISSION_DENIED" }, { status: 403 }));
    await expect(readFoundryActionTypePage(client, {})).rejects.toMatchObject({ statusCode: 403 });
    expect(fetch).toHaveBeenCalledOnce();
});
