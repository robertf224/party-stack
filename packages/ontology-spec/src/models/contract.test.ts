import { describe, expect, it } from "vitest";
import { o } from "../ir/generated/builders.js";
import { validate } from "../ir/validate.js";
import { getTargetValueType } from "../utils/types.js";
import {
    checkModelFunction,
    modelFunction,
    modelFunctions,
    modelInputMediaTypes,
    modelInputTarget,
    resolveReturnType,
    validateModelCall,
} from "./contract.js";
import type { OntologyIR } from "../ir/generated/types.js";

const reader = modelFunction({
    name: "reader",
    displayName: "Reader",
    inputMediaTypes: ["image/jpeg", "image/png"],
});
const writer = modelFunction({ name: "writer", displayName: "Writer" });
const ir: OntologyIR = {
    types: [],
    objectTypes: [],
    linkTypes: [],
    actionTypes: [],
    functions: [
        reader,
        writer,
        { name: "echo", displayName: "Echo", parameters: [], returnType: o.string({}) },
    ],
};
const page = { id: "page-1", type: "image/jpeg" };

describe("model functions", () => {
    it("are ordinary functions that follow the model contract", () => {
        expect(validate(ir).kind).toBe("ok");
        expect(modelFunctions(ir).map((fn) => fn.name)).toEqual(["reader", "writer"]);
        expect(reader).toMatchObject({
            contract: "model",
            returnTypeArgument: "output",
            returnType: o.string({}),
        });
        expect(reader.parameters.map((parameter) => parameter.name)).toEqual([
            "instructions",
            "messages",
            "output",
            "maxOutputTokens",
        ]);
    });

    it("take images only when they have input media types", () => {
        expect(modelInputMediaTypes(ir, reader)).toEqual(["image/jpeg", "image/png"]);
        expect(modelInputMediaTypes(ir, writer)).toEqual([]);
        expect(getTargetValueType(ir, modelInputTarget("reader"))).toEqual(
            o.attachment({
                constraint: {
                    content: o.AttachmentContentConstraint.image({ mediaTypes: ["image/jpeg", "image/png"] }),
                },
            })
        );
        expect(() => getTargetValueType(ir, modelInputTarget("writer"))).toThrow(
            'Parameter "messages" on "writer" takes no attachments.'
        );
    });

    it("are rejected when they claim the contract without following it", () => {
        const broken = { ...reader, returnTypeArgument: undefined, returnType: o.integer({}) };
        expect(checkModelFunction(broken).map((issue) => issue.path)).toEqual([
            ["returnTypeArgument"],
            ["returnType"],
        ]);
        expect(validate({ ...ir, functions: [broken] }).kind).toBe("err");
    });

    it("validate that a return type argument names an optional unknown parameter", () => {
        const generic = {
            name: "fill",
            displayName: "Fill",
            parameters: [{ name: "shape", displayName: "Shape", type: o.string({}) }],
            returnType: o.unknown({}),
            returnTypeArgument: "shape",
        };
        expect(validate({ ...ir, functions: [generic] }).kind).toBe("err");
    });
});

describe("resolveReturnType", () => {
    const visit = o.struct({
        fields: [{ name: "pain", displayName: "Pain", type: o.optional({ type: o.integer({}) }) }],
    });

    it("uses the type argument, or the function's return type without one", () => {
        expect(resolveReturnType(ir, reader, { messages: [], output: visit })).toEqual({
            ok: true,
            type: visit,
        });
        expect(resolveReturnType(ir, reader, { messages: [] })).toEqual({ ok: true, type: o.string({}) });
        expect(resolveReturnType(ir, ir.functions[2]!, {})).toEqual({ ok: true, type: o.string({}) });
    });

    it("rejects a value that isn't a type, or a type a model can't produce", () => {
        expect(resolveReturnType(ir, reader, { messages: [], output: { kind: "nope" } })).toMatchObject({
            ok: false,
            issues: [{ message: "Not a type.", path: ["output"] }],
        });
        expect(resolveReturnType(ir, reader, { messages: [], output: o.attachment({}) })).toMatchObject({
            ok: false,
            issues: [{ path: ["output"] }],
        });
    });
});

describe("validateModelCall", () => {
    const message = (role: "user" | "assistant", ...content: unknown[]) => ({ role, content });

    it("accepts a call the model can take", () => {
        expect(
            validateModelCall(ir, reader, {
                messages: [
                    message("user", { kind: "attachment", value: page }, { kind: "text", value: "Fill it." }),
                ],
            })
        ).toEqual([]);
    });

    it("rejects calls that don't fit the contract", () => {
        expect(validateModelCall(ir, reader, { messages: [] })[0]!.path).toEqual(["messages"]);
        expect(
            validateModelCall(ir, reader, {
                messages: [message("assistant", { kind: "text", value: "Hi" })],
            })[0]!.path
        ).toEqual(["messages", 0, "role"]);
        expect(validateModelCall(ir, reader, { messages: [message("user")] })[0]!.path).toEqual([
            "messages",
            0,
            "content",
        ]);
        // A text-only model has no attachment parts, and the image types follow the model.
        expect(
            validateModelCall(ir, writer, {
                messages: [message("user", { kind: "attachment", value: page })],
            })
        ).toHaveLength(1);
        expect(
            validateModelCall(ir, reader, {
                messages: [message("user", { kind: "attachment", value: { id: "x", type: "image/bmp" } })],
            })
        ).toHaveLength(1);
    });
});
