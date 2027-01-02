import { createMetaOntologyReplica, metaQuery } from "@party-stack/ontology";
import { eq } from "@party-stack/ontology/query";
import { make as makeTestClient } from "@party-stack/salesforce-client/testing";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vite-plus/test";
import { makeSalesforceMetadataBackend } from "./backend.js";

function taskDescribe() {
    return {
        name: "Task",
        label: "Task",
        labelPlural: "Tasks",
        queryable: true,
        fields: [
            {
                name: "Id",
                label: "Task ID",
                type: "id",
                nillable: false,
                referenceTo: [],
            },
            {
                name: "Subject",
                label: "Subject",
                type: "string",
                nillable: true,
                referenceTo: [],
            },
        ],
    };
}

describe("Salesforce ObjectType metadata queries", () => {
    it("pushes exact names into describeSObject without loading the org", async () => {
        const describeGlobal = vi.fn();
        const describeSObject = vi.fn().mockReturnValue(Effect.succeed(taskDescribe()));
        const meta = await createMetaOntologyReplica({
            backend: makeSalesforceMetadataBackend({
                client: makeTestClient({
                    describeGlobal: Effect.suspend(() => describeGlobal()),
                    describeSObject,
                }),
            }),
        });

        try {
            const rows = await meta.query(
                metaQuery
                    .from({ ObjectType: "ObjectType" })
                    .where(({ ObjectType }) => eq(ObjectType.name, "Task")),
                { readFrom: "replica" }
            );

            expect(describeGlobal).not.toHaveBeenCalled();
            expect(describeSObject).toHaveBeenCalledWith("Task");
            expect(rows[0]).toMatchObject({
                name: "Task",
                properties: [{ name: "Id" }, { name: "Subject" }],
            });
        } finally {
            await meta.cleanup();
        }
    });

    it("returns complete definitions for global and named queries", async () => {
        const describeGlobal = vi.fn().mockReturnValue(
            Effect.succeed({
                sobjects: [
                    {
                        name: "Task",
                        label: "Task",
                        labelPlural: "Tasks",
                        queryable: true,
                    },
                    {
                        name: "Hidden",
                        label: "Hidden",
                        labelPlural: "Hidden",
                        queryable: false,
                    },
                ],
            })
        );
        const describeSObject = vi.fn().mockReturnValue(Effect.succeed(taskDescribe()));
        const meta = await createMetaOntologyReplica({
            backend: makeSalesforceMetadataBackend({
                client: makeTestClient({
                    describeGlobal: Effect.suspend(() => describeGlobal()),
                    describeSObject,
                }),
            }),
        });

        try {
            const rows = await meta.query(metaQuery.from({ ObjectType: "ObjectType" }), {
                readFrom: "replica",
            });

            expect(describeGlobal).toHaveBeenCalledOnce();
            expect(describeSObject).toHaveBeenCalledWith("Task");
            expect(rows).toEqual([
                expect.objectContaining({
                    name: "Task",
                    properties: expect.arrayContaining([expect.objectContaining({ name: "Id" })]),
                }),
            ]);

            const detail = await meta.query(
                metaQuery
                    .from({ ObjectType: "ObjectType" })
                    .where(({ ObjectType }) => eq(ObjectType.name, "Task")),
                { readFrom: "replica" }
            );
            expect(describeSObject).toHaveBeenCalledWith("Task");
            expect(detail[0]?.properties).toHaveLength(2);
        } finally {
            await meta.cleanup();
        }
    });
});
