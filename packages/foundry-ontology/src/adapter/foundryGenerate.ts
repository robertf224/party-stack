import { Queries } from "@osdk/foundry.functions";
import { BackendError } from "@party-stack/ontology-backend";
import { toJsonSchema } from "@party-stack/ontology-spec/models";
import { Effect, Predicate, Schedule } from "effect";
import { Base64 } from "effect/encoding";
import { foundryChatFunction, foundryVisionFunction } from "../meta/loadModels.js";
import { classifyFoundryFailure } from "./foundryErrors.js";
import type { OntologyClient } from "@party-stack/foundry-client";
import type { GenerateHandler, GenerateInput } from "@party-stack/ontology-backend";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { GenerateRequest, GenerateUsage } from "@party-stack/ontology-spec/models";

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
    new BackendError({ operation: "foundry.generate", kind: "InvalidRequest", retryable: false, message });

/** System instructions, plus the output type as JSON Schema: Foundry's chat functions have no
 * schema mode, so typed output is asked for in the instructions. */
export const foundrySystemPrompt = (ir: OntologyIR, request: GenerateRequest): string | undefined => {
    const output =
        request.output &&
        `Return JSON only, with no other text, matching this JSON Schema:\n${JSON.stringify(toJsonSchema(ir, request.output))}`;
    return [request.instructions, output].filter(Boolean).join("\n\n") || undefined;
};

/** The request in a Foundry chat or vision function's message format. */
export const foundryMessages = Effect.fnUntraced(function* (
    ir: OntologyIR,
    request: GenerateRequest,
    inputs: readonly GenerateInput[]
): Effect.fn.Return<{ readonly apiName: string; readonly messages: unknown[] }, BackendError> {
    const system = foundrySystemPrompt(ir, request);
    const vision = request.messages.some((message) =>
        message.content.some((part) => part.kind === "attachment")
    );
    if (!vision)
        return {
            apiName: foundryChatFunction(request.model),
            messages: [
                ...(system ? [{ role: "system", content: system }] : []),
                ...request.messages.map((message) => ({
                    role: message.role,
                    content: message.content
                        .map((part) => (part.kind === "text" ? part.text : ""))
                        .join("\n"),
                })),
            ],
        };
    const bytes = new Map(inputs.map((input) => [input.attachment.id, input.blob]));
    const messages: unknown[] = system ? [{ role: "SYSTEM", content: [{ type: "text", text: system }] }] : [];
    for (const message of request.messages) {
        const content: unknown[] = [];
        for (const part of message.content) {
            if (part.kind === "text") {
                content.push({ type: "text", text: part.text });
                continue;
            }
            const blob = bytes.get(part.attachment.id);
            if (!blob) return yield* invalid("An attachment part has no bytes.");
            const mimeType = mediaTypes[blob.type || part.attachment.type || ""];
            if (!mimeType) return yield* invalid("Foundry's vision models take JPEG, PNG and WebP images.");
            const data = yield* Effect.promise(() => blob.arrayBuffer());
            content.push({
                type: "genericMedia",
                genericMedia: { mimeType, content: Base64.encode(new Uint8Array(data)) },
            });
        }
        messages.push({ role: message.role === "user" ? "USER" : "ASSISTANT", content });
    }
    return { apiName: foundryVisionFunction(request.model), messages };
});

const usageOf = (value: unknown): GenerateUsage | undefined => {
    if (!Predicate.isObject(value) || !Predicate.isObject(value.tokenUsage)) return undefined;
    const usage = value.tokenUsage;
    const count = (...names: string[]) => {
        for (const name of names) if (Predicate.isNumber(usage[name])) return usage[name];
        return undefined;
    };
    const inputTokens = count("promptTokens", "inputTokens");
    const outputTokens = count("completionTokens", "outputTokens");
    return inputTokens === undefined && outputTokens === undefined
        ? undefined
        : {
              ...(inputTokens !== undefined && { inputTokens }),
              ...(outputTokens !== undefined && { outputTokens }),
          };
};

/** Foundry rejects a request that is too large with a 413; it is never worth retrying. */
const classify = (cause: unknown): BackendError =>
    (cause as { statusCode?: unknown } | undefined)?.statusCode === 413
        ? invalid("The request is too large for Foundry. Send fewer or smaller images.")
        : classifyFoundryFailure("foundry.generate", cause);

/**
 * Generation through a Foundry language model's chat or vision function, in the Functions API
 * (`<model>.CreateChatCompletion`, `<model>.CreateChatVisionCompletion`). These are global
 * functions, not the ontology's, so they don't go through `executeFunction`. Interrupting the
 * call aborts the request. Rate limits and unavailability are retried up to three attempts, a
 * call having no side effects. `maxOutputTokens` isn't sent: these functions take messages only.
 */
export const makeFoundryGenerate =
    (options: { readonly ir: OntologyIR; readonly call: Call }): GenerateHandler =>
    (request, inputs) =>
        foundryMessages(options.ir, request, inputs).pipe(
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
                            operation: "foundry.generate",
                            kind: "InvalidResponse",
                            retryable: false,
                            message: "Foundry returned no completion.",
                        })
                    );
                const usage = usageOf(value);
                return Effect.succeed({ output, ...(usage && { usage }) });
            })
        );
