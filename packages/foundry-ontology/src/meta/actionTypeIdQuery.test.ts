import { createMetaOntologyReplica, metaQuery } from "@party-stack/ontology";
import { readObjects } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { eq, field, inArray, or } from "@party-stack/ontology-storage";
import { eq as dbEq } from "@party-stack/ontology/query";
import { Effect } from "effect";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { makeFoundryMetadataBackend } from "./backend.js";
import type { ActionTypeLevelValidation } from "@osdk/client.unstable";
import type { OntologyClient } from "@party-stack/foundry-client";

const mocks = vi.hoisted(() => ({
    bulkLoadOntologyEntities: vi.fn(),
    getByRidBatch: vi.fn(),
    getFullMetadataBatch: vi.fn(),
    searchActionTypes: vi.fn(),
}));

vi.mock("@osdk/client.unstable", () => ({
    bulkLoadOntologyEntities: mocks.bulkLoadOntologyEntities,
}));

vi.mock("@osdk/foundry.ontologies", async (importOriginal) => {
    const original = await importOriginal<typeof import("@osdk/foundry.ontologies")>();
    return {
        ...original,
        ActionTypesV2: {
            ...original.ActionTypesV2,
            getByRidBatch: mocks.getByRidBatch,
            search: mocks.searchActionTypes,
        },
        ActionTypesFullMetadata: {
            ...original.ActionTypesFullMetadata,
            getFullMetadataBatch: mocks.getFullMetadataBatch,
        },
    };
});

const client: OntologyClient = {
    baseUrl: "https://foundry.example.com",
    ontologyRid: "ri.ontology.main.ontology.example",
    tokenProvider: () => Promise.resolve("token"),
    fetch: globalThis.fetch,
};

beforeEach(() => {
    mocks.bulkLoadOntologyEntities.mockReset();
    mocks.getByRidBatch.mockReset();
    mocks.getFullMetadataBatch.mockReset();
    mocks.searchActionTypes.mockReset();
    mocks.bulkLoadOntologyEntities.mockResolvedValue({
        actionTypes: [],
    });
});

describe("Foundry ActionType metadata ID queries", () => {
    it("loads a function-backed action by RID from a live query", async () => {
        mocks.getByRidBatch.mockResolvedValue({
            data: [
                {
                    apiName: "create-task",
                    displayName: "Create task",
                    status: "ACTIVE",
                    parameters: {},
                    rid: "ri.actions.main.action-type.create-task",
                    operations: [],
                },
            ],
            nextPageToken: undefined,
        });
        const meta = await createMetaOntologyReplica({
            backend: makeFoundryMetadataBackend({ client }),
        });

        try {
            const rows = await meta.query(
                metaQuery
                    .from({ ActionType: "ActionType" })
                    .where(({ ActionType }) =>
                        dbEq(ActionType.id, "ri.actions.main.action-type.create-task")
                    ),
                { readFrom: "replica" }
            );

            expect(mocks.searchActionTypes).not.toHaveBeenCalled();
            expect(mocks.getByRidBatch).toHaveBeenCalledExactlyOnceWith(
                expect.anything(),
                client.ontologyRid,
                { requests: [{ actionTypeRid: "ri.actions.main.action-type.create-task" }] },
                { preview: true }
            );
            expect(mocks.getFullMetadataBatch).not.toHaveBeenCalled();
            expect(rows).toEqual([
                expect.objectContaining({
                    id: "ri.actions.main.action-type.create-task",
                    name: "createTask",
                }),
            ]);
        } finally {
            await meta.cleanup();
        }
    });

    it("batches distinct RIDs at 100 without searching for missing or inaccessible actions", async () => {
        const ids = Array.from({ length: 101 }, (_, index) => "action-" + index);
        mocks.getByRidBatch.mockResolvedValue({ data: [] });
        const request = objectSubset("ActionType", { where: inArray(field("id"), [...ids, ids[0]!]) });
        const result = await Effect.runPromise(readObjects(makeFoundryMetadataBackend({ client }), request));
        expect(result).toMatchObject({ complete: true, fulfilledSubset: request, rows: [] });
        expect(mocks.getByRidBatch.mock.calls.map(([, , body]) => body.requests)).toEqual(
            [ids.slice(0, 100), ids.slice(100)].map((batch) =>
                batch.map((actionTypeRid) => ({ actionTypeRid }))
            )
        );
        expect(mocks.searchActionTypes).not.toHaveBeenCalled();
        expect(mocks.bulkLoadOntologyEntities).not.toHaveBeenCalled();
        expect(mocks.getFullMetadataBatch).not.toHaveBeenCalled();
    });

    it.each([404, 405, 501])(
        "keeps the RID filter when the batch endpoint returns %i",
        async (statusCode) => {
            mocks.getByRidBatch.mockRejectedValue({ statusCode });
            mocks.searchActionTypes.mockResolvedValue({ data: [] });
            const request = objectSubset("ActionType", { where: eq(field("id"), "edit-task-rid") });
            await Effect.runPromise(readObjects(makeFoundryMetadataBackend({ client }), request));
            expect(mocks.getByRidBatch).toHaveBeenCalledOnce();
            expect(mocks.searchActionTypes).toHaveBeenCalledExactlyOnceWith(
                expect.anything(),
                client.ontologyRid,
                expect.objectContaining({ where: { type: "actionTypeRid", value: "edit-task-rid" } }),
                { preview: true }
            );
        }
    );

    it.each([
        [403, "Forbidden"],
        [500, "Unavailable"],
    ] as const)(
        "propagates a batch failure with status %i without retrying through search",
        async (statusCode, kind) => {
            mocks.getByRidBatch.mockRejectedValue({ statusCode });
            const request = objectSubset("ActionType", { where: eq(field("id"), "edit-task-rid") });
            const result = await Effect.runPromise(
                Effect.result(readObjects(makeFoundryMetadataBackend({ client }), request))
            );
            expect(result).toMatchObject({ _tag: "Failure", failure: { kind } });
            expect(mocks.searchActionTypes).not.toHaveBeenCalled();
        }
    );

    it("uses the RID batch when a page covers every named action", async () => {
        mocks.getByRidBatch.mockResolvedValue({ data: [] });
        const backend = makeFoundryMetadataBackend({ client });
        const where = inArray(field("id"), ["edit", "add", "edit"]);
        await Effect.runPromise(readObjects(backend, objectSubset("ActionType", { where, limit: 2 })));
        expect(mocks.getByRidBatch).toHaveBeenCalledTimes(1);
        expect(mocks.searchActionTypes).not.toHaveBeenCalled();
    });

    it("keeps partial pages, ordered and mixed predicates on action search", async () => {
        mocks.searchActionTypes.mockResolvedValue({ data: [] });
        const where = eq(field("id"), "edit-task-rid");
        const backend = makeFoundryMetadataBackend({ client });
        for (const query of [
            { where: inArray(field("id"), ["edit", "add"]), limit: 1 },
            { where, orderBy: [{ field: field("displayName") }] },
            { where: or(where, eq(field("name"), "otherAction")) },
        ]) {
            await Effect.runPromise(readObjects(backend, objectSubset("ActionType", query)));
        }
        expect(mocks.getByRidBatch).not.toHaveBeenCalled();
        expect(mocks.searchActionTypes).toHaveBeenCalledTimes(3);
    });

    it("keeps private submission criteria out of pulled metadata even for input-only rules", async () => {
        const actionType = {
            apiName: "submit-task",
            rid: "submit-task-rid",
            operations: [],
            parameters: {
                category: {
                    dataType: { type: "string" },
                    required: true,
                    typeClasses: [],
                    validation: {
                        defaultValidation: { allowedValues: { type: "text", regex: "^[a-z]+$" } },
                    },
                },
            },
        };
        mocks.getByRidBatch.mockResolvedValue({ data: [actionType] });
        const request = objectSubset("ActionType", { where: eq(field("id"), actionType.rid) });
        const read = () => Effect.runPromise(readObjects(makeFoundryMetadataBackend({ client }), request));
        const ordinary = await read();
        expect(ordinary.rows[0]?.value).toMatchObject({
            parameters: [
                { name: "category", type: { kind: "string", value: { checks: [expect.anything()] } } },
            ],
        });
        const actionTypeLevelValidation: ActionTypeLevelValidation = {
            readAuthorization: { type: "markingIds", markingIds: ["reviewers"] },
            ordering: ["restricted"],
            rules: {
                restricted: {
                    condition: {
                        type: "comparison",
                        comparison: {
                            left: { type: "parameterId", parameterId: "category" },
                            operator: "EQUALS",
                            right: { type: "staticValue", staticValue: { type: "string", string: "draft" } },
                        },
                    },
                    displayMetadata: { failureMessage: "Private review criterion.", typeClasses: [] },
                },
            },
        };
        const validation = { parameterValidations: {}, actionTypeLevelValidation };
        const metadata = { rid: actionType.rid, apiName: actionType.apiName, parameters: {} };
        mocks.bulkLoadOntologyEntities.mockResolvedValue({
            actionTypes: [{ actionType: { metadata, actionTypeLogic: { validation } } }],
        });
        const privileged = await read();
        expect(mocks.bulkLoadOntologyEntities).toHaveBeenCalledTimes(2);
        expect(privileged.rows.map((row) => row.value)).toStrictEqual(ordinary.rows.map((row) => row.value));
        expect(privileged.rows[0]?.value).not.toHaveProperty("checks");
    });

    it("requests defaults for returned RIDs while full metadata is still pending", async () => {
        const actionType = {
            apiName: "edit-task",
            rid: "edit-task-rid",
            operations: [{ type: "modifyObject", objectTypeApiName: "Task" }],
            parameters: {},
        };
        mocks.getByRidBatch.mockResolvedValue({ data: [actionType] });
        let release!: () => void;
        const pending = new Promise<void>((resolve) => {
            release = resolve;
        });
        mocks.getFullMetadataBatch.mockImplementation(async () => {
            await pending;
            return {
                data: [{ actionType: { ...actionType, displayName: "Edit task" }, fullLogicRules: [] }],
            };
        });
        const request = objectSubset("ActionType", {
            where: inArray(field("id"), ["missing", actionType.rid]),
        });
        const result = Effect.runPromise(readObjects(makeFoundryMetadataBackend({ client }), request));
        try {
            await vi.waitFor(() => {
                expect(mocks.getFullMetadataBatch).toHaveBeenCalledExactlyOnceWith(
                    expect.anything(),
                    client.ontologyRid,
                    { requests: [{ actionType: actionType.apiName }] },
                    { preview: true }
                );
                expect(mocks.bulkLoadOntologyEntities).toHaveBeenCalledExactlyOnceWith(
                    expect.anything(),
                    undefined,
                    expect.objectContaining({ actionTypes: [{ rid: actionType.rid }] })
                );
            });
        } finally {
            release();
        }
        expect((await result).rows).toMatchObject([
            { value: { id: actionType.rid, displayName: "Edit task" } },
        ]);
        expect(mocks.searchActionTypes).not.toHaveBeenCalled();
    });

    it("loads declarative action metadata in batches", async () => {
        const actionType = {
            apiName: "create-task",
            displayName: "Create task",
            status: "ACTIVE",
            parameters: {},
            rid: "ri.actions.main.action-type.create-task",
            operations: [
                {
                    type: "createObject",
                    objectTypeApiName: "Task",
                },
            ],
        };
        mocks.searchActionTypes.mockResolvedValue({
            data: [actionType],
            nextPageToken: undefined,
        });
        mocks.getFullMetadataBatch.mockResolvedValue({
            data: [
                {
                    actionType,
                    fullLogicRules: [],
                },
            ],
        });
        const meta = await createMetaOntologyReplica({
            backend: makeFoundryMetadataBackend({
                client,
            }),
        });

        try {
            await meta.query(metaQuery.from({ ActionType: "ActionType" }), { readFrom: "replica" });

            expect(mocks.getFullMetadataBatch).toHaveBeenCalledWith(
                expect.anything(),
                "ri.ontology.main.ontology.example",
                {
                    requests: [
                        {
                            actionType: "create-task",
                        },
                    ],
                },
                { preview: true }
            );
        } finally {
            await meta.cleanup();
        }
    });
});
