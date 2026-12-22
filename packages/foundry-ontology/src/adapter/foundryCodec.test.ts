import { Type } from "@party-stack/ontology";
import { describe, expect, it } from "vite-plus/test";
import { createFoundryCodec } from "./foundryCodec.js";
import { encodeFoundryMediaId } from "./foundryMediaId.js";

describe("createFoundryCodec", () => {
    it("preserves explicit nulls while leaving undefined values omitted", () => {
        const codec = createFoundryCodec({
            types: [],
            objectTypes: [],
            linkTypes: [],
            actionTypes: [],
            functions: [],
        });
        const optionalString = Type.optional({ type: Type.string({}) });

        expect(codec.encodeValue(optionalString, null)).toBeNull();
        expect(codec.encodeValue(optionalString, undefined)).toBeUndefined();
        expect(() => codec.encodeValue(Type.attachment({}), {})).toThrow(
            "expected an attachment with a string id"
        );
    });

    it("decodes attachment rids into serializable pointers", () => {
        const codec = createFoundryCodec({
            types: [],
            objectTypes: [
                {
                    name: "Document",
                    displayName: "Document",
                    pluralDisplayName: "Documents",
                    primaryKey: "id",
                    properties: [
                        { name: "id", displayName: "ID", type: Type.string({}) },
                        { name: "file", displayName: "File", type: Type.attachment({}) },
                        {
                            name: "optionalFile",
                            displayName: "Optional file",
                            type: Type.optional({ type: Type.attachment({}) }),
                        },
                    ],
                },
            ],
            linkTypes: [],
            actionTypes: [],
            functions: [],
        });

        expect(codec.encodeValue(Type.attachment({}), { id: "ri.attachments.main.attachment.1" })).toBe(
            "ri.attachments.main.attachment.1"
        );
        expect(
            codec.decodeObject("Document", {
                id: "doc-1",
                file: {
                    rid: "ri.attachments.main.attachment.1",
                },
                optionalFile: {},
            })
        ).toEqual({
            id: "doc-1",
            file: {
                id: "ri.attachments.main.attachment.1",
            },
            optionalFile: undefined,
        });
        expect(() =>
            codec.decodeObject("Document", {
                id: "doc-2",
                file: {},
            })
        ).toThrow("Invalid required Foundry attachment value");
    });

    it("decodes media references into serializable attachment pointers", () => {
        const codec = createFoundryCodec({
            types: [],
            objectTypes: [
                {
                    name: "Document",
                    displayName: "Document",
                    pluralDisplayName: "Documents",
                    primaryKey: "id",
                    properties: [
                        { name: "id", displayName: "ID", type: Type.string({}) },
                        {
                            name: "file",
                            displayName: "File",
                            type: Type.attachment({
                                meta: {
                                    foundry: {
                                        kind: "media",
                                    },
                                },
                            }),
                        },
                        {
                            name: "optionalMedia",
                            displayName: "Optional media",
                            type: Type.optional({
                                type: Type.attachment({
                                    meta: {
                                        foundry: {
                                            kind: "media",
                                        },
                                    },
                                }),
                            }),
                        },
                    ],
                },
            ],
            linkTypes: [],
            actionTypes: [],
            functions: [],
        });

        const reference = {
            reference: {
                type: "mediaSetViewItem" as const,
                mediaSetViewItem: {
                    mediaItemRid: "ri.mio.main.media-item.1",
                    mediaSetRid: "ri.mio.main.media-set.1",
                    mediaSetViewRid: "ri.mio.main.view.1",
                },
            },
            mimeType: "image/png",
        };
        const attachment = {
            id: encodeFoundryMediaId(reference.reference.mediaSetViewItem),
            type: "image/png",
        };

        expect(
            codec.decodeObject("Document", {
                id: "doc-1",
                file: reference,
                optionalMedia: {},
            })
        ).toEqual({
            id: "doc-1",
            file: attachment,
            optionalMedia: undefined,
        });
        expect(
            codec.encodeValue(
                Type.attachment({
                    meta: {
                        foundry: {
                            kind: "media",
                        },
                    },
                }),
                attachment
            )
        ).toEqual(reference);
    });
});
