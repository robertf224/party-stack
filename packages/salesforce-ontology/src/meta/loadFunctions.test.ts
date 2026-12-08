import { createMetaLiveOntology } from "@party-stack/ontology";
import { apiError, make as makeTestClient } from "@party-stack/salesforce-client/testing";
import { eq, queryOnce } from "@tanstack/db";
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
        const meta = await createMetaLiveOntology({
            backend: makeSalesforceMetadataBackend({
                client: makeTestClient({
                    // Composite isn't available, so each action is described on its own.
                    describeInvocableActions: () => Effect.fail(apiError(403, "API_DISABLED_FOR_ORG")),
                    describeStandardAction,
                }),
            }),
        });

        try {
            const reads = await queryOnce((q) =>
                q
                    .from({
                        fn: meta.objects.Function,
                    })
                    .where(({ fn }) => eq(fn.name, "getConversationTranscript"))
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
            const mutations = await queryOnce((q) =>
                q
                    .from({
                        fn: meta.objects.Function,
                    })
                    .where(({ fn }) => eq(fn.name, "confirmSalesMeeting"))
            );

            expect(mutations).toEqual([]);
            expect(describeStandardAction).not.toHaveBeenCalled();
        } finally {
            await meta.cleanup();
        }
    });
});
