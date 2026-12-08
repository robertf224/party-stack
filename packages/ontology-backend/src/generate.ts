import { decodeOutput, parseOutputText, validateGenerateRequest } from "@party-stack/ontology-spec/models";
import { Effect, Predicate } from "effect";
import { BackendError } from "./errors.js";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { GenerateOutput, GenerateRequest, GenerateResult } from "@party-stack/ontology-spec/models";
import type { attachment } from "@party-stack/ontology-spec/values";

/** The bytes of an attachment part, which the replica that runs `generate` resolves from its store. */
export interface GenerateInput {
    readonly attachment: attachment;
    readonly blob: Blob;
}

/** A provider's or owned model's generation, before the request is checked or the output decoded. */
export type GenerateHandler = (
    request: GenerateRequest,
    inputs: readonly GenerateInput[]
) => Effect.Effect<GenerateOutput, BackendError>;

const invalid = (message: string, issues?: BackendError["issues"]) =>
    new BackendError({ operation: "generate", kind: "InvalidRequest", retryable: false, message, issues });

/** Check a request against the ontology's models, and that every attachment part has its bytes. */
export const checkGenerateRequest = Effect.fnUntraced(function* (
    ir: OntologyIR,
    request: GenerateRequest,
    inputs: readonly GenerateInput[]
): Effect.fn.Return<void, BackendError> {
    const issues = validateGenerateRequest(ir, request);
    if (issues.length) return yield* invalid("Invalid generation request.", issues);
    const supplied = new Set(inputs.map((input) => input.attachment.id));
    for (const message of request.messages)
        for (const part of message.content)
            if (part.kind === "attachment" && !supplied.has(part.attachment.id))
                return yield* invalid("An attachment part has no bytes.");
});

/**
 * Turn a provider's output into a result: the text, or JSON decoded against the request's output
 * type. Decoding keeps what it can (see `decodeOutput`), and fails `ValidationFailed` only when
 * the root is invalid. Neither the completion nor any value from it goes into an error.
 */
export const decodeGenerateOutput = Effect.fnUntraced(function* (
    ir: OntologyIR,
    request: GenerateRequest,
    output: GenerateOutput
): Effect.fn.Return<GenerateResult, BackendError> {
    const usage = output.usage && { usage: output.usage };
    if (!request.output) {
        if (!Predicate.isString(output.output))
            return yield* new BackendError({
                operation: "generate",
                kind: "InvalidResponse",
                retryable: false,
                message: "The model returned no text.",
            });
        return { value: output.output, issues: [], ...usage };
    }
    const parsed = Predicate.isString(output.output)
        ? parseOutputText(output.output)
        : ({ ok: true, value: output.output } as const);
    if (!parsed.ok)
        return yield* new BackendError({
            operation: "generate",
            kind: "InvalidResponse",
            retryable: false,
            message: "The model's output isn't JSON.",
        });
    const decoded = decodeOutput(ir, request.output, parsed.value);
    if (!decoded.ok)
        return yield* new BackendError({
            operation: "generate",
            kind: "ValidationFailed",
            retryable: false,
            message: "The model's output doesn't match its type.",
            issues: decoded.issues,
        });
    return { value: decoded.value, issues: decoded.issues, ...usage };
});

/** A backend's `generate`: check the request, run the handler, decode its output. Every backend
 * builds its `generate` with this, so requests and output are checked the same way everywhere. */
export const makeGenerate =
    (ir: OntologyIR, handler: GenerateHandler) =>
    (
        request: GenerateRequest,
        inputs: readonly GenerateInput[]
    ): Effect.Effect<GenerateResult, BackendError> =>
        checkGenerateRequest(ir, request, inputs).pipe(
            Effect.andThen(handler(request, inputs)),
            Effect.flatMap((output) => decodeGenerateOutput(ir, request, output)),
            Effect.withSpan("Ontology.generate", {
                attributes: {
                    model: request.model,
                    messages: request.messages.length,
                    attachments: inputs.length,
                    bytes: inputs.reduce((total, input) => total + input.blob.size, 0),
                    typed: request.output !== undefined,
                },
            })
        );
