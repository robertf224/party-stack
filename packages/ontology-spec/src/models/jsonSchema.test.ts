import { describe, expect, it } from "vitest";
import { o } from "../ir/generated/builders.js";
import { toJsonSchema } from "./jsonSchema.js";
import type { OntologyIR, TypeDef } from "../ir/generated/types.js";

const field = (name: string, type: TypeDef, extra: { displayName?: string; description?: string } = {}) => ({
    name,
    displayName: extra.displayName ?? name,
    type,
    ...(extra.description && { description: extra.description }),
});

const ir: OntologyIR = {
    types: [
        {
            name: "Node",
            description: "A tree node.",
            type: o.struct({
                fields: [
                    field("label", o.string({})),
                    field("children", o.list({ elementType: o.ref({ name: "Node" }) })),
                ],
            }),
        },
    ],
    objectTypes: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
};

const form = o.struct({
    fields: [
        field(
            "consent",
            o.string({
                constraint: o.StringConstraint.enum({
                    options: [{ value: "agree", label: "Yes, I agree" }, { value: "na" }],
                }),
            }),
            { displayName: "Consent", description: "The signer's answer." }
        ),
        field("born", o.optional({ type: o.date({}) })),
        field("visits", o.integer({})),
    ],
});

describe("toJsonSchema", () => {
    it("describes fields, enum labels and dates for a prompt", () => {
        expect(toJsonSchema(ir, form)).toEqual({
            type: "object",
            properties: {
                consent: {
                    type: "string",
                    enum: ["agree", "na"],
                    title: "Consent",
                    description: 'Labels: "agree" is "Yes, I agree". The signer\'s answer.',
                },
                born: { type: "string", format: "date", description: "An ISO date, YYYY-MM-DD." },
                visits: { type: "integer" },
            },
            required: ["consent", "visits"],
            additionalProperties: false,
        });
    });

    it("lists every property as required, with optional values nullable, in the strict dialect", () => {
        const schema = toJsonSchema(ir, form, { dialect: "strict" });
        expect(schema.required).toEqual(["consent", "born", "visits"]);
        expect((schema.properties as Record<string, unknown>).born).toEqual({
            anyOf: [
                { type: "string", format: "date", description: "An ISO date, YYYY-MM-DD." },
                { type: "null" },
            ],
        });
        expect(() =>
            toJsonSchema(ir, o.map({ keyType: o.string({}), valueType: o.string({}) }), { dialect: "strict" })
        ).toThrow("A strict schema can't describe a map.");
    });

    it("puts recursive named types under $defs", () => {
        const schema = toJsonSchema(ir, o.ref({ name: "Node" }));
        expect(schema.description).toBe("A tree node.");
        expect(schema.$defs).toEqual({
            Node: {
                type: "object",
                properties: {
                    label: { type: "string" },
                    children: { type: "array", items: { $ref: "#/$defs/Node" } },
                },
                required: ["label", "children"],
                additionalProperties: false,
            },
        });
    });

    it("describes unions by kind and refuses kinds a model can't produce", () => {
        const union = o.union({
            variants: [
                { name: "text", type: o.string({}) },
                { name: "count", type: o.integer({}) },
            ],
        });
        expect((toJsonSchema(ir, union).anyOf as unknown[]).length).toBe(2);
        expect(() => toJsonSchema(ir, o.attachment({}))).toThrow(
            'A model can\'t produce a value of kind "attachment".'
        );
    });
});
