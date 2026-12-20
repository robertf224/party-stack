import { createMetaOntologyReplica, metaQuery } from "@party-stack/ontology";
import { eq, ilike } from "@party-stack/ontology/query";
import { apiError, make as makeTestClient } from "@party-stack/salesforce-client/testing";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vite-plus/test";
import { makeSalesforceMetadataBackend } from "./backend.js";

describe("Salesforce ActionType metadata queries", () => {
    it("describes an exact action without listing every action", async () => {
        const listFlowActions = vi.fn();
        const listStandardActions = vi.fn();
        const describeFlowAction = vi.fn().mockReturnValue(
            Effect.succeed({
                name: "Create_Lead",
                label: "Create Lead",
                inputs: [],
            })
        );
        const describeStandardAction = vi.fn().mockReturnValue(Effect.fail(apiError(404, "NOT_FOUND")));
        const meta = await createMetaOntologyReplica({
            backend: makeSalesforceMetadataBackend({
                client: makeTestClient({
                    listFlowActions: Effect.suspend(() => listFlowActions()),
                    listStandardActions: Effect.suspend(() => listStandardActions()),
                    // Composite isn't available, so each action is described on its own.
                    describeInvocableActions: () => Effect.fail(apiError(403, "API_DISABLED_FOR_ORG")),
                    describeFlowAction,
                    describeStandardAction,
                }),
            }),
        });

        try {
            const rows = await meta.query(
                metaQuery
                    .from({ ActionType: "ActionType" })
                    .where(({ ActionType }) => eq(ActionType.name, "Create_Lead")),
                { readFrom: "replica" }
            );

            expect(listFlowActions).not.toHaveBeenCalled();
            expect(listStandardActions).not.toHaveBeenCalled();
            expect(describeFlowAction).toHaveBeenCalledExactlyOnceWith("Create_Lead");
            expect(rows[0]).toMatchObject({
                name: "Create_Lead",
                displayName: "Create Lead",
            });
        } finally {
            await meta.cleanup();
        }
    });

    it("lists names then batch-describes only matching actions", async () => {
        const listFlowActions = vi.fn().mockReturnValue(
            Effect.succeed([
                {
                    name: "Create_Lead",
                    label: "Create Lead",
                },
                {
                    name: "Unrelated_Flow",
                    label: "Unrelated Flow",
                },
            ])
        );
        const listStandardActions = vi.fn().mockReturnValue(
            Effect.succeed([
                {
                    name: "confirmSalesMeeting",
                    label: "Confirm Sales Meeting",
                },
            ])
        );
        const describeInvocableActions = vi.fn().mockReturnValue(
            Effect.succeed([
                {
                    name: "Create_Lead",
                    label: "Create Lead",
                    inputs: [
                        {
                            name: "company",
                            type: "STRING",
                            required: true,
                        },
                    ],
                },
            ])
        );
        const describeFlowAction = vi.fn();
        const describeStandardAction = vi.fn();
        const meta = await createMetaOntologyReplica({
            backend: makeSalesforceMetadataBackend({
                client: makeTestClient({
                    listFlowActions: Effect.suspend(() => listFlowActions()),
                    listStandardActions: Effect.suspend(() => listStandardActions()),
                    describeInvocableActions,
                    describeFlowAction,
                    describeStandardAction,
                }),
            }),
        });

        try {
            const rows = await meta.query(
                metaQuery
                    .from({ ActionType: "ActionType" })
                    .where(({ ActionType }) => ilike(ActionType.name, "%Lead%"))
                    .orderBy(({ ActionType }) => ActionType.name, "asc")
                    .limit(50),
                { readFrom: "replica" }
            );

            expect(rows).toMatchObject([
                {
                    name: "Create_Lead",
                    parameters: [{ name: "company" }],
                },
            ]);
            // TanStack can widen the ordered window to confirm that it is exhausted.
            // Every request must still batch only names matching the predicate.
            expect(describeInvocableActions).toHaveBeenCalledWith([{ kind: "flow", apiName: "Create_Lead" }]);
            for (const args of describeInvocableActions.mock.calls) {
                expect(args).toEqual([[{ kind: "flow", apiName: "Create_Lead" }]]);
            }
            expect(describeFlowAction).not.toHaveBeenCalled();
            expect(describeStandardAction).not.toHaveBeenCalled();
        } finally {
            await meta.cleanup();
        }
    });

    it("loads configured CRUD actions without probing invocable action APIs", async () => {
        const describeFlowAction = vi.fn();
        const describeStandardAction = vi.fn();
        const describeSObject = vi.fn().mockReturnValue(
            Effect.succeed({
                name: "Task",
                label: "Task",
                labelPlural: "Tasks",
                createable: true,
                updateable: true,
                deletable: true,
                queryable: true,
                fields: [
                    {
                        name: "Subject",
                        label: "Subject",
                        type: "string",
                        nillable: false,
                        createable: true,
                        updateable: true,
                        calculated: false,
                        autoNumber: false,
                        defaultedOnCreate: false,
                        picklistValues: [],
                    },
                ],
            })
        );
        const meta = await createMetaOntologyReplica({
            backend: makeSalesforceMetadataBackend({
                client: makeTestClient({
                    describeFlowAction,
                    describeStandardAction,
                    describeSObject,
                }),
                crudActionTypes: [
                    {
                        objectType: "Task",
                        operations: ["create"],
                    },
                ],
            }),
        });

        try {
            const rows = await meta.query(
                metaQuery
                    .from({ ActionType: "ActionType" })
                    .where(({ ActionType }) => eq(ActionType.name, "createTask")),
                { readFrom: "replica" }
            );

            expect(rows[0]).toMatchObject({
                name: "createTask",
                parameters: [{ name: "Subject" }],
            });
            expect(describeSObject).toHaveBeenCalledExactlyOnceWith("Task");
            expect(describeFlowAction).not.toHaveBeenCalled();
            expect(describeStandardAction).not.toHaveBeenCalled();
        } finally {
            await meta.cleanup();
        }
    });
});
