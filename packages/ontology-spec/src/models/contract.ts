import { Exit, Schema } from "effect";
import { compileEffectSchemas } from "../codecs/compiler.js";
import { TypeDefSchema } from "../codecs/ir.js";
import { o } from "../ir/generated/builders.js";
import { findAttachmentType } from "../utils/types.js";
import { checkOutputType } from "./output.js";
export { checkModelFunction } from "./check.js";
import type {
    FunctionDef,
    FunctionParameterDef,
    ImageMediaType,
    OntologyIR,
    TypeDef,
} from "../ir/generated/types.js";
import type { OntologyFunctionParameterTarget } from "../utils/targets.js";
import type { ValidationIssue } from "../utils/validation.js";

const parameter = (
    name: string,
    displayName: string,
    type: TypeDef,
    description: string
): FunctionParameterDef => ({ name, displayName, type, description });

/**
 * A language model as a function with the `model` contract. Its parameters are the standard model
 * call (`ModelParameters`): instructions, messages of text and image parts, an optional output type
 * and a token limit. It returns text, or a value of the output type passed as its type argument
 * (`returnTypeArgument: "output"`), with the issues decoding found. Images are allowed in messages
 * only when the model takes some input media types.
 */
export function modelFunction(options: {
    readonly name: string;
    readonly displayName: string;
    readonly id?: string;
    readonly description?: string;
    readonly inputMediaTypes?: readonly ImageMediaType[];
}): FunctionDef {
    const mediaTypes = [...(options.inputMediaTypes ?? [])];
    const part = o.union({
        variants: [
            { name: "text", type: o.string({}) },
            ...(mediaTypes.length
                ? [
                      {
                          name: "attachment",
                          type: o.attachment({
                              constraint: { content: o.AttachmentContentConstraint.image({ mediaTypes }) },
                          }),
                      },
                  ]
                : []),
        ],
    });
    const message = o.struct({
        fields: [
            {
                name: "role",
                displayName: "Role",
                type: o.string({
                    constraint: o.StringConstraint.enum({
                        options: [{ value: "user" }, { value: "assistant" }],
                    }),
                }),
            },
            { name: "content", displayName: "Content", type: o.list({ elementType: part }) },
        ],
    });
    return {
        ...(options.id !== undefined && { id: options.id }),
        name: options.name,
        displayName: options.displayName,
        ...(options.description !== undefined && { description: options.description }),
        parameters: [
            parameter(
                "instructions",
                "Instructions",
                o.optional({ type: o.string({}) }),
                "System instructions, kept apart from messages."
            ),
            parameter(
                "messages",
                "Messages",
                o.list({ elementType: message }),
                "At least one message; the first is the user's."
            ),
            parameter(
                "output",
                "Output type",
                o.optional({ type: o.unknown({}) }),
                "The result's type. Omitted: the result is the completion text."
            ),
            parameter(
                "maxOutputTokens",
                "Max output tokens",
                o.optional({ type: o.integer({}) }),
                "A limit on the completion's length, where the provider takes one."
            ),
        ],
        returnType: o.string({}),
        returnTypeArgument: "output",
        contract: "model",
    };
}

export const isModelFunction = (fn: Pick<FunctionDef, "contract">) => fn.contract === "model";

/** The definition's model functions. */
export const modelFunctions = (ir: OntologyIR) => ir.functions.filter(isModelFunction);

/** The image types a model function takes in its messages; empty when it takes text only. */
export function modelInputMediaTypes(ir: OntologyIR, fn: FunctionDef): readonly ImageMediaType[] {
    const messages = fn.parameters.find((candidate) => candidate.name === "messages");
    const found = messages && findAttachmentType(ir, messages.type);
    return found?.kind === "attachment" && found.value.constraint?.content?.kind === "image"
        ? (found.value.constraint.content.value.mediaTypes ?? [])
        : [];
}

/** The attachment target for a model function's images: `attachments.create(file, { target })`. */
export const modelInputTarget = (model: string): OntologyFunctionParameterTarget => ({
    kind: "functionParameter",
    function: model,
    parameter: "messages",
});

/**
 * The type a call returns: the type argument passed in `returnTypeArgument`'s parameter, checked
 * as a type a model can produce, or the function's `returnType` when none is passed.
 */
export function resolveReturnType(
    ir: OntologyIR,
    fn: FunctionDef,
    parameters: Record<string, unknown>
):
    | { readonly ok: true; readonly type: TypeDef }
    | { readonly ok: false; readonly issues: ValidationIssue[] } {
    const name = fn.returnTypeArgument;
    const argument = name === undefined ? undefined : parameters[name];
    if (name === undefined || argument === undefined || argument === null)
        return { ok: true, type: fn.returnType };
    const decoded = Schema.decodeUnknownExit(TypeDefSchema)(argument);
    if (Exit.isFailure(decoded)) return { ok: false, issues: [{ message: "Not a type.", path: [name] }] };
    const issues = checkOutputType(ir, decoded.value, [name]);
    return issues.length ? { ok: false, issues } : { ok: true, type: decoded.value };
}

/**
 * Issues with a model function call: parameters that don't match the contract's types, no
 * messages, a first message that isn't the user's, or an empty message. Provider adapters don't
 * check function parameters themselves, so the backend checks model calls before they run.
 */
export function validateModelCall(
    ir: OntologyIR,
    fn: FunctionDef,
    parameters: Record<string, unknown>
): ValidationIssue[] {
    const schema = compileEffectSchemas(ir).functionParameterSchemas[fn.name];
    if (schema && Exit.isFailure(Schema.decodeUnknownExit(Schema.toEncoded(schema))(parameters)))
        return [{ message: "The parameters don't match the model contract." }];
    const messages = (parameters.messages ?? []) as readonly {
        role?: unknown;
        content?: readonly unknown[];
    }[];
    const issues: ValidationIssue[] = [];
    if (!messages.length)
        issues.push({ message: "A model call needs at least one message.", path: ["messages"] });
    else if (messages[0]!.role !== "user")
        issues.push({ message: "The first message must be the user's.", path: ["messages", 0, "role"] });
    for (const [index, message] of messages.entries())
        if (!message.content?.length)
            issues.push({
                message: "A message needs at least one part.",
                path: ["messages", index, "content"],
            });
    return issues;
}
