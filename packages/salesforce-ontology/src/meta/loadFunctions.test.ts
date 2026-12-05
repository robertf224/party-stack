import { createMetaLiveOntology } from "@party-stack/ontology";
import { eq, queryOnce } from "@tanstack/db";
import { describe, expect, it, vi } from "vite-plus/test";
import { makeSalesforceMetadataBackend } from "./backend.js";

describe("Salesforce FunctionType metadata queries", () => {
    it("loads whitelisted reads and excludes mutating standard actions", async () => {
        const describeStandardAction = vi.fn().mockResolvedValue({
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
        });
        const meta = await createMetaLiveOntology({
            backend: makeSalesforceMetadataBackend({
                client: {
                    describeStandardAction,
                } as never,
            }),
        });

        try {
            const reads = await queryOnce((q) =>
                q
                    .from({
                        FunctionType: meta.objects.FunctionType,
                    })
                    .where(({ FunctionType }) => eq(FunctionType.name, "getConversationTranscript"))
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
                        FunctionType: meta.objects.FunctionType,
                    })
                    .where(({ FunctionType }) => eq(FunctionType.name, "confirmSalesMeeting"))
            );

            expect(mutations).toEqual([]);
            expect(describeStandardAction).not.toHaveBeenCalled();
        } finally {
            await meta.cleanup();
        }
    });
});
