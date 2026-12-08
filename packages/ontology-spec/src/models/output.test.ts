import { Temporal } from "temporal-polyfill";
import { describe, expect, it } from "vitest";
import { o } from "../ir/generated/builders.js";
import { validate } from "../ir/validate.js";
import * as q from "../query/ir.js";
import { checkOutputType, decodeOutput, parseOutputText, validateGenerateRequest } from "./output.js";
import type { OntologyIR, TypeDef } from "../ir/generated/types.js";

const ir: OntologyIR = {
    types: [
        {
            name: "Answer",
            type: o.string({
                constraint: o.StringConstraint.enum({
                    options: [
                        { value: "agree", label: "Yes, I agree" },
                        { value: "disagree", label: "No" },
                    ],
                }),
            }),
        },
    ],
    objectTypes: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    models: [
        { name: "vision", displayName: "Vision", inputMediaTypes: ["image/jpeg", "image/png"] },
        { name: "text", displayName: "Text" },
    ],
};

const field = (name: string, type: TypeDef) => ({ name, displayName: name, type });
const optional = (type: TypeDef) => o.optional({ type });

const form = o.struct({
    fields: [
        field("name", optional(o.string({}))),
        field("consent", optional(o.ref({ name: "Answer" }))),
        field("visits", optional(o.integer({}))),
        field("born", optional(o.date({}))),
        field("code", optional(o.string({ constraint: o.StringConstraint.regex({ regex: "^[A-Z]{3}$" }) }))),
        field("allergies", optional(o.list({ elementType: o.string({}) }))),
        field(
            "contact",
            optional(
                o.struct({ fields: [field("phone", o.string({})), field("note", optional(o.string({})))] })
            )
        ),
    ],
});

describe("decodeOutput", () => {
    it("decodes valid output into ontology values", () => {
        const result = decodeOutput(ir, form, {
            name: "Ada",
            consent: "agree",
            visits: 3,
            born: "1990-02-01",
            code: "ABC",
            allergies: ["pollen"],
            contact: { phone: "555" },
        });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.issues).toEqual([]);
        expect(result.value).toMatchObject({ name: "Ada", consent: "agree", visits: 3, code: "ABC" });
        expect((result.value as { born: unknown }).born).toBeInstanceOf(Temporal.PlainDate);
    });

    it("drops an invalid value under an optional and reports it", () => {
        const result = decodeOutput(ir, form, { name: "Ada", consent: "maybe", visits: 2.5, code: "abc" });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.value).toEqual({ name: "Ada" });
        expect(result.issues.map((issue) => issue.path)).toEqual([["consent"], ["visits"], ["code"]]);
        expect(result.issues[0]!.message).toBe("Not one of the allowed values.");
    });

    it("drops a whole list when one element is invalid", () => {
        const result = decodeOutput(ir, form, { allergies: ["pollen", 4] });
        expect(result.ok && result.value).toEqual({});
        expect(result.issues.map((issue) => issue.path)).toEqual([["allergies", 1]]);
    });

    it("invalidates a parent up to the nearest optional when a required value is invalid", () => {
        const result = decodeOutput(ir, form, { name: "Ada", contact: { note: "evenings" } });
        expect(result.ok && result.value).toEqual({ name: "Ada" });
        expect(result.issues).toEqual([
            { message: "Required.", path: ["contact", "phone"], code: "required" },
        ]);
    });

    it("drops undeclared fields with an issue", () => {
        const result = decodeOutput(ir, form, { name: "Ada", nickname: "A" });
        expect(result.ok && result.value).toEqual({ name: "Ada" });
        expect(result.issues).toEqual([
            { message: "Not a declared field.", path: ["nickname"], code: "undeclared" },
        ]);
    });

    it("fails when the root is invalid", () => {
        const result = decodeOutput(ir, o.struct({ fields: [field("total", o.integer({}))] }), {
            total: "x",
        });
        expect(result.ok).toBe(false);
        expect(result.issues.map((issue) => issue.path)).toEqual([["total"]]);
        expect(decodeOutput(ir, form, ["not", "an", "object"]).ok).toBe(false);
    });

    it("decodes timestamps with an offset and rejects them without one", () => {
        const stamp = o.struct({ fields: [field("at", optional(o.timestamp({})))] });
        const good = decodeOutput(ir, stamp, { at: "2026-01-31T09:30:00Z" });
        expect((good.ok && (good.value as { at: unknown }).at) instanceof Temporal.Instant).toBe(true);
        const bad = decodeOutput(ir, stamp, { at: "2026-01-31T09:30:00" });
        expect(bad.ok && bad.value).toEqual({});
        expect(bad.issues.map((issue) => issue.path)).toEqual([["at"]]);
    });
});

describe("parseOutputText", () => {
    it("parses JSON and tolerates one code fence", () => {
        expect(parseOutputText('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
        expect(parseOutputText('```json\n{"a":1}\n```')).toEqual({ ok: true, value: { a: 1 } });
        expect(parseOutputText("Sure! {")).toEqual({ ok: false });
    });
});

describe("checkOutputType", () => {
    it("rejects kinds a model can't produce", () => {
        const issues = checkOutputType(
            ir,
            o.struct({
                fields: [
                    field("file", o.attachment({})),
                    field("raw", o.unknown({})),
                    field("ok", o.string({})),
                ],
            })
        );
        expect(issues.map((issue) => issue.path)).toEqual([
            ["output", "fields", "file"],
            ["output", "fields", "raw"],
        ]);
    });

    it("rejects unknown named types and non-string map keys", () => {
        expect(checkOutputType(ir, o.ref({ name: "Missing" }))).toHaveLength(1);
        expect(checkOutputType(ir, o.map({ keyType: o.integer({}), valueType: o.string({}) }))).toHaveLength(
            1
        );
    });
});

describe("validateGenerateRequest", () => {
    const image = { id: "page-1", type: "image/jpeg" };
    it("accepts a request a model can take", () => {
        expect(
            validateGenerateRequest(ir, {
                model: "vision",
                messages: [
                    {
                        role: "user",
                        content: [
                            { kind: "attachment", attachment: image },
                            { kind: "text", text: "Fill the form." },
                        ],
                    },
                ],
                output: form,
            })
        ).toEqual([]);
    });

    it("rejects unknown models, attachments a model doesn't take and bad output types", () => {
        const messages = [
            { role: "user" as const, content: [{ kind: "attachment" as const, attachment: image }] },
        ];
        expect(validateGenerateRequest(ir, { model: "missing", messages })[0]!.path).toEqual(["model"]);
        expect(validateGenerateRequest(ir, { model: "text", messages })[0]!.message).toBe(
            'Model "text" takes no attachments.'
        );
        expect(
            validateGenerateRequest(ir, {
                model: "vision",
                messages: [
                    {
                        role: "user",
                        content: [{ kind: "attachment", attachment: { id: "x", type: "image/bmp" } }],
                    },
                ],
            })[0]!.message
        ).toBe('Model "vision" doesn\'t take image/bmp.');
        expect(validateGenerateRequest(ir, { model: "text", messages: [] })[0]!.path).toEqual(["messages"]);
        expect(
            validateGenerateRequest(ir, {
                model: "text",
                messages: [{ role: "user", content: [{ kind: "text", text: "Hi" }] }],
                output: o.attachment({}),
            })[0]!.path
        ).toEqual(["output"]);
    });
});

describe("models in the IR", () => {
    it("validates unique names and policy rules that name a model", () => {
        expect(validate(ir).kind).toBe("ok");
        const duplicate: OntologyIR = {
            ...ir,
            models: [...ir.models!, { name: "text", displayName: "Again" }],
        };
        expect(validate(duplicate).kind).toBe("err");
        const unknownRule: OntologyIR = {
            ...ir,
            policy: {
                objects: { select: [] },
                models: [{ model: "missing", check: q.literal(true) }],
            },
        };
        expect(validate(unknownRule).kind).toBe("err");
    });
});
