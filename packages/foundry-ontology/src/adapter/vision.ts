import { Queries } from "@osdk/foundry.functions";
import { BackendError, type AttachmentUpload } from "@party-stack/ontology-backend";
import { o, type FunctionDef } from "@party-stack/ontology-spec";
import { collectByteBlob, defaultBlobBufferLimit } from "@party-stack/ontology-storage/blobs";
import { Effect, Equal, Schema } from "effect";
import { Base64 } from "effect/encoding";
import { classifyFoundryFailure } from "./foundryErrors.js";
import type { OntologyClient } from "@party-stack/foundry-client";

const mediaTypes = ["image/jpeg", "image/png", "image/webp"] as const;
const MediaType = Schema.Literals(mediaTypes);
const foundryMedia = {
    "image/jpeg": "IMAGE_JPEG",
    "image/png": "IMAGE_PNG",
    "image/webp": "IMAGE_WEBP",
};

const visionId = (name: string) => `foundry-vision:${name}`;

/** Add `definition` to a static ontology and pass the binding to the backend's
 * `visionFunctions`. Only the configured model API names may be invoked. */
export function foundryVisionFunction<const Name extends string, const Model extends string>(options: {
    name: Name;
    models: readonly Model[];
}) {
    const models = [...new Set(options.models)];
    const definition = {
        id: visionId(options.name),
        name: options.name,
        displayName: options.name,
        parameters: [
            {
                name: "images",
                displayName: "Images",
                type: o.list({
                    elementType: o.attachment({
                        constraint: {
                            content: o.AttachmentContentConstraint.image({ mediaTypes: [...mediaTypes] }),
                        },
                    }),
                }),
            },
            { name: "prompt", displayName: "Prompt", type: o.string({}) },
            {
                name: "model",
                displayName: "Model",
                type: o.string({
                    constraint: o.StringConstraint.enum({ options: models.map((value) => ({ value })) }),
                }),
            },
        ],
        returnType: o.string({}),
    } as const satisfies FunctionDef;
    return { definition, models };
}

export type FoundryVisionFunction = ReturnType<typeof foundryVisionFunction>;

const invalid = (message: string) =>
    new BackendError({ operation: "foundry.vision", kind: "InvalidRequest", retryable: false, message });

/** Never send a local vision definition through the ontology attachment upload path,
 * or redirect an ontology query just because it happens to have the same name. */
export const bindVisionFunctions = Effect.fnUntraced(function* (
    definitions: readonly FunctionDef[],
    bindings: readonly FoundryVisionFunction[] = []
) {
    const functions = new Map<string, ReadonlySet<string>>();
    const invalidBinding = () =>
        new BackendError({
            operation: "foundry.open",
            kind: "InvalidConfiguration",
            message: "Each vision function needs a matching definition and one binding with allowed models.",
            retryable: false,
        });
    for (const { definition, models } of bindings) {
        const { name } = definition;
        const matches = definitions.filter((fn) => fn.name === name);
        if (
            functions.has(name) ||
            !models.length ||
            matches.length !== 1 ||
            !Equal.equals(matches[0], foundryVisionFunction({ name, models }).definition)
        )
            return yield* invalidBinding();
        functions.set(name, new Set(models));
    }
    for (const fn of definitions)
        if (fn.id === visionId(fn.name) && !functions.has(fn.name)) return yield* invalidBinding();
    return functions;
});

const Input = Schema.Struct({
    model: Schema.NonEmptyString,
    prompt: Schema.NonEmptyString,
    images: Schema.NonEmptyArray(
        Schema.Struct({ id: Schema.NonEmptyString, type: Schema.optional(MediaType) })
    ),
});
const Completion = Schema.Struct({
    value: Schema.Union([Schema.String, Schema.Struct({ completion: Schema.String })]),
});
const TooLarge = Schema.Struct({ statusCode: Schema.Literal(413) });
type Call = <A>(
    run: (client: OntologyClient) => Promise<A>,
    onError: (cause: unknown) => BackendError
) => Effect.Effect<A, BackendError>;

/** The global Functions API consumes inline media. Read only the bytes supplied
 * with this call, once per upload, in multipart order. Recreate image order and
 * repeated references when assembling the single user message. */
export const executeVisionFunction = Effect.fn("Foundry.vision")(function* (
    call: Call,
    models: ReadonlySet<string>,
    parameters: Record<string, unknown>,
    uploads: readonly AttachmentUpload[] = []
) {
    const { model, prompt, images } = yield* Schema.decodeUnknownEffect(Input)(parameters).pipe(
        Effect.mapError(() => invalid("Expected a model, prompt and one or more JPEG, PNG or WebP images."))
    );
    if (!models.has(model)) return yield* invalid("The selected vision model is not configured.");
    const counts = new Map<string, number>();
    for (const { id } of images) counts.set(id, (counts.get(id) ?? 0) + 1);
    if (counts.size !== uploads.length)
        return yield* invalid("Supply each image's bytes once with the call.");
    const encoded = new Map<string, { type: typeof MediaType.Type; content: string }>();
    let remaining = defaultBlobBufferLimit;
    for (const { attachment, blob } of uploads) {
        const count = counts.get(attachment.id);
        if (!count || encoded.has(attachment.id)) return yield* invalid("Unexpected vision upload.");
        const type = blob.type || attachment.type;
        if (!Schema.is(MediaType)(type)) return yield* invalid("Expected a JPEG, PNG or WebP image.");
        const data = yield* collectByteBlob(blob, Math.floor(remaining / count)).pipe(
            Effect.mapError((cause) => classifyFoundryFailure("foundry.vision.image", cause))
        );
        if (!data.size) return yield* invalid("An image was empty.");
        remaining -= data.size * count;
        const bytes = yield* Effect.tryPromise({
            try: () => data.arrayBuffer(),
            catch: (cause) => classifyFoundryFailure("foundry.vision.image", cause),
        });
        encoded.set(attachment.id, { type, content: Base64.encode(new Uint8Array(bytes)) });
    }
    const content: unknown[] = [];
    for (const image of images) {
        const media = encoded.get(image.id);
        if (!media || (image.type && image.type !== media.type))
            return yield* invalid("An image's upload is missing or has the wrong media type.");
        content.push({
            type: "genericMedia",
            genericMedia: { mimeType: foundryMedia[media.type], content: media.content },
        });
    }
    content.push({ type: "text", text: prompt });
    const messages = [{ role: "USER", content }];
    const result = yield* call(
        (client) =>
            Queries.execute(
                client,
                `${model}.CreateChatVisionCompletion`,
                { parameters: { messages } },
                { preview: true }
            ),
        (cause) =>
            Schema.is(TooLarge)(cause)
                ? invalid("The vision request is too large. Send fewer or smaller images.")
                : classifyFoundryFailure("foundry.vision", cause)
    );
    const { value } = yield* Schema.decodeUnknownEffect(Completion)(result).pipe(
        Effect.mapError(
            () =>
                new BackendError({
                    operation: "foundry.vision",
                    kind: "InvalidResponse",
                    retryable: false,
                    message: "Foundry returned no vision completion.",
                })
        )
    );
    return typeof value === "string" ? value : value.completion;
});
