import { createMetaOntologyReplica, metaQuery } from "@party-stack/ontology";
import { eq } from "@party-stack/ontology/query";
import { apiError, make as makeTestClient } from "@party-stack/salesforce-client/testing";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vite-plus/test";
import { makeSalesforceMetadataBackend } from "./backend.js";

describe("Salesforce function metadata queries", () => {
    it("loads whitelisted reads and excludes mutating standard actions", async () => {
        const describeStandardAction = vi.fn().mockReturnValue(
            Effect.succeed({
                name: "getConversationTranscript",
                label: "Get Conversation Transcript",
                inputs: [
                    {
                        name: "recordId",
                        type: "STRING",
                        required: true,
                    },
                ],
                outputs: [
                    {
                        name: "unformattedTextTranscript",
                        type: "STRING",
                    },
                ],
            })
        );
        const meta = await createMetaOntologyReplica({
            backend: makeSalesforceMetadataBackend({
                client: makeTestClient({
                    // Composite isn't available, so each action is described on its own.
                    describeInvocableActions: () => Effect.fail(apiError(403, "API_DISABLED_FOR_ORG")),
                    describeStandardAction,
                }),
            }),
        });

        try {
            const reads = await meta.query(
                metaQuery
                    .from({ fn: "Function" })
                    .where(({ fn }) => eq(fn.name, "getConversationTranscript")),
                { readFrom: "replica" }
            );

            expect(describeStandardAction).toHaveBeenCalledExactlyOnceWith("getConversationTranscript");
            expect(reads[0]).toMatchObject({
                name: "getConversationTranscript",
                parameters: [{ name: "recordId" }],
                returnType: {
                    kind: "struct",
                    value: {
                        fields: [
                            {
                                name: "unformattedTextTranscript",
                            },
                        ],
                    },
                },
            });

            describeStandardAction.mockClear();
            const mutations = await meta.query(
                metaQuery.from({ fn: "Function" }).where(({ fn }) => eq(fn.name, "confirmSalesMeeting")),
                { readFrom: "replica" }
            );

            expect(mutations).toEqual([]);
            expect(describeStandardAction).not.toHaveBeenCalled();
        } finally {
            await meta.cleanup();
        }
    });
});
