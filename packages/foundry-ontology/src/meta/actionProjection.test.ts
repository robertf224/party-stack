import { createOntologyClient } from "@party-stack/foundry-client";
import { createMetaLiveOntology, definePin, type MetaOntology } from "@party-stack/ontology";
import {
    and,
    contains,
    eq,
    escapeLike,
    ilike,
    length,
    like,
    or,
    queryBuilder,
} from "@party-stack/ontology/query";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { makeFoundryMetadataBackend } from "./backend.js";
import type { ActionTypeV2 } from "@osdk/foundry.ontologies";

const query = queryBuilder<MetaOntology>();
const actions = query.from({ action: "ActionType" });
const ordered = actions.orderBy(({ action }) => action.displayName).orderBy(({ action }) => action.name);
function search(text: string) {
    const pattern = `%${escapeLike(text)}%`;
    return ordered
        .where(({ action }) => or(like(action.name, pattern), ilike(action.displayName, pattern)))
        .limit(10)
        .select(({ action }) => ({ id: action.id, name: action.name, displayName: action.displayName }));
}

const task: ActionTypeV2 = {
    apiName: "create-task",
    displayName: "Create task",
    status: "ACTIVE",
    rid: "task-action",
    parameters: {},
    operations: [{ type: "createObject", objectTypeApiName: "Task" }],
};
const input: ActionTypeV2 = {
    ...task,
    apiName: "run-task",
    displayName: "Run task",
    rid: "function-action",
    parameters: {
        target: {
            displayName: "Target",
            dataType: { type: "object", objectApiName: "Task", objectTypeApiName: "Task" },
            required: false,
            typeClasses: [],
        },
    },
    operations: [],
};
const create = {
    type: "createObject",
    objectTypeApiName: "Task",
    propertyArguments: {},
    structPropertyArguments: {},
};
const full = { actionType: task, fullLogicRules: [create] };
const object = { apiName: "Task", rid: "task-rid" };

async function setup() {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const client = createOntologyClient({
        baseUrl: "https://foundry.example",
        ontologyRid: "ontology",
        fetch,
    });
    const meta = await createMetaLiveOntology({ backend: makeFoundryMetadataBackend({ client }) });
    onTestFinished(() => meta.cleanup());
    const request = (index = 0) => new Request(...fetch.mock.calls[index]!);
    return { meta, fetch, request };
}

it("reads a typed picker projection in one search and hydrates a selected RID independently", async () => {
    const { meta, fetch, request } = await setup();
    fetch.mockResolvedValueOnce(Response.json({ data: [task, input] }));
    expect(await meta.query(search("createTask"))).toEqual([
        { id: task.rid, name: "createTask", displayName: task.displayName },
    ]);
    expect(fetch).toHaveBeenCalledOnce();
    expect(request().url).toContain("/actionTypes/search?");
    expect(await request().json()).toEqual({
        pageSize: 11,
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
    fetch
        .mockResolvedValueOnce(Response.json({ data: [task] }))
        .mockResolvedValueOnce(Response.json({ data: [full] }))
        .mockResolvedValueOnce(Response.json({ actionTypes: [] }));
    expect(await meta.query(actions.where(({ action }) => eq(action.id, task.rid)))).toMatchObject([
        { id: task.rid, createdObjectTypes: ["Task"], logic: [{ kind: "createObject" }] },
    ]);
    expect(request(1).url).toContain("/getByRidBatch");
    expect(request(2).url).toContain("/getFullMetadataBatch");
    expect(request(3).url).toContain("/bulkLoadEntities");
});

it("keeps function-backed inputs and checks escaped text before taking the window", async () => {
    const { meta, fetch, request } = await setup();
    fetch.mockResolvedValueOnce(Response.json(object)).mockResolvedValueOnce(
        Response.json({
            data: [
                task,
                input,
                { ...input, displayName: "Run_task", apiName: "run-special", rid: "special" },
            ],
        })
    );
    const rows = await meta.query(
        ordered
            .where(({ action }) =>
                and(
                    contains(action.inputObjectTypes, "Task"),
                    ilike(action.displayName, `%${escapeLike("run_")}%`)
                )
            )
            .limit(1)
            .select(({ action }) => ({ label: action.displayName, inputs: action.inputObjectTypes }))
    );
    expect(rows).toEqual([{ label: "Run_task", inputs: ["Task"] }]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(request(1).url).toContain("/actionTypes/search?");
    expect(await request(1).json()).toMatchObject({
        where: {
            type: "and",
            value: [{ type: "inputObjectTypeRid", value: object.rid }, { type: "actionTypeDisplayName" }],
        },
    });
});

it("checks the exact create count, crosses empty pages and breaks a boundary tie before offset", async () => {
    const { meta, fetch, request } = await setup();
    const named = (apiName: string) => ({ ...full, actionType: { ...task, apiName, rid: apiName } });
    fetch
        .mockResolvedValueOnce(Response.json(object))
        .mockResolvedValueOnce(Response.json({ data: [], nextPageToken: "a" }))
        .mockResolvedValueOnce(
            Response.json({
                data: [
                    { ...named("double"), fullLogicRules: [create, create] },
                    { ...named("wrong"), fullLogicRules: [{ ...create, objectTypeApiName: "Project" }] },
                    named("third"),
                    named("second"),
                ],
                nextPageToken: "b",
            })
        )
        .mockResolvedValueOnce(
            Response.json({ data: [named("first"), { ...full, actionType: input }], nextPageToken: "unused" })
        );
    expect(
        await meta.query(
            ordered
                .where(({ action }) =>
                    and(contains(action.createdObjectTypes, "Task"), eq(length(action.createdObjectTypes), 1))
                )
                .offset(1)
                .limit(1)
                .select(({ action }) => ({ id: action.id }))
        )
    ).toEqual([{ id: "second" }]);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(request(1).url).toContain("/actionTypes/searchFullMetadata?");
    expect(await request(1).json()).toMatchObject({
        where: { type: "affectedObjectTypeRid", value: object.rid },
    });
    expect(await request(3).json()).toMatchObject({ pageToken: "b" });
});

it.each(["updatedObjectTypes", "deletedObjectTypes"] as const)(
    "distinguishes %s using target parameters",
    async (field) => {
        const { meta, fetch } = await setup();
        const modify = {
            type: "modifyObject",
            objectToModify: "target",
            propertyArguments: {},
            structPropertyArguments: {},
        };
        const remove = { type: "deleteObject", objectToDelete: "target" };
        fetch.mockResolvedValueOnce(Response.json(object)).mockResolvedValueOnce(
            Response.json({
                data: [
                    full,
                    {
                        actionType: { ...input, apiName: "delete-task", displayName: "Delete task" },
                        fullLogicRules: [remove],
                    },
                    {
                        actionType: { ...input, apiName: "edit-task", displayName: "Edit task" },
                        fullLogicRules: [modify],
                    },
                ],
            })
        );
        expect(
            await meta.query(
                ordered
                    .where(({ action }) => contains(action[field], "Task"))
                    .limit(1)
                    .select(({ action }) => ({ name: action.name }))
            )
        ).toEqual([{ name: field === "updatedObjectTypes" ? "editTask" : "deleteTask" }]);
        expect(fetch).toHaveBeenCalledTimes(2);
    }
);

it("preserves function-backed matches when a disjunction also reads mutation rules", async () => {
    const { meta, fetch, request } = await setup();
    fetch
        .mockResolvedValueOnce(Response.json({ data: [task, input] }))
        .mockResolvedValueOnce(Response.json({ data: [full] }));
    expect(
        await meta.query(
            ordered
                .where(({ action }) =>
                    or(contains(action.createdObjectTypes, "Task"), eq(action.id, input.rid))
                )
                .limit(2)
                .select(({ action }) => ({ name: action.name }))
        )
    ).toEqual([{ name: "createTask" }, { name: "runTask" }]);
    expect(request().url).toContain("/actionTypes/search?");
    expect(fetch).toHaveBeenCalledTimes(2);
});

it("does a complete read when a filter or selection requires more than search fields", async () => {
    const { meta, fetch } = await setup();
    for (const read of [
        ordered.limit(1).select(({ action }) => ({ logic: action.logic })),
        ordered
            .where(({ action }) => eq(action.description, "Match"))
            .limit(1)
            .select(({ action }) => ({ name: action.name })),
    ]) {
        fetch
            .mockResolvedValueOnce(Response.json({ data: [task] }))
            .mockResolvedValueOnce(
                Response.json({ data: [{ ...full, actionType: { ...task, description: "Match" } }] })
            )
            .mockResolvedValueOnce(Response.json({ actionTypes: [] }));
        expect(await meta.query(read)).toHaveLength(1);
    }
    expect(fetch).toHaveBeenCalledTimes(6);
});

it("can type and cancel an obsolete search while the catalog pin is still waiting", async () => {
    const { meta, fetch, request } = await setup();
    let finish!: (response: Response) => void;
    const blocked = new Promise<Response>((resolve) => {
        finish = resolve;
    });
    fetch
        .mockReturnValueOnce(blocked)
        .mockImplementationOnce(async (input, init) => {
            const { signal } = new Request(input, init);
            return new Promise<Response>((_, reject) =>
                signal.addEventListener("abort", () => reject(signal.reason))
            );
        })
        .mockResolvedValueOnce(Response.json({ data: [input] }));
    const pin = meta.pins(definePin("actions", { query: actions }));
    const controller = new AbortController();
    try {
        await pin.set();
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
        const pending = meta.query(search(""), { signal: controller.signal });
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
        expect(await meta.query(search("run"))).toEqual([
            { id: input.rid, name: "runTask", displayName: "Run task" },
        ]);
        controller.abort();
        await expect(pending).rejects.toBeDefined();
        expect(request(1).signal.aborted).toBe(true);
        expect(request(0).signal.aborted).toBe(false);
    } finally {
        controller.abort();
        finish(Response.json({ data: [] }));
    }
});

it.each([[{ data: [{ apiName: "bad" }] }], [{ data: [], nextPageToken: "same" }]])(
    "rejects malformed pages or repeated cursors",
    async (page) => {
        const { meta, fetch } = await setup();
        fetch.mockImplementation(async () => Response.json(page));
        await expect(meta.query(search("task"))).rejects.toMatchObject({ kind: "InvalidResponse" });
    }
);
