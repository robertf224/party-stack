import { Queries } from "@osdk/foundry.functions";
import { BackendError, classifyBackendFailure } from "@party-stack/ontology-backend";
import { toJsonSchema } from "@party-stack/ontology-spec/models";
import { collectByteBlob } from "@party-stack/ontology-storage/blobs";
import { Effect, Predicate, Schedule } from "effect";
import { Base64 } from "effect/encoding";
import { foundryChatFunction, foundryVisionFunction } from "../meta/loadModels.js";
import { classifyFoundryFailure } from "./foundryErrors.js";
import type { OntologyClient } from "@party-stack/foundry-client";
import type { AttachmentUpload } from "@party-stack/ontology-backend";
import type { OntologyIR, TypeDef } from "@party-stack/ontology-spec";
import type { ModelParameters } from "@party-stack/ontology-spec/models";

type Call = <A>(
    run: (client: OntologyClient, signal: AbortSignal) => Promise<A>,
    onError: (cause: unknown) => BackendError
) => Effect.Effect<A, BackendError>;

const mediaTypes: Record<string, "IMAGE_JPEG" | "IMAGE_PNG" | "IMAGE_WEBP"> = {
    "image/jpeg": "IMAGE_JPEG",
    "image/png": "IMAGE_PNG",
    "image/webp": "IMAGE_WEBP",
};

const invalid = (message: string) =>
    new BackendError({ operation: "foundry.model", kind: "InvalidRequest", retryable: false, message });

/** System instructions, plus the output type as JSON Schema: Foundry's chat functions have no
 * schema mode, so typed output is asked for in the instructions. */
export const foundrySystemPrompt = (ir: OntologyIR, parameters: ModelParameters): string | undefined => {
    const output =
        parameters.output &&
        `Return JSON only, with no other text, matching this JSON Schema:\n${JSON.stringify(
            toJsonSchema(ir, parameters.output as TypeDef)
        )}`;
    return [parameters.instructions, output].filter(Boolean).join("\n\n") || undefined;
};

/** A model call in a Foundry chat or vision function's message format. */
export const foundryMessages = Effect.fnUntraced(function* (
    ir: OntologyIR,
    model: string,
    parameters: ModelParameters,
    uploads: readonly AttachmentUpload[]
): Effect.fn.Return<{ readonly apiName: string; readonly messages: unknown[] }, BackendError> {
    const system = foundrySystemPrompt(ir, parameters);
    const vision = parameters.messages.some((message) =>
        message.content.some((part) => part.kind === "attachment")
    );
    if (!vision)
        return {
            apiName: foundryChatFunction(model),
            messages: [
                ...(system ? [{ role: "system", content: system }] : []),
                ...parameters.messages.map((message) => ({
                    role: message.role,
                    content: message.content
                        .map((part) => (part.kind === "text" ? part.value : ""))
                        .join("\n"),
                })),
            ],
        };
    const bytes = new Map(uploads.map((upload) => [upload.attachment.id, upload.blob]));
    const messages: unknown[] = system ? [{ role: "SYSTEM", content: [{ type: "text", text: system }] }] : [];
    for (const message of parameters.messages) {
        const content: unknown[] = [];
        for (const part of message.content) {
            if (part.kind === "text") {
                content.push({ type: "text", text: part.value });
                continue;
            }
            const input = bytes.get(part.value.id);
            if (!input) return yield* invalid("An image wasn't sent with the call.");
            const blob = yield* collectByteBlob(input).pipe(
                Effect.mapError((cause) => classifyBackendFailure("foundry.model.attachment", cause))
            );
            const mimeType = mediaTypes[blob.type || part.value.type || ""];
            if (!mimeType) return yield* invalid("Foundry's vision models take JPEG, PNG and WebP images.");
            const data = yield* Effect.promise(() => blob.arrayBuffer());
            content.push({
                type: "genericMedia",
                genericMedia: { mimeType, content: Base64.encode(new Uint8Array(data)) },
            });
        }
        messages.push({ role: message.role === "user" ? "USER" : "ASSISTANT", content });
    }
    return { apiName: foundryVisionFunction(model), messages };
});

const usageOf = (value: unknown) => {
    if (!Predicate.isObject(value) || !Predicate.isObject(value.tokenUsage)) return {};
    const usage = value.tokenUsage;
    const count = (...names: string[]) => {
        for (const name of names) if (Predicate.isNumber(usage[name])) return usage[name];
        return undefined;
    };
    return {
        ...(count("promptTokens", "inputTokens") !== undefined && {
            inputTokens: count("promptTokens", "inputTokens"),
        }),
        ...(count("completionTokens", "outputTokens") !== undefined && {
            outputTokens: count("completionTokens", "outputTokens"),
        }),
    };
};

/** Foundry rejects a request that is too large with a 413; it is never worth retrying. */
const classify = (cause: unknown): BackendError =>
    (cause as { statusCode?: unknown } | undefined)?.statusCode === 413
        ? invalid("The request is too large for Foundry. Send fewer or smaller images.")
        : classifyFoundryFailure("foundry.model", cause);

/**
 * A model function's call through the Foundry language model's chat or vision function, in the
 * Functions API (`<model>.CreateChatCompletion`, `<model>.CreateChatVisionCompletion`). These are
 * global functions, not the ontology's, so they don't go through the ontology's function
 * endpoint. Resolves to the completion text, which the backend decodes against the call's output
 * type. Interrupting the call aborts the request. Rate limits and unavailability are retried up
 * to three attempts, a call having no side effects. Token usage is recorded on the span.
 * `maxOutputTokens` isn't sent: these functions take messages only.
 */
export const makeFoundryModelCall =
    (options: { readonly ir: OntologyIR; readonly call: Call }) =>
    (model: string, parameters: Record<string, unknown>, uploads: readonly AttachmentUpload[]) =>
        foundryMessages(options.ir, model, parameters as unknown as ModelParameters, uploads).pipe(
            Effect.flatMap(({ apiName, messages }) =>
                options
                    .call(
                        (client) =>
                            Queries.execute(client, apiName, { parameters: { messages } }, { preview: true }),
                        classify
                    )
                    .pipe(
                        Effect.retry({
                            schedule: Schedule.exponential("1 second"),
                            times: 2,
                            while: (error) => error.kind === "RateLimited" || error.kind === "Unavailable",
                        })
                    )
            ),
            Effect.flatMap((response) => {
                const value: unknown = response.value;
                const output = Predicate.isString(value)
                    ? value
                    : Predicate.isObject(value) && Predicate.isString(value.completion)
                      ? value.completion
                      : undefined;
                if (output === undefined)
                    return Effect.fail(
                        new BackendError({
                            operation: "foundry.model",
                            kind: "InvalidResponse",
                            retryable: false,
                            message: "Foundry returned no completion.",
                        })
                    );
                return Effect.as(Effect.annotateCurrentSpan(usageOf(value)), output);
            }),
            Effect.withSpan("Foundry.model", { attributes: { model, attachments: uploads.length } })
        );
