import { describe, expect, it } from "vitest";
import { o } from "../ir/generated/builders.js";
import { getTargetValueType, hasAttachments, resolveType, unwrapValueType } from "./types.js";
import type { OntologyIR, TypeDef } from "../ir/generated/types.js";

it("detects attachments through recursive named types without following cycles forever", () => {
    const node = o.ref({ name: "Node" });
    const children = { name: "children", displayName: "Children", type: o.list({ elementType: node }) };
    const file = { name: "file", displayName: "File", type: o.optional({ type: o.attachment({}) }) };
    expect(hasAttachments(node, new Map([["Node", o.struct({ fields: [children] })]]))).toBe(false);
    expect(hasAttachments(node, new Map([["Node", o.struct({ fields: [children, file] })]]))).toBe(true);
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
        const type = o.optional({
            type: o.list({
                elementType: o.optional({
                    type: o.string({}),
                }),
            }),
        });

        expect(unwrapValueType(ir, type)).toEqual(o.string({}));
    });

    it("unwraps refs through named types", () => {
        const ir: OntologyIR = {
            types: [
                {
                    name: "AttachmentList",
                    type: o.optional({
                        type: o.list({
                            elementType: o.optional({
                                type: o.attachment({}),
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

        expect(unwrapValueType(ir, o.ref({ name: "AttachmentList" }))).toEqual(o.attachment({}));
    });

    it("throws when a ref cannot be resolved", () => {
        const ir: OntologyIR = {
            types: [],
            objectTypes: [],
            linkTypes: [],
            actionTypes: [],
            functions: [],
        };

        expect(() => unwrapValueType(ir, o.ref({ name: "MissingType" }))).toThrow(
            'Unknown type reference "MissingType".'
        );
    });
});

describe("resolveType", () => {
    it("resolves refs recursively", () => {
        const ir: OntologyIR = {
            types: [
                { name: "AttachmentAlias", type: o.ref({ name: "AttachmentType" }) },
                { name: "AttachmentType", type: o.attachment({}) },
            ],
            objectTypes: [],
            linkTypes: [],
            actionTypes: [],
            functions: [],
        };

        expect(resolveType(ir, o.ref({ name: "AttachmentAlias" }))).toEqual(o.attachment({}));
    });

    it("throws when a ref cannot be resolved", () => {
        const ir: OntologyIR = {
            types: [],
            objectTypes: [],
            linkTypes: [],
            actionTypes: [],
            functions: [],
        };

        expect(() => resolveType(ir, o.ref({ name: "MissingType" }))).toThrow(
            'Unknown type reference "MissingType".'
        );
    });
});

describe("getTargetValueType", () => {
    const png = o.attachment({
        constraint: { content: o.AttachmentContentConstraint.image({ mediaTypes: ["image/png"] }) },
    });
    const page = o.ref({ name: "Page" });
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
                        returnType: o.string({}),
                    },
                ],
            },
            { kind: "functionParameter", function: "scan", parameter: "input" }
        );

    it("resolves a single attachment definition across named and nested function inputs", () => {
        const input = o.union({
            variants: [
                { name: "text", type: o.string({}) },
                { name: "pages", type: o.optional({ type: o.list({ elementType: page }) }) },
                { name: "cover", type: png },
            ],
        });
        expect(targetType(input)).toEqual(png);
        expect(() => targetType(o.encrypted({ type: page }))).toThrow("takes no attachments");
    });

    it("rejects a function target with different attachment definitions in fields or variants", () => {
        const fields = [
            { name: "image", displayName: "Image", type: page },
            { name: "document", displayName: "Document", type: o.attachment({}) },
        ];
        expect(() => targetType(o.struct({ fields }))).toThrow("Ambiguous attachment target");
        expect(() => targetType(o.union({ variants: fields }))).toThrow("Ambiguous attachment target");
    });

    it("compares nested constraints independently of property order", () => {
        const first = o.attachment({ constraint: { size: { min: 1, max: 2 } } });
        const second = o.attachment({ constraint: { size: { max: 2, min: 1 } } });
        const variants = [
            { name: "first", type: first },
            { name: "second", type: second },
        ];
        expect(targetType(o.union({ variants }))).toEqual(first);
    });

    it("returns the unwrapped type for a target property", () => {
        const ir: OntologyIR = {
            types: [
                {
                    name: "AttachmentList",
                    type: o.optional({
                        type: o.list({
                            elementType: o.optional({
                                type: o.attachment({}),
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
                        { name: "id", displayName: "ID", type: o.string({}) },
                        {
                            name: "attachments",
                            displayName: "Attachments",
                            type: o.ref({ name: "AttachmentList" }),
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
        ).toEqual(o.attachment({}));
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
                    properties: [{ name: "id", displayName: "ID", type: o.string({}) }],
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
