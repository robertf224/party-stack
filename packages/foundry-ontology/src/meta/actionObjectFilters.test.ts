import { createOntologyClient } from "@party-stack/foundry-client";
import { and, contains, eq, field, not, or } from "@party-stack/ontology-storage";
import { expect, it, vi } from "vite-plus/test";
import { actionObjectFilter } from "./actionObjectFilters.js";
import { requestClient } from "./requestClient.js";

function setup() {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const client = createOntologyClient({
        baseUrl: "https://foundry.example",
        ontologyRid: "ontology",
        fetch,
    });
    return { client, fetch };
}

const input = contains(field("inputObjectTypes"), "Task");
const edit = contains(field("updatedObjectTypes"), "Task");
const create = contains(field("createdObjectTypes"), "Project");
const name = eq(field("name"), "editTask");
const task = { apiName: "Task", rid: "task-rid" };
const inputFilter = { type: "inputObjectTypeRid", value: task.rid };
const affectedFilter = { type: "affectedObjectTypeRid", value: task.rid };

it("resolves the same API name once for inputs and effects, leaving residuals local", async () => {
    const { client, fetch } = setup();
    fetch.mockResolvedValue(Response.json(task));
    expect(await actionObjectFilter(client, and(name, input, edit, not(create)))).toEqual({
        type: "and",
        value: [inputFilter, affectedFilter],
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(new Request(...fetch.mock.calls[0]!).url).toBe(
        "https://foundry.example/api/v2/ontologies/ontology/objectTypes/Task"
    );
});

it("covers every branch of a disjunction, including branches with residuals", async () => {
    const { client, fetch } = setup();
    fetch
        .mockResolvedValueOnce(Response.json(task))
        .mockResolvedValueOnce(Response.json({ apiName: "Project", rid: "project-rid" }));
    const remove = contains(field("deletedObjectTypes"), "Task");
    expect(await actionObjectFilter(client, or(and(name, remove), create))).toEqual({
        type: "or",
        value: [affectedFilter, { type: "affectedObjectTypeRid", value: "project-rid" }],
    });
});

it("skips lookups for negation, partial disjunctions, nonliteral operands and unrelated fields", async () => {
    const { client, fetch } = setup();
    for (const where of [
        undefined,
        not(input),
        or(input, name),
        or(edit, not(create)),
        contains(field("inputObjectTypes"), field("name")),
        contains(field("inputObjectTypes"), 42),
        contains(field("inputObjectTypes", "name"), "Task"),
        contains(field("parameters"), "Task"),
        contains(field("inputObjectTypes"), ""),
        contains(field("inputObjectTypes"), ".."),
    ]) {
        expect(await actionObjectFilter(client, where)).toBeUndefined();
    }
    expect(fetch).not.toHaveBeenCalled();
});

it.each([404, 405, 501])("drops an unresolved OR on HTTP %i but keeps sibling conjuncts", async (status) => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(Response.json(task)).mockResolvedValueOnce(Response.json({}, { status }));
    expect(await actionObjectFilter(client, and(input, or(edit, create)))).toEqual(inputFilter);
    expect(fetch).toHaveBeenCalledTimes(2);
});

it("leaves an object reference local when the resolved API name differs", async () => {
    const { client, fetch } = setup();
    fetch.mockResolvedValue(Response.json({ apiName: "OtherTask", rid: "other-task-rid" }));
    expect(await actionObjectFilter(client, input)).toBeUndefined();
});

it.each([403, 500])("propagates HTTP %i instead of broadening a failed lookup", async (status) => {
    const { client, fetch } = setup();
    fetch.mockResolvedValue(Response.json({}, { status }));
    await expect(actionObjectFilter(client, input)).rejects.toMatchObject({ statusCode: status });
});

it("keeps lookups scoped to the request, including cancellation", async () => {
    const { client, fetch } = setup();
    const controller = new AbortController();
    fetch
        .mockImplementationOnce(async (input, init) => {
            const { signal } = new Request(input, init);
            controller.abort(new Error("Cancelled lookup"));
            signal.throwIfAborted();
            return Response.json(task);
        })
        .mockResolvedValueOnce(Response.json(task));
    await expect(actionObjectFilter(requestClient(client, controller.signal), input)).rejects.toThrow(
        "Cancelled lookup"
    );
    expect(await actionObjectFilter(client, input)).toEqual(inputFilter);
    expect(fetch).toHaveBeenCalledTimes(2);
});
