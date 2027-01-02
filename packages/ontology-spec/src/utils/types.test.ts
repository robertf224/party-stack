import { describe, expect, it } from "vitest";
import { mediaTypeCheck } from "../ir/choices.js";
import { TypeDef as Type } from "../ir/generated/builders.js";
import * as q from "../query/ir.js";
import { getTargetValueType, hasAttachments, resolveType, unwrapValueType } from "./types.js";
import type { OntologyIR, TypeDef } from "../ir/generated/types.js";

it("detects attachments through recursive named types without following cycles forever", () => {
    const node = Type.reference({ name: "Node" });
    const children = { name: "children", displayName: "Children", type: Type.list({ elementType: node }) };
    const file = { name: "file", displayName: "File", type: Type.optional({ type: Type.attachment({}) }) };
    expect(hasAttachments(node, new Map([["Node", Type.struct({ fields: [children] })]]))).toBe(false);
    expect(hasAttachments(node, new Map([["Node", Type.struct({ fields: [children, file] })]]))).toBe(true);
});

describe("unwrapValueType", () => {
    it("unwraps nested optional and list wrappers", () => {
        const ir: OntologyIR = {
            types: [],
            objectTypes: [],
            linkTypes: [],
            actionTypes: [],
            functions: [],
        };
        const type = Type.optional({
            type: Type.list({
                elementType: Type.optional({
                    type: Type.string({}),
                }),
            }),
        });

        expect(unwrapValueType(ir, type)).toEqual(Type.string({}));
    });

    it("unwraps refs through named types", () => {
        const ir: OntologyIR = {
            types: [
                {
                    name: "AttachmentList",
                    type: Type.optional({
                        type: Type.list({
                            elementType: Type.optional({
                                type: Type.attachment({}),
                            }),
                        }),
                    }),
                },
            ],
            objectTypes: [],
            linkTypes: [],
            actionTypes: [],
            functions: [],
        };

        expect(unwrapValueType(ir, Type.reference({ name: "AttachmentList" }))).toEqual(Type.attachment({}));
    });

    it("throws when a ref cannot be resolved", () => {
        const ir: OntologyIR = {
            types: [],
            objectTypes: [],
            linkTypes: [],
            actionTypes: [],
            functions: [],
        };

        expect(() => unwrapValueType(ir, Type.reference({ name: "MissingType" }))).toThrow(
            'Unknown type reference "MissingType".'
        );
    });
});

describe("resolveType", () => {
    it("resolves refs recursively", () => {
        const ir: OntologyIR = {
            types: [
                { name: "AttachmentAlias", type: Type.reference({ name: "AttachmentType" }) },
                { name: "AttachmentType", type: Type.attachment({}) },
            ],
            objectTypes: [],
            linkTypes: [],
            actionTypes: [],
            functions: [],
        };

        expect(resolveType(ir, Type.reference({ name: "AttachmentAlias" }))).toEqual(Type.attachment({}));
    });

    it("throws when a ref cannot be resolved", () => {
        const ir: OntologyIR = {
            types: [],
            objectTypes: [],
            linkTypes: [],
            actionTypes: [],
            functions: [],
        };

        expect(() => resolveType(ir, Type.reference({ name: "MissingType" }))).toThrow(
            'Unknown type reference "MissingType".'
        );
    });
});

describe("getTargetValueType", () => {
    const png = Type.attachment({
        checks: [mediaTypeCheck(["image/png"])],
    });
    const page = Type.reference({ name: "Page" });
    const targetType = (type: TypeDef) =>
        getTargetValueType(
            {
                types: [{ name: "Page", type: png }],
                objectTypes: [],
                linkTypes: [],
                actionTypes: [],
                functions: [
                    {
                        name: "scan",
                        displayName: "Scan",
                        parameters: [{ name: "input", displayName: "Input", type }],
                        returnType: Type.string({}),
                    },
                ],
            },
            { kind: "functionParameter", function: "scan", parameter: "input" }
        );

    it("resolves a single attachment definition across named and nested function inputs", () => {
        const input = Type.union({
            variants: [
                { name: "text", type: Type.string({}) },
                { name: "pages", type: Type.optional({ type: Type.list({ elementType: page }) }) },
                { name: "cover", type: png },
            ],
        });
        expect(targetType(input)).toEqual(png);
        expect(() => targetType(Type.encrypted({ type: page }))).toThrow("takes no attachments");
    });

    it("rejects a function target with different attachment definitions in fields or variants", () => {
        const fields = [
            { name: "image", displayName: "Image", type: page },
            { name: "document", displayName: "Document", type: Type.attachment({}) },
        ];
        expect(() => targetType(Type.struct({ fields }))).toThrow("Ambiguous attachment target");
        expect(() => targetType(Type.union({ variants: fields }))).toThrow("Ambiguous attachment target");
    });

    it("compares nested constraints independently of property order", () => {
        const first = Type.attachment({
            checks: [
                { test: q.gte(q.metadata(q.input("value"), "size"), q.literal(1)) },
                { test: q.lte(q.metadata(q.input("value"), "size"), q.literal(2)) },
            ],
        });
        const second = Type.attachment({
            checks: [
                { test: q.gte(q.metadata(q.input("value"), "size"), q.literal(1)) },
                { test: q.lte(q.metadata(q.input("value"), "size"), q.literal(2)) },
            ],
        });
        const variants = [
            { name: "first", type: first },
            { name: "second", type: second },
        ];
        expect(targetType(Type.union({ variants }))).toEqual(first);
    });

    it("returns the unwrapped type for a target property", () => {
        const ir: OntologyIR = {
            types: [
                {
                    name: "AttachmentList",
                    type: Type.optional({
                        type: Type.list({
                            elementType: Type.optional({
                                type: Type.attachment({}),
                            }),
                        }),
                    }),
                },
            ],
            objectTypes: [
                {
                    name: "Post",
                    displayName: "Post",
                    pluralDisplayName: "Posts",
                    primaryKey: "id",
                    properties: [
                        { name: "id", displayName: "ID", type: Type.string({}) },
                        {
                            name: "attachments",
                            displayName: "Attachments",
                            type: Type.reference({ name: "AttachmentList" }),
                        },
                    ],
                },
            ],
            linkTypes: [],
            actionTypes: [],
            functions: [],
        };

        expect(
            getTargetValueType(ir, {
                kind: "objectProperty",
                objectType: "Post",
                property: "attachments",
            })
        ).toEqual(Type.attachment({}));
    });

    it("throws when the object type is missing", () => {
        const ir: OntologyIR = {
            types: [],
            objectTypes: [],
            linkTypes: [],
            actionTypes: [],
            functions: [],
        };

        expect(() =>
            getTargetValueType(ir, {
                kind: "objectProperty",
                objectType: "Post",
                property: "attachments",
            })
        ).toThrow('Unknown object type "Post".');
    });

    it("throws when the property is missing", () => {
        const ir: OntologyIR = {
            types: [],
            objectTypes: [
                {
                    name: "Post",
                    displayName: "Post",
                    pluralDisplayName: "Posts",
                    primaryKey: "id",
                    properties: [{ name: "id", displayName: "ID", type: Type.string({}) }],
                },
            ],
            linkTypes: [],
            actionTypes: [],
            functions: [],
        };

        expect(() =>
            getTargetValueType(ir, {
                kind: "objectProperty",
                objectType: "Post",
                property: "attachments",
            })
        ).toThrow('Unknown property "attachments" on "Post".');
    });
});
