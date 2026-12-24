import { BackendError, type AttachmentUpload as CallUpload } from "@party-stack/ontology-backend";
import { protocolValueCodec } from "@party-stack/ontology-backend/protocol";
import { byteSource, byteChunks, type ByteInput, type ByteRange } from "@party-stack/ontology-storage/blobs";
import { Effect, Queue, Schema, Semaphore, Stream } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { RpcActivity } from "./rpcActivity.js";
import type { Scope } from "effect";
import type { Headers } from "effect/http/Headers";

export const attachmentChunkSize = 64 * 1024;
const Counter = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));
export const Attachment = Schema.Struct({
    id: Schema.NonEmptyString,
    type: Schema.optional(Schema.String),
    source: Schema.optional(
        Schema.Struct({
            objectType: Schema.String,
            primaryKey: Schema.Union([Schema.String, Schema.Number]),
            property: Schema.String,
        })
    ),
});
export const Target = Schema.Union([
    Schema.Struct({
        kind: Schema.Literal("objectProperty"),
        objectType: Schema.String,
        property: Schema.String,
    }),
    Schema.Struct({
        kind: Schema.Literal("actionParameter"),
        actionType: Schema.String,
        parameter: Schema.String,
    }),
    Schema.Struct({
        kind: Schema.Literal("functionParameter"),
        function: Schema.String,
        parameter: Schema.String,
    }),
]);
export const AttachmentUploadSchema = Schema.Struct({
    size: Schema.optional(Counter),
    type: Schema.String,
    name: Schema.optional(Schema.String),
    id: Schema.optional(Schema.NonEmptyString),
    target: Schema.optional(Target),
    eager: Schema.optional(Schema.Boolean),
});
export const maxFiles = 32;
export const UploadFiles = Schema.Array(
    Schema.Struct({
        attachment: Attachment,
        size: Schema.optional(Counter),
        type: Schema.String,
        name: Schema.optional(Schema.String),
    })
).check(Schema.isMinLength(1), Schema.isMaxLength(maxFiles));
export const uploadFiles = (uploads: readonly CallUpload[]) =>
    uploads.map(({ attachment, blob }) => {
        const { size, type, name } = byteSource(blob);
        return { attachment, size, type, name };
    });
export const FunctionRequest = protocolValueCodec(
    Schema.Struct({ name: Schema.NonEmptyString, parameters: Schema.Record(Schema.String, Schema.Unknown) })
);
export const FunctionPayload = Schema.Struct({ request: FunctionRequest, files: UploadFiles });
export const FunctionResult = protocolValueCodec(Schema.Unknown);
const Chunk = Schema.Struct({
    uploadId: Schema.NonEmptyString,
    sequence: Counter,
    bytes: Schema.Uint8ArrayFromBase64.check(Schema.isMaxLength(attachmentChunkSize)),
    end: Schema.Boolean,
});
const UploadEvent = Schema.Union([
    Schema.Struct({ kind: Schema.Literal("ready"), uploadId: Schema.NonEmptyString }),
    Schema.Struct({ kind: Schema.Literal("complete"), attachment: Attachment }),
]);
const DownloadEvent = Schema.Union([
    Schema.Struct({
        kind: Schema.Literal("metadata"),
        totalSize: Schema.optional(Counter),
        type: Schema.String,
        size: Schema.optional(Counter),
        name: Schema.optional(Schema.String),
    }),
    Schema.Struct({ kind: Schema.Literal("bytes"), bytes: Schema.Uint8ArrayFromBase64 }),
]);

/** RPC streams responses. Upload chunks use acknowledged calls beneath a scoped response stream. */
export const AttachmentTransferRpcs = RpcGroup.make(
    Rpc.make("CreateAttachment", {
        payload: AttachmentUploadSchema,
        success: UploadEvent,
        error: BackendError,
        stream: true,
    }).annotate(RpcActivity, "transfer"),
    Rpc.make("ExecuteFunctionWithUploads", {
        payload: FunctionPayload,
        success: Schema.Union([
            Schema.Struct({ kind: Schema.Literal("ready"), uploadId: Schema.NonEmptyString }),
            Schema.Struct({ kind: Schema.Literal("complete"), result: FunctionResult }),
        ]),
        error: BackendError,
        stream: true,
    }).annotate(RpcActivity, "transfer"),
    Rpc.make("WriteAttachmentChunk", { payload: Chunk, error: BackendError }),
    Rpc.make("ReadAttachment", {
        // A legacy reader must reject this shape instead of silently returning
        // the full body for a slice. Preserve the original full-read payload.
        payload: Schema.Union([
            Schema.Struct({
                attachment: Attachment,
                range: Schema.Struct({ offset: Schema.optional(Counter), length: Schema.optional(Counter) }),
            }),
            Attachment,
        ]),
        success: DownloadEvent,
        error: BackendError,
        stream: true,
    }).annotate(RpcActivity, "transfer")
);
export type AttachmentUpload = Schema.Schema.Type<typeof AttachmentUploadSchema>;
export type AttachmentValue = Schema.Schema.Type<typeof Attachment>;
type Frame = Pick<Schema.Schema.Type<typeof Chunk>, "bytes" | "end">;
const rejected = (message: string, operation = "attachment.transfer") =>
    new BackendError({
        operation,
        kind: "InvalidRequest",
        message,
        retryable: false,
    });

export interface AttachmentTransferPolicy<R = never> {
    /** For custom authentication, return the stable authenticated principal + form/revision scope. */
    uploadOwner?: (headers: Headers) => Effect.Effect<string, BackendError, R>;
    limits?: {
        maxBytes?: number;
        maxConcurrent?: number;
        maxPerOwner?: number;
        maxReservedBytes?: number;
        idleTimeoutMs?: number;
        maxDurationMs?: number;
    };
}

// The response stream owns the entry. A stream and its WriteAttachmentChunk
// calls can be authenticated by separate handlers for the same binding.
const activeUploads = Symbol("activeUploads");
export const makeUploadRegistry = <R>() =>
    new Map<
        string,
        {
            files: readonly AttachmentUpload[];
            index: number;
            authorize: (headers: Headers) => Effect.Effect<void, BackendError, R>;
            owner: string;
            clientId: number;
            reserved: number;
            queues: Queue.Queue<Frame, BackendError>[];
            gate: Semaphore.Semaphore;
            sequence: number;
            size: number;
        }
    >();
export const withUploadRegistry = <R>(
    policy: AttachmentTransferPolicy<R> | undefined,
    registry: ReturnType<typeof makeUploadRegistry<R>>
) => ({ ...policy, [activeUploads]: registry });

export const attachmentTransferHandlers = <R>(
    options: AttachmentTransferPolicy<R> & {
        readonly [activeUploads]?: ReturnType<typeof makeUploadRegistry<R>>;
        authorizeFunction(
            request: typeof FunctionRequest.Type,
            headers: Headers
        ): Effect.Effect<void, BackendError, R>;
        executeFunction(
            request: typeof FunctionRequest.Type,
            uploads: readonly CallUpload[]
        ): Effect.Effect<unknown, BackendError, R>;
        authorizeUpload(request: AttachmentUpload, headers: Headers): Effect.Effect<void, BackendError, R>;
        create(request: AttachmentUpload, blob: ByteInput): Effect.Effect<AttachmentValue, BackendError, R>;
        read(
            attachment: AttachmentValue,
            headers: Headers,
            range?: ByteRange
        ): Effect.Effect<ByteInput, BackendError, R | Scope.Scope>;
    }
) => {
    const uploads = options[activeUploads] ?? makeUploadRegistry<R>();
    const limits = {
        maxBytes: 1024 * 1024 * 1024,
        maxConcurrent: 8,
        maxPerOwner: 2,
        maxReservedBytes: 4 * 1024 * 1024 * 1024,
        idleTimeoutMs: 60_000,
        maxDurationMs: 30 * 60_000,
        ...options.limits,
    };
    for (const value of Object.values(limits))
        if (!Number.isSafeInteger(value) || value <= 0)
            throw new RangeError("Invalid attachment transfer limits.");
    const owner =
        options.uploadOwner ??
        // TODO(Effect 4.1): Digest can replace this bounded header hash. Keep the
        // resulting owner identity stable; crypto services need explicit layers.
        ((headers: Headers) =>
            Effect.tryPromise(async () => {
                const hash = await crypto.subtle.digest(
                    "SHA-256",
                    new TextEncoder().encode(
                        JSON.stringify([headers.authorization ?? "", headers.cookie ?? ""])
                    )
                );
                return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join(
                    ""
                );
            }).pipe(Effect.mapError(() => rejected("Cannot identify attachment transfer owner."))));
    const limited = () =>
        new BackendError({
            operation: "attachment.transfer",
            kind: "RateLimited",
            message: "Attachment transfer capacity is in use.",
            retryable: true,
        });
    // One reservation and sequence per call. Each end frame closes one file. A provider
    // can read the streams in wire order without staging them in a shared blob store.
    const transfer = <A>(
        files: readonly AttachmentUpload[],
        context: { headers: Headers; client: { id: number } },
        authorize: (headers: Headers) => Effect.Effect<void, BackendError, R>,
        consume: (sources: readonly ByteInput[]) => Effect.Effect<A, BackendError, R>
    ) =>
        Stream.unwrap(
            Effect.gen(function* () {
                yield* Effect.annotateCurrentSpan("activity", "transfer");
                yield* authorize(context.headers);
                if (files.some((file) => file.size !== undefined && file.size > limits.maxBytes))
                    return yield* rejected("Attachment exceeds the configured upload limit.");
                const principal = yield* owner(context.headers);
                const id = crypto.randomUUID();
                const queues = yield* Effect.forEach(files, () => Queue.bounded<Frame, BackendError>(1));
                const entry = {
                    files,
                    queues,
                    authorize,
                    owner: principal,
                    clientId: context.client.id,
                    reserved: files.reduce((sum, file) => sum + (file.size ?? limits.maxBytes), 0),
                    gate: yield* Semaphore.make(1),
                    index: 0,
                    sequence: 0,
                    size: 0,
                };
                yield* Effect.acquireRelease(
                    Effect.gen(function* () {
                        const active = [...uploads.values()];
                        if (
                            active.length >= limits.maxConcurrent ||
                            active.filter((item) => item.owner === principal).length >= limits.maxPerOwner ||
                            active.reduce((total, item) => total + item.reserved, entry.reserved) >
                                limits.maxReservedBytes
                        )
                            return yield* limited();
                        uploads.set(id, entry);
                    }),
                    () =>
                        Effect.sync(() => {
                            uploads.delete(id);
                            for (const queue of queues) Queue.shutdownUnsafe(queue);
                        })
                );
                let consumed = 0;
                const sources = files.map(({ size, type, name }, index) => ({
                    size,
                    type,
                    name,
                    stream: Stream.fromQueue(queues[index]!).pipe(
                        Stream.timeout(limits.idleTimeoutMs),
                        Stream.mapError((cause) =>
                            cause instanceof BackendError ? cause : rejected("Attachment transfer timed out.")
                        ),
                        Stream.takeUntil((frame) => frame.end),
                        Stream.map((frame) => frame.bytes),
                        Stream.onEnd(
                            Effect.sync(() => {
                                consumed++;
                            })
                        )
                    ),
                }));
                const complete = Effect.gen(function* () {
                    const value = yield* consume(sources);
                    if (consumed !== files.length)
                        return yield* rejected("Attachment writer returned before the upload finished.");
                    return value;
                }).pipe(
                    Effect.timeout(limits.maxDurationMs),
                    Effect.catchTag("TimeoutError", () =>
                        Effect.fail(
                            new BackendError({
                                operation: "attachment.transfer",
                                kind: "Unavailable",
                                message: "Attachment transfer deadline expired.",
                                retryable: true,
                            })
                        )
                    )
                );
                return Stream.concat(
                    Stream.succeed({ kind: "ready" as const, uploadId: id }),
                    Stream.fromEffect(complete)
                );
            })
        );
    return AttachmentTransferRpcs.toLayer({
        CreateAttachment: (request, context) =>
            transfer(
                [request],
                context,
                (headers) => options.authorizeUpload(request, headers),
                ([blob]) =>
                    options
                        .create(request, blob!)
                        .pipe(Effect.map((attachment) => ({ kind: "complete" as const, attachment })))
            ),
        ExecuteFunctionWithUploads: ({ request, files }, context) =>
            transfer(
                files,
                context,
                (headers) => options.authorizeFunction(request, headers),
                (sources) =>
                    options
                        .executeFunction(
                            request,
                            files.map(({ attachment }, index) => ({
                                attachment,
                                blob: sources[index]!,
                            }))
                        )
                        .pipe(Effect.map((result) => ({ kind: "complete" as const, result })))
            ),
        WriteAttachmentChunk: (request, context) =>
            Effect.gen(function* () {
                const transfer = uploads.get(request.uploadId);
                if (!transfer)
                    return yield* rejected(
                        "The attachment transfer has ended.",
                        "attachment.transfer.closed"
                    );
                if (
                    transfer.clientId !== context.client.id ||
                    transfer.owner !== (yield* owner(context.headers))
                )
                    return yield* new BackendError({
                        operation: "attachment.transfer",
                        kind: "Forbidden",
                        message: "Attachment transfer is unavailable.",
                        retryable: false,
                    });
                yield* transfer.gate.withPermits(1)(
                    Effect.gen(function* () {
                        const file = transfer.files[transfer.index];
                        const queue = transfer.queues[transfer.index];
                        if (!file || !queue)
                            return yield* rejected(
                                "The attachment transfer has ended.",
                                "attachment.transfer.closed"
                            );
                        const size = transfer.size + request.bytes.length;
                        if (
                            request.sequence !== transfer.sequence ||
                            size > limits.maxBytes ||
                            (file.size !== undefined &&
                                (size > file.size || (request.end && size !== file.size)))
                        ) {
                            const error = rejected("Invalid attachment chunk sequence or size.");
                            yield* Queue.fail(queue, error);
                            return yield* error;
                        }
                        if (request.end && transfer.index === transfer.files.length - 1)
                            yield* transfer
                                .authorize(context.headers)
                                .pipe(Effect.tapError((error) => Queue.fail(queue, error)));
                        transfer.sequence++;
                        transfer.size = request.end ? 0 : size;
                        if (request.end) transfer.index++;
                        if (!(yield* Queue.offer(queue, { bytes: request.bytes, end: request.end })))
                            return yield* rejected(
                                "The attachment transfer has ended.",
                                "attachment.transfer.closed"
                            );
                    })
                );
            }),
        ReadAttachment: (request, context) =>
            Stream.unwrap(
                Effect.gen(function* () {
                    yield* Effect.annotateCurrentSpan("activity", "transfer");
                    const { attachment, range } =
                        "attachment" in request ? request : { attachment: request, range: undefined };
                    const blob = byteSource(yield* options.read(attachment, context.headers, range));
                    const metadata = {
                        kind: "metadata" as const,
                        totalSize: blob.totalSize,
                        type: blob.type,
                        size: blob.size,
                        name: blob.name,
                    };
                    const bytes = byteChunks(blob).pipe(
                        Stream.mapError((cause) =>
                            cause instanceof BackendError
                                ? cause
                                : new BackendError({
                                      operation: "attachment.read",
                                      kind: "Unavailable",
                                      message: "Attachment stream failed.",
                                      retryable: true,
                                      cause,
                                  })
                        ),
                        Stream.map((bytes) => ({ kind: "bytes" as const, bytes }))
                    );
                    return Stream.concat(Stream.succeed(metadata), bytes);
                })
            ),
    });
};

export function* splitAttachmentChunk(bytes: Uint8Array) {
    for (let offset = 0; offset < bytes.length; offset += attachmentChunkSize)
        yield bytes.subarray(offset, offset + attachmentChunkSize);
}
