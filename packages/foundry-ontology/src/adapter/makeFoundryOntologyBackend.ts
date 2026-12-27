import { Queries as Functions } from "@osdk/foundry.functions";
import { MediaSets } from "@osdk/foundry.mediasets";
import {
    Actions,
    AttachmentRid,
    Attachments,
    MediaReferenceProperties,
    Queries,
} from "@osdk/foundry.ontologies";
import { BackendError } from "@party-stack/ontology-backend";
import { certain, uncertain, type OntologyIR } from "@party-stack/ontology-spec";
import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
import { resolveType, unwrapType } from "@party-stack/ontology-spec/utils";
import {
    byteSource,
    byteChunks,
    readableByteSource,
    sliceByteSource,
    validByteRange,
    type ByteRange,
    scopedByteSource,
    type ByteInput,
    type ByteSource,
} from "@party-stack/ontology-storage/blobs";
import { Effect, Stream, Schema, Redacted, type Types } from "effect";
import { Temporal } from "temporal-polyfill";
import { FOUNDRY_CURRENT_USER_CONTEXT_FIELD } from "../context.js";
import { getFoundryActionOverrideParameterMapping } from "../meta/convertMetaActionType.js";
import { getFoundryAttachmentKind } from "../meta/foundryAttachmentMetadata.js";
import { toFoundryActionTypeName } from "../utils/actionTypeName.js";
import { makeFoundryBackend } from "./backend.js";
import { makeFoundryEncryptedValues } from "./encrypted.js";
import { foundryActionError } from "./foundryActionError.js";
import {
    getFoundryValidationIssues,
    loadFoundrySubmissionCriteria,
    validateFoundryActionDraftCriteria,
} from "./foundryActionValidation.js";
import { createFoundryCodec } from "./foundryCodec.js";
import { classifyFoundryFailure, foundryError } from "./foundryErrors.js";
import { foundryIdempotencyKey } from "./foundryIdempotencyKey.js";
import { decodeFoundryMediaId, mediaReferenceToFoundryMediaId } from "./foundryMediaId.js";
import { uploadFoundryMedia, uploadFoundryAttachment } from "./uploads.js";
import type { OntologyClient } from "@party-stack/foundry-client";
import type {
    AttachmentUpload,
    BackendAttachments,
    BackendSnapshot,
    ValidationReport,
    ActionReceipt,
} from "@party-stack/ontology-backend";
type PartialAttachmentMetadata = Types.Mutable<Effect.Success<ReturnType<BackendAttachments["metadata"]>>>;
type OntologyAttachmentIdMapping = NonNullable<ActionReceipt["attachmentIdMappings"]>[number];
import type { attachment } from "@party-stack/ontology-spec/values";
import type { Query } from "@party-stack/ontology-storage";

const attachmentFailure = (kind: "InvalidRequest" | "InvalidResponse", message: string) =>
    new BackendError({
        operation: "foundry.attachment",
        kind,
        message,
        retryable: false,
    });

/** Foundry accepts one inclusive HTTP range. An empty read still checks access at the property. */
function mediaRange({ offset = 0, length }: ByteRange): string {
    const end = length === undefined ? "" : String(BigInt(offset) + BigInt(Math.max(length, 1)) - 1n);
    return "bytes=" + offset + "-" + end;
}

function mediaSliceSize(
    response: Response,
    { offset = 0, length }: ByteRange
): { size: number; totalSize: number } | undefined {
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get("content-range") ?? "");
    if (!match) return undefined;
    const start = Number(match[1]);
    const end = Number(match[2]);
    const total = Number(match[3]);
    if (!Number.isSafeInteger(total) || start !== offset || end < start || end >= total) return undefined;
    const count = end - start + 1;
    if (count !== Math.min(total - offset, Math.max(1, length ?? Infinity))) return undefined;
    const declared = response.headers.get("content-length");
    return declared === null || Number(declared) === count ? { size: count, totalSize: total } : undefined;
}

function isFoundryAttachmentRid(value: string): value is AttachmentRid {
    return /^ri\.attachments\.[^.]+\.attachment\..+$/.test(value);
}

export function isFoundryNotFoundError(error: unknown): boolean {
    if (typeof error !== "object" || error === null) {
        return false;
    }
    const foundryError = error as {
        statusCode?: unknown;
        errorCode?: unknown;
    };
    return foundryError.statusCode === 404 || foundryError.errorCode === "NOT_FOUND";
}

export interface FoundryUsersIntegration {
    objectType: string;
    /** Stop at the first page over `maxRows` and report its full count in `fetchedRows` with
     * `complete: false`. The backend rejects a read that fetched or returned more than `maxRows`. */
    loadSubset(
        client: OntologyClient,
        query: Query,
        signal: AbortSignal,
        options?: { readonly maxRows?: number }
    ): Promise<BackendSnapshot>;
    getAttachmentContent?(client: OntologyClient, attachment: attachment): Promise<ByteInput | undefined>;
    getAttachmentMetadata?(
        client: OntologyClient,
        attachment: attachment,
        selection: readonly (keyof PartialAttachmentMetadata)[]
    ): Promise<PartialAttachmentMetadata | undefined>;
}

type ApplyActionResult = Awaited<ReturnType<typeof Actions.applyWithOverrides>> & {
    operationId?: string;
};

/** What Foundry said about one action request. */
export type FoundrySubmission =
    | { readonly result: ApplyActionResult; readonly attachmentIdMappings: OntologyAttachmentIdMapping[] }
    /** An earlier attempt with the same idempotency key committed the action. */
    | { readonly alreadyCompleted: { readonly providerOperationId?: string } };

function serializeOverrideValue(value: unknown): string {
    if (typeof value === "string") {
        return value;
    }
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
        return String(value);
    }
    if (value instanceof Date) {
        return value.toISOString();
    }
    if (value instanceof Temporal.Instant) {
        return value.toString();
    }
    if (value instanceof Temporal.PlainDate || value instanceof Temporal.PlainDateTime) {
        return value.toString();
    }
    return JSON.stringify(value) ?? "";
}

function serializeActionExecutionTime(value: unknown): string {
    try {
        const candidate = value instanceof Date ? value.toISOString() : String(value);
        return Temporal.Instant.from(candidate).toString();
    } catch (cause) {
        throw new TypeError("Invalid action execution time: expected a Date or Temporal-like ISO instant.", {
            cause,
        });
    }
}

function getAttachmentName(attachment: unknown): string | undefined {
    if (typeof attachment !== "object" || attachment === null || Array.isArray(attachment)) {
        return undefined;
    }
    const name = (attachment as Record<string, unknown>).name;
    return typeof name === "string" ? name : undefined;
}

function getAttachmentProviderType(
    target: { meta?: Record<string, unknown> } | undefined
): "attachment" | "media" {
    return getFoundryAttachmentKind(target?.meta);
}

interface FoundryActionInvocation {
    parameters: Record<string, unknown>;
    overrides: {
        uniqueIdentifierLinkIdValues: Record<string, string>;
        actionExecutionTime?: string;
    };
}

/** Encode an action's parameters for Foundry, splitting out the ones Foundry takes as overrides. */
const prepareFoundryActionInvocation = Effect.fnUntraced(function* (options: {
    ir: OntologyIR;
    name: string;
    parameters: Record<string, unknown>;
    codec: ReturnType<typeof createFoundryCodec>;
}): Effect.fn.Return<FoundryActionInvocation, BackendError> {
    const actionType = options.ir.actionTypes.find((candidate) => candidate.name === options.name);
    if (!actionType)
        return yield* new BackendError({
            operation: "foundry.prepare",
            kind: "InvalidRequest",
            retryable: false,
            actionOutcome: "not-committed",
            message: `Unknown Foundry action type "${options.name}".`,
        });
    const overrideMapping = getFoundryActionOverrideParameterMapping(actionType);
    const parameterTypes = new Map(
        actionType.parameters.map((parameter) => [parameter.name, parameter.type])
    );
    // The codec reports a value it can't encode by throwing.
    return yield* Effect.try({
        try: (): FoundryActionInvocation => {
            const parameters: Record<string, unknown> = {};
            const uniqueIdentifierLinkIdValues: Record<string, string> = {};
            let actionExecutionTime: string | undefined;
            for (const [parameterName, value] of Object.entries(options.parameters)) {
                if (value === undefined) continue;
                const uuidName = overrideMapping.uuidByParameterName.get(parameterName);
                if (uuidName !== undefined)
                    uniqueIdentifierLinkIdValues[uuidName] = serializeOverrideValue(value);
                else if (overrideMapping.nowParameterName === parameterName)
                    actionExecutionTime = serializeActionExecutionTime(value);
                else {
                    const parameterType = parameterTypes.get(parameterName);
                    parameters[parameterName] = parameterType
                        ? options.codec.encodeValue(parameterType, value)
                        : value;
                }
            }
            return { parameters, overrides: { uniqueIdentifierLinkIdValues, actionExecutionTime } };
        },
        catch: (cause) =>
            new BackendError({
                operation: "foundry.prepare",
                kind: "InvalidRequest",
                retryable: false,
                actionOutcome: "not-committed",
                message: "Invalid action parameters.",
                cause: Redacted.make(cause),
            }),
    });
});

export interface FoundryOntologyBackendOptions {
    client: OntologyClient;
    ir: OntologyIR;
    users?: FoundryUsersIntegration;
    watch?: boolean;
    /**
     * How many rows one object read may fetch, as a multiple of the `offset + limit` it asks for,
     * to apply a filter, sort or cursor Foundry cannot. At least 1; never more than
     * `maxUnboundedRows` unless the read asks for more. Default 2. See `ReadLimits`.
     */
    maxOverfetchFactor?: number;
    /**
     * How many rows one object read without a limit may fetch, or with one when Foundry cannot
     * sort it. A read that needs more fails with `NotImplemented`. Default 10,000. `Infinity`, with
     * `maxOverfetchFactor` set to `Infinity`, reads every row as before. Replicas using this
     * adapter directly inherit both limits.
     */
    maxUnboundedRows?: number;
    context?: Record<string, unknown>;
}

function withRequestSignal(client: OntologyClient, signal?: AbortSignal): OntologyClient {
    return signal
        ? {
              ...client,
              fetch: (input, init) =>
                  client.fetch(input, {
                      ...init,
                      signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
                  }),
          }
        : client;
}

export const makeFoundryOntologyBackend = Effect.fn("Foundry.makeBackend")(function* (
    opts: FoundryOntologyBackendOptions
) {
    const context = opts.context ?? {};
    const codec = yield* Effect.try({
        try: () => createFoundryCodec(opts.ir),
        catch: (cause) =>
            new BackendError({
                operation: "foundry.open",
                kind: "InvalidConfiguration",
                retryable: false,
                message: "Invalid Foundry definition.",
                cause: Redacted.make(cause),
            }),
    });
    const Validation = Schema.Struct({ result: Schema.Literals(["VALID", "INVALID"]) });
    const ActionResponse = Schema.Struct({ validation: Schema.optional(Validation) });
    const ValidationResponse = Schema.Struct({ validation: Validation });
    /**
     * Call Foundry's SDK with a client whose requests are cancelled when the call is interrupted,
     * or when `keepUntil` aborts (for a response body read after the call returns).
     */
    const call = <A>(
        run: (client: OntologyClient, signal: AbortSignal) => Promise<A>,
        onError: (cause: unknown) => BackendError,
        keepUntil?: AbortSignal
    ): Effect.Effect<A, BackendError> =>
        Effect.tryPromise({
            try: (interrupted) => {
                const signal = keepUntil ? AbortSignal.any([interrupted, keepUntil]) : interrupted;
                return run(withRequestSignal(opts.client, signal), signal);
            },
            catch: onError,
        });

    /** Upload an attachment Foundry doesn't have yet. Returns its new ID when Foundry assigned one. */
    const materializeAttachment = Effect.fnUntraced(function* (
        value: attachment,
        input: ByteInput,
        target: import("@party-stack/ontology-spec").AttachmentTypeDef | undefined,
        onError: (cause: unknown) => BackendError
    ): Effect.fn.Return<attachment | undefined, BackendError> {
        if (!target)
            return yield* attachmentFailure(
                "InvalidRequest",
                "Foundry attachments need a property target to choose between attachments and media."
            );
        if (getAttachmentProviderType(target) !== "attachment")
            return yield* new BackendError({
                operation: "foundry.attachment",
                kind: "NotImplemented",
                retryable: false,
                message: "Foundry media references must be uploaded during action execution.",
            });
        const source = byteSource(input);
        const filename = source.name ?? "";
        if (!isFoundryAttachmentRid(value.id)) {
            const uploaded = yield* call(
                (client, signal) => uploadFoundryAttachment(client, input, { filename, signal }),
                onError
            );
            return { ...value, id: uploaded.rid };
        }
        const exists = yield* Effect.tryPromise({
            try: (signal) => Attachments.get(withRequestSignal(opts.client, signal), value.id),
            catch: (cause) => cause,
        }).pipe(
            Effect.as(true),
            Effect.catch((cause) =>
                isFoundryNotFoundError(cause) ? Effect.succeed(false) : Effect.fail(onError(cause))
            )
        );
        if (exists) {
            // Multipart validation and authorization finish at EOF, before the action can commit.
            const size = yield* source.stream.pipe(
                Stream.runFold(
                    () => 0,
                    (total, chunk) => total + chunk.byteLength
                ),
                Effect.mapError(onError)
            );
            if (source.size !== undefined && size !== source.size)
                return yield* attachmentFailure(
                    "InvalidRequest",
                    "Attachment size does not match its declared size."
                );
        } else {
            yield* call(
                (client, signal) =>
                    uploadFoundryAttachment(client, input, { filename, rid: value.id, signal }),
                onError
            );
        }
        return undefined;
    });

    /** An attachment's bytes. `keepUntil` keeps the response body readable after this returns. */
    const getAttachmentContent = Effect.fnUntraced(function* (
        value: attachment,
        operation: string,
        keepUntil?: AbortSignal,
        range?: ByteRange
    ): Effect.fn.Return<ByteSource, BackendError> {
        const fromFull = (input: ByteInput) =>
            range ? sliceByteSource(input, range.offset, range.length) : byteSource(input);
        const onError = (cause: unknown) => classifyFoundryFailure(operation, cause);
        const users = opts.users;
        if (users?.getAttachmentContent) {
            const userContent = yield* call(
                (client) => users.getAttachmentContent!(client, value),
                onError,
                keepUntil
            );
            if (userContent) return fromFull(userContent);
        }
        const media = decodeFoundryMediaId(value.id);
        if (media) {
            const source = value.source;
            if (!source)
                return yield* attachmentFailure(
                    "InvalidRequest",
                    "Media reads require an object property source."
                );
            const args = [
                source.objectType,
                String(source.primaryKey),
                source.property,
                { preview: true },
            ] as const;
            const response = yield* call(
                async (client) => {
                    if (!range)
                        return MediaReferenceProperties.getMediaContent(client, client.ontologyRid, ...args);
                    try {
                        return await MediaReferenceProperties.getMediaContent(
                            client,
                            client.ontologyRid,
                            ...args,
                            { Range: mediaRange(range) }
                        );
                    } catch (cause) {
                        // The SDK discards Content-Range on 416. Confirm EOF on the same
                        // property instead of treating arbitrary failed requests as empty.
                        if (!(cause instanceof Object && "statusCode" in cause && cause.statusCode === 416))
                            throw cause;
                        const metadata = await MediaReferenceProperties.getMediaMetadata(
                            client,
                            client.ontologyRid,
                            ...args
                        );
                        const size = Number(metadata.sizeBytes);
                        if (Number.isSafeInteger(size) && size >= 0 && (range.offset ?? 0) >= size)
                            return { empty: true, type: metadata.mediaType, totalSize: size };
                        throw cause;
                    }
                },
                onError,
                keepUntil
            );
            if ("empty" in response)
                return { type: response.type, stream: Stream.empty, size: 0, totalSize: response.totalSize };
            const type = response.headers.get("content-type") ?? value.type;
            if (range && response.status === 416) {
                const match = /^bytes \*\/(\d+)$/i.exec(response.headers.get("content-range") ?? "");
                const size = Number(match?.[1]);
                if (Number.isSafeInteger(size) && (range.offset ?? 0) >= size)
                    return {
                        type: type ?? "application/octet-stream",
                        size: 0,
                        totalSize: size,
                        stream: Stream.empty,
                    };
            }
            if (!response.body)
                return yield* attachmentFailure("InvalidResponse", "Foundry returned no media body.");
            // A server can ignore Range and send a full 200. Only slice full bodies.
            if (response.status === 200) return fromFull(readableByteSource(response.body, { type }));
            const slice = range && response.status === 206 ? mediaSliceSize(response, range) : undefined;
            if (slice === undefined)
                return yield* attachmentFailure(
                    "InvalidResponse",
                    "Foundry returned an inconsistent media range."
                );
            if (range?.length === 0)
                return { type: type ?? "application/octet-stream", size: 0, stream: Stream.empty };
            return {
                ...readableByteSource(response.body, { type, size: slice.size }),
                totalSize: slice.totalSize,
            };
        }
        const contents = yield* call((client) => Attachments.read(client, value.id), onError, keepUntil);
        if (!contents.body)
            return yield* attachmentFailure("InvalidResponse", "Foundry returned no attachment body.");
        return fromFull(
            readableByteSource(contents.body, {
                type: contents.headers.get("content-type") ?? value.type,
            })
        );
    });

    const getAttachmentMetadata = Effect.fnUntraced(function* (
        value: attachment,
        selection: readonly (keyof PartialAttachmentMetadata)[],
        operation: string
    ): Effect.fn.Return<PartialAttachmentMetadata, BackendError> {
        const onError = (cause: unknown) => classifyFoundryFailure(operation, cause);
        const users = opts.users;
        if (users?.getAttachmentMetadata) {
            const userMetadata = yield* call(
                (client) => users.getAttachmentMetadata!(client, value, selection),
                onError
            );
            if (userMetadata) return userMetadata;
        }
        const media = decodeFoundryMediaId(value.id);
        if (!media) {
            const metadata = yield* call((client) => Attachments.get(client, value.id), onError);
            return { size: Number(metadata.sizeBytes), type: metadata.mediaType, name: metadata.filename };
        }
        const result: PartialAttachmentMetadata = {};
        if (value.type !== undefined) result.type = value.type;
        if (selection.includes("dimensions")) {
            const detailed = yield* call(
                (client) => MediaSets.metadata(client, media.mediaSetRid, media.mediaItemRid),
                onError
            );
            result.size = detailed.sizeBytes;
            if (detailed.type === "imagery" && detailed.dimensions)
                result.dimensions = { width: detailed.dimensions.width, height: detailed.dimensions.height };
        }
        const missingMetadata = selection.filter((field) => result[field] === undefined);
        if (!missingMetadata.some((field) => field !== "dimensions")) return result;
        const source = value.source;
        if (!source)
            return yield* attachmentFailure(
                "InvalidRequest",
                "Media reads require an object property source."
            );
        const info = yield* call(
            (client) =>
                MediaReferenceProperties.getMediaMetadata(
                    client,
                    client.ontologyRid,
                    source.objectType,
                    String(source.primaryKey),
                    source.property,
                    { preview: true }
                ),
            onError
        );
        return { ...result, size: Number(info.sizeBytes), type: info.mediaType, name: info.path };
    });

    /** Upload staged attachments to Foundry: as attachments, or as media for media-typed targets.
     * Resolves to the uploaded ids, for encoding parameters, and the local-to-remote mappings. */
    const uploadAttachments = Effect.fnUntraced(function* (
        attachmentUploads: readonly import("@party-stack/ontology-backend").AttachmentUpload[],
        onError: (cause: unknown) => BackendError
    ) {
        const mediaReferences = new Map<string, Awaited<ReturnType<typeof MediaSets.uploadMedia>>>();
        const attachmentIdMappings: OntologyAttachmentIdMapping[] = [];
        const attachmentIds = new Map<string, string>();
        const uploads = [
            ...new Map(attachmentUploads.map((upload) => [upload.attachment.id, upload])).values(),
        ];
        yield* Effect.forEach(
            uploads,
            (upload) =>
                Effect.gen(function* () {
                    if (getAttachmentProviderType(upload.target) !== "media") {
                        const result = yield* materializeAttachment(
                            upload.attachment,
                            upload.blob,
                            upload.target,
                            onError
                        );
                        const id = result?.id ?? upload.attachment.id;
                        attachmentIds.set(upload.attachment.id, id);
                        if (id !== upload.attachment.id)
                            attachmentIdMappings.push({ localId: upload.attachment.id, remoteId: id });
                        return;
                    }
                    const reference = yield* call(
                        (client, signal) =>
                            uploadFoundryMedia(client, upload.blob, {
                                filename: getAttachmentName(upload.blob) ?? upload.attachment.id,
                                signal,
                            }),
                        onError
                    );
                    mediaReferences.set(upload.attachment.id, reference);
                    attachmentIdMappings.push({
                        localId: upload.attachment.id,
                        remoteId: mediaReferenceToFoundryMediaId(reference),
                    });
                }),
            { concurrency: "unbounded", discard: true }
        );
        return { mediaReferences, attachmentIds, attachmentIdMappings };
    });

    // Submission only calls provider APIs; Replica owns read-back and confirmation.
    const submitAction = Effect.fn("Foundry.submitAction")(function* (
        id: string,
        name: string,
        parameters: Record<string, unknown>,
        attachmentUploads: readonly import("@party-stack/ontology-backend").AttachmentUpload[] = []
    ): Effect.fn.Return<FoundrySubmission, BackendError> {
        if (!opts.ir.actionTypes.some((action) => action.name === name))
            return yield* new BackendError({
                operation: "foundry.applyAction",
                kind: "InvalidRequest",
                retryable: false,
                actionOutcome: "not-committed",
                message: "Unknown Foundry action type.",
            });
        const actionError = (operation: string) => (cause: unknown) =>
            foundryActionError(operation, cause, opts.ir, name, parameters);
        const { mediaReferences, attachmentIds, attachmentIdMappings } = yield* uploadAttachments(
            attachmentUploads,
            actionError("foundry.upload")
        ).pipe(
            // Nothing was submitted when an upload failed.
            Effect.mapError(
                (error) =>
                    new BackendError({
                        operation: error.operation,
                        kind: error.kind,
                        message: error.message,
                        retryable: error.retryable,
                        retryAfterMs: error.retryAfterMs,
                        issues: error.issues,
                        cause: error.cause,
                        actionOutcome: "not-committed",
                    })
            )
        );
        const actionCodec = createFoundryCodec(opts.ir, {
            resolveMediaReference: (id) => mediaReferences.get(id),
            resolveAttachmentId: (id) => attachmentIds.get(id),
        });
        const invocation = yield* prepareFoundryActionInvocation({
            ir: opts.ir,
            name,
            parameters,
            codec: actionCodec,
        });
        // Every attempt of this request sends the same key, so Foundry applies it at most once.
        const idempotencyKey = yield* Effect.promise(() => foundryIdempotencyKey(id));
        const applied = yield* Effect.tryPromise({
            try: (signal) =>
                Actions.applyWithOverrides(
                    withRequestSignal(opts.client, signal),
                    opts.client.ontologyRid,
                    toFoundryActionTypeName(name),
                    {
                        request: {
                            options: { mode: "VALIDATE_AND_EXECUTE", returnEdits: "ALL_V2_WITH_DELETIONS" },
                            parameters: invocation.parameters,
                        },
                        overrides: invocation.overrides,
                    },
                    { preview: true, idempotencyKey }
                ) as Promise<ApplyActionResult>,
            catch: (cause) => cause,
        }).pipe(
            Effect.map((result) => ({ result })),
            Effect.catch((cause) => {
                // An earlier attempt with this key already committed it, so this one changed
                // nothing. Its edits and the remote IDs of its attachments aren't returned.
                const failure = foundryError(cause);
                if (failure?.name === "ApplyActionAlreadyCompleted")
                    return Effect.succeed({
                        alreadyCompleted: {
                            providerOperationId:
                                typeof failure.parameters.actionRid === "string"
                                    ? failure.parameters.actionRid
                                    : undefined,
                        },
                    });
                return Effect.fail(actionError("foundry.applyAction")(cause));
            })
        );
        if ("alreadyCompleted" in applied) return applied;
        const { result } = applied;
        yield* Schema.decodeUnknownEffect(ActionResponse)(result).pipe(
            Effect.mapError(
                (cause) =>
                    new BackendError({
                        operation: "foundry.applyAction",
                        kind: "InvalidResponse",
                        retryable: false,
                        actionOutcome: "unknown",
                        message: "Foundry returned an invalid action response.",
                        cause: Redacted.make(cause),
                    })
            )
        );
        if (result.validation?.result === "INVALID")
            return yield* new BackendError({
                operation: "foundry.applyAction",
                kind: "ValidationFailed",
                message: "Submission failed validation.",
                issues: getFoundryValidationIssues(result, parameters),
                retryable: false,
                actionOutcome: "not-committed",
            });
        return { result, attachmentIdMappings };
    });

    const prepareFunction = Effect.fn("Foundry.prepareFunction")(function* (
        name: string,
        parameters: Record<string, unknown>,
        streaming: boolean,
        attachmentUploads?: readonly AttachmentUpload[]
    ) {
        const fn = opts.ir.functions.find((candidate) => candidate.name === name);
        if (!fn)
            return yield* new BackendError({
                operation: "foundry.executeFunction",
                kind: "InvalidRequest",
                retryable: false,
                message: `Unknown Foundry function "${name}".`,
            });
        if ((fn.returnType.kind === "stream") !== streaming)
            return yield* new BackendError({
                operation: "foundry.executeFunction",
                kind: "InvalidRequest",
                retryable: false,
                message: "The call does not match the function result type.",
            });
        const parameterTypes = new Map(fn.parameters.map((parameter) => [parameter.name, parameter.type]));
        // Attachments the caller staged are uploaded first, as for actions, and passed by their ids.
        const uploaded = attachmentUploads?.length
            ? yield* uploadAttachments(attachmentUploads, (cause) =>
                  classifyFoundryFailure("foundry.executeFunction.upload", cause)
              )
            : undefined;
        const callCodec = uploaded
            ? createFoundryCodec(opts.ir, {
                  resolveMediaReference: (id) => uploaded.mediaReferences.get(id),
                  resolveAttachmentId: (id) => uploaded.attachmentIds.get(id),
              })
            : codec;
        const requestParameters = yield* Effect.try({
            try: () => {
                const encoded: Record<string, unknown> = {};
                for (const [parameterName, value] of Object.entries(parameters)) {
                    if (value === undefined) continue;
                    const parameterType = parameterTypes.get(parameterName);
                    encoded[parameterName] = parameterType
                        ? callCodec.encodeValue(parameterType, value)
                        : value;
                }
                return encoded;
            },
            catch: (cause) =>
                new BackendError({
                    operation: "foundry.executeFunction",
                    kind: "InvalidRequest",
                    retryable: false,
                    message: "Invalid function parameters.",
                    cause: Redacted.make(cause),
                }),
        });
        return { fn, requestParameters };
    });
    const runFunction = Effect.fn("Foundry.runFunction")(function* (
        name: string,
        parameters: Record<string, unknown>,
        attachmentUploads?: readonly AttachmentUpload[]
    ) {
        const { fn, requestParameters } = yield* prepareFunction(name, parameters, false, attachmentUploads);
        const result = yield* call(
            (client) => Queries.execute(client, client.ontologyRid, name, { parameters: requestParameters }),
            (cause) => classifyFoundryFailure("foundry.executeFunction", cause)
        );
        return yield* Effect.try({
            try: () => codec.decodeValue(fn.returnType, result.value),
            catch: (cause) =>
                new BackendError({
                    operation: "foundry.executeFunction",
                    kind: "InvalidResponse",
                    retryable: false,
                    message: "Foundry returned an invalid query result.",
                    cause: Redacted.make(cause),
                }),
        });
    });

    const streamFunction = (name: string, parameters: Record<string, unknown>) =>
        Stream.unwrap(
            Effect.gen(function* () {
                const { fn, requestParameters } = yield* prepareFunction(name, parameters, true);
                const type = fn.returnType;
                const invalid = (cause?: unknown) =>
                    new BackendError({
                        operation: "foundry.streamFunction",
                        kind: "InvalidResponse",
                        retryable: false,
                        message: "Invalid streamed function result.",
                        cause: Redacted.make(cause),
                    });
                if (type.kind !== "stream") return yield* invalid();
                const schema = Schema.decodeUnknownSync(
                    Schema.toEncoded(compileEffectSchemas(opts.ir).functionReturnSchemas[name]!)
                );
                const error = (cause: unknown) => classifyFoundryFailure("foundry.streamFunction", cause);
                const controller = new AbortController();
                const response = yield* Effect.acquireRelease(
                    call(
                        (client) =>
                            Functions.streamingExecute(
                                client,
                                name,
                                { ontology: client.ontologyRid, parameters: requestParameters },
                                { preview: true }
                            ),
                        error,
                        controller.signal
                    ),
                    (iterator) =>
                        Effect.promise(async () => {
                            // Cancel fetch before returning the iterator. An SSE read can be
                            // waiting for its next event indefinitely.
                            controller.abort();
                            await iterator.return().catch(() => undefined);
                        }),
                    { interruptible: true }
                );
                return Stream.unfold(0, () =>
                    Effect.gen(function* () {
                        const event = yield* Effect.tryPromise({ try: () => response.next(), catch: error });
                        if (event.done) return undefined;
                        return [event.value, 0] as const;
                    })
                ).pipe(
                    Stream.mapEffect((event) =>
                        Effect.try({
                            try: () => {
                                if (event?.type !== "data" || !Object.hasOwn(event, "value"))
                                    throw new Error("Expected a data event.");
                                const batch: unknown = event.value;
                                return (Array.isArray(batch) ? batch : [batch]).map((value) =>
                                    schema(codec.decodeValue(type.value.elementType, value))
                                );
                            },
                            catch: invalid,
                        })
                    ),
                    Stream.flattenIterable
                );
            })
        );
    const validateAction = Effect.fn("Foundry.validateAction")(function* (
        name: string,
        parameters: Record<string, unknown>
    ): Effect.fn.Return<ValidationReport, BackendError> {
        const invocation = yield* prepareFoundryActionInvocation({ ir: opts.ir, name, parameters, codec });
        const result = yield* Effect.tryPromise({
            try: (signal) =>
                Actions.applyWithOverrides(
                    withRequestSignal(opts.client, signal),
                    opts.client.ontologyRid,
                    toFoundryActionTypeName(name),
                    {
                        request: {
                            options: { mode: "VALIDATE_ONLY" },
                            parameters: invocation.parameters,
                        },
                        overrides: invocation.overrides,
                    },
                    { preview: true }
                ),
            catch: (cause) => foundryActionError("foundry.validateAction", cause, opts.ir, name, parameters),
        });
        const { validation } = yield* Schema.decodeUnknownEffect(ValidationResponse)(result).pipe(
            Effect.mapError(
                (cause) =>
                    new BackendError({
                        operation: "foundry.validateAction",
                        kind: "InvalidResponse",
                        retryable: false,
                        actionOutcome: "not-committed",
                        message: "Foundry returned an invalid validation response.",
                        cause: Redacted.make(cause),
                    })
            )
        );
        return certain(
            validation.result === "VALID"
                ? { kind: "ok" as const, value: undefined }
                : { kind: "err" as const, value: getFoundryValidationIssues(result, parameters) }
        );
    });
    const validateActionDraft = Effect.fn("Foundry.validateActionDraft")(function* (
        name: string,
        parameters: Record<string, unknown>,
        live: { knownParameters: readonly string[]; context?: Record<string, unknown> }
    ): Effect.fn.Return<ValidationReport, BackendError> {
        const action = opts.ir.actionTypes.find((candidate) => candidate.name === name);
        if (!action)
            return yield* new BackendError({
                operation: "foundry.validateActionDraft",
                kind: "InvalidRequest",
                message: "Unknown action type.",
                retryable: false,
            });
        const knownParameters = new Set([
            ...Object.entries(parameters).flatMap(([key, value]) => (value === undefined ? [] : [key])),
            ...live.knownParameters,
        ]);
        const missing = action.parameters.filter(
            (parameter) =>
                parameters[parameter.name] === undefined &&
                knownParameters.has(parameter.name) &&
                !unwrapType(resolveType(opts.ir, parameter.type)).isOptional
        );
        if (missing.length)
            return certain({
                kind: "err" as const,
                value: missing.map((parameter) => ({
                    message: "A value is required.",
                    path: [parameter.name],
                    code: "required",
                    category: "input" as const,
                    source: "parameter" as const,
                    messageSource: "standard" as const,
                })),
            });
        if (
            !action.parameters.some(
                (parameter) =>
                    parameters[parameter.name] === undefined && !knownParameters.has(parameter.name)
            )
        )
            return yield* validateAction(name, parameters);
        const value = live.context?.[FOUNDRY_CURRENT_USER_CONTEXT_FIELD];
        const userId = typeof value === "string" ? value : undefined;
        if (!userId) return uncertain();
        // Criteria compare Foundry's values (a date is "2026-11-20"), so compare the draft in that
        // form too. A value that cannot be encoded yet stays unknown.
        const encoded: Record<string, unknown> = {};
        const encodedKnown = new Set(knownParameters);
        for (const parameter of action.parameters) {
            const raw = parameters[parameter.name];
            if (raw === undefined) continue;
            try {
                encoded[parameter.name] = codec.encodeValue(parameter.type, raw);
            } catch {
                encodedKnown.delete(parameter.name);
            }
        }
        return yield* Effect.tryPromise({
            try: async (signal) =>
                validateFoundryActionDraftCriteria({
                    client: withRequestSignal(opts.client, signal),
                    criteria: await loadFoundrySubmissionCriteria({
                        client: withRequestSignal(opts.client, signal),
                        actionTypeName: name,
                        userId,
                    }),
                    userId,
                    parameters: encoded,
                    knownParameters: encodedKnown,
                }),
            catch: (cause) =>
                foundryActionError("foundry.validateActionDraft", cause, opts.ir, name, parameters),
        });
    });
    return yield* makeFoundryBackend({
        client: opts.client,
        ir: opts.ir,
        context,
        watch: opts.watch,
        maxOverfetchFactor: opts.maxOverfetchFactor,
        maxUnboundedRows: opts.maxUnboundedRows,
        encrypted: makeFoundryEncryptedValues(opts.client, opts.ir),
        users: opts.users && {
            objectType: opts.users.objectType,
            loadSubset: (query, signal, settings) =>
                opts.users!.loadSubset(opts.client, query, signal, settings),
        },
        submitAction: (invocation) =>
            submitAction(invocation.id, invocation.name, invocation.parameters, invocation.attachmentUploads),
        decodeObject: (objectType, value) => codec.decodeObject(objectType, value),
        decodeValue: (type, value) => codec.decodeValue(type, value),
        executeFunction: runFunction,
        streamFunction,
        attachments: {
            stage: (value, blob, settings) =>
                Effect.gen(function* () {
                    const target = settings?.target;
                    if (!target || getAttachmentProviderType(target) === "media")
                        return yield* new BackendError({
                            operation: "attachment.stage",
                            kind: "NotImplemented",
                            retryable: false,
                            message: "This attachment target must be uploaded during action execution.",
                        });
                    return (
                        (yield* materializeAttachment(value, blob, target, (cause) =>
                            classifyFoundryFailure("attachment.stage", cause)
                        )) ?? value
                    );
                }),
            read: (value, range) =>
                scopedByteSource(
                    Effect.gen(function* () {
                        if (range && !validByteRange(range))
                            return yield* new BackendError({
                                operation: "attachment.read",
                                kind: "InvalidRequest",
                                message: "Invalid byte range.",
                                retryable: false,
                            });
                        // Fetch resolves at headers; retain cancellation through body consumption.
                        const download = yield* Effect.acquireRelease(
                            Effect.sync(() => new AbortController()),
                            (controller) => Effect.sync(() => controller.abort())
                        );
                        return yield* getAttachmentContent(value, "attachment.read", download.signal, range);
                    })
                ),
            metadata: (value, settings) =>
                Effect.gen(function* () {
                    const meta = yield* getAttachmentMetadata(
                        value,
                        settings?.select ?? ["size", "type", "name"],
                        "attachment.metadata"
                    );
                    if (settings?.select || (meta.size !== undefined && meta.type !== undefined))
                        return {
                            size: meta.size,
                            type: meta.type,
                            name: meta.name,
                            dimensions: meta.dimensions ?? undefined,
                        };
                    // Fetch resolves at headers; retain cancellation through body consumption.
                    const download = yield* Effect.acquireRelease(
                        Effect.sync(() => new AbortController()),
                        (controller) => Effect.sync(() => controller.abort())
                    );
                    const blob = yield* getAttachmentContent(value, "attachment.read", download.signal);
                    const source = byteSource(blob);
                    const size =
                        source.size ??
                        (yield* byteChunks(source).pipe(
                            Stream.runFold(
                                () => 0,
                                (total, chunk) => total + chunk.length
                            ),
                            Effect.mapError(
                                (cause) =>
                                    new BackendError({
                                        operation: "attachment.metadata",
                                        kind: "Unavailable",
                                        message: "Attachment metadata is unavailable.",
                                        retryable: true,
                                        cause,
                                    })
                            )
                        ));
                    return {
                        size,
                        type: source.type,
                        name: meta.name,
                        dimensions: meta.dimensions ?? undefined,
                    };
                }).pipe(Effect.scoped),
        },
    }).pipe(
        Effect.map((native) => ({
            ...native,
            validateAction: (
                name: string,
                parameters: Record<string, unknown>,
                settings?: { readonly knownParameters?: readonly string[] }
            ) =>
                settings?.knownParameters
                    ? validateActionDraft(name, parameters, {
                          context,
                          knownParameters: settings.knownParameters,
                      })
                    : validateAction(name, parameters),
        }))
    );
});
