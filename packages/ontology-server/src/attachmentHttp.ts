import {
    ActionReceiptSchema,
    BackendError,
    backendErrorStatus,
    classifyBackendFailure,
    projectBackendError,
    type ActionRequest,
    type AttachmentUpload,
    type OntologyBackendService,
} from "@party-stack/ontology-backend";
import { ActionRequestSchema, protocolValueCodec } from "@party-stack/ontology-backend/protocol";
import { resolveActionUploads } from "@party-stack/ontology-replica/attachments";
import {
    attachmentByteSource,
    byteChunks,
    byteSource,
    readableByteSource,
    type ByteInput,
    type ByteSource,
} from "@party-stack/ontology-storage/blobs";
import { Cause, Context, Deferred, Effect, Fiber, Queue, Schema, Stream } from "effect";
import { Headers, HttpClient, HttpClientRequest, Multipart } from "effect/http";
import {
    Attachment,
    AttachmentUploadSchema,
    FunctionPayload,
    FunctionResult,
    UploadFiles,
    maxFiles,
    uploadFiles,
} from "./attachmentTransfers.js";
import { withExpectedBinding } from "./bindingFence.js";
import { errorContext } from "./errorProjection.js";
import {
    executeUploadedFunction,
    ontologyAttachmentHandlers,
    type OntologyOperationOptions,
} from "./operations.js";
import type { ProtocolAttachments } from "./operations.js";
import type { Scope } from "effect";

const uploadParameter = "attachment-upload";
const actionParameter = "action-upload";
const functionParameter = "function-upload";
const maxMetadataBytes = 256 * 1024;
const ActionPayload = Schema.Struct({
    request: protocolValueCodec(ActionRequestSchema),
    files: UploadFiles,
});
const decodePayload = Effect.fnUntraced(function* (text: string, isFunction: boolean) {
    if (isFunction) {
        const data = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(FunctionPayload))(text);
        return { operation: "ExecuteFunction" as const, ...data };
    }
    const data = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ActionPayload))(text);
    return { operation: "ApplyAction" as const, ...data };
});
const invalid = (message: string) =>
    new BackendError({
        operation: "attachment.http",
        kind: "InvalidRequest",
        message,
        retryable: false,
        actionOutcome: "not-committed",
    });
const failure = (cause: unknown) =>
    cause instanceof BackendError ? cause : classifyBackendFailure("attachment.http", cause);
const status = (kind: BackendError["kind"]) => backendErrorStatus({ kind });
export const isAttachmentHttpRequest = (request: Request) => {
    const url = new URL(request.url);
    return (
        url.searchParams.has(uploadParameter) ||
        url.searchParams.has(actionParameter) ||
        url.searchParams.has(functionParameter)
    );
};

/** Byte bodies stay on one HTTP request. No upload registry or cross-request affinity is required. */
export const makeAttachmentHttpHandler = Effect.fnUntraced(function* <R>(
    options: OntologyOperationOptions<R>
) {
    const authorize = withExpectedBinding(options);
    const captured = yield* Effect.context<R>();
    const scope = yield* Effect.scope;
    const handlers = ontologyAttachmentHandlers(options, authorize);
    const maxBytes = options.attachmentTransfers?.limits?.maxBytes ?? 1024 * 1024 * 1024;
    const maxTotal = options.attachmentTransfers?.limits?.maxReservedBytes ?? 4 * 1024 * 1024 * 1024;
    const idle = options.attachmentTransfers?.limits?.idleTimeoutMs ?? 60_000;
    const duration = options.attachmentTransfers?.limits?.maxDurationMs ?? 30 * 60_000;
    const authorizeUpload = (metadata: typeof AttachmentUploadSchema.Type, headers: Headers.Headers) =>
        authorize({ operation: "CreateAttachment", ...metadata }, headers);
    const checked = (input: ByteInput, complete: Effect.Effect<void, BackendError, R>): ByteSource => {
        const source = byteSource(input);
        let size = 0;
        return {
            ...source,
            stream: Stream.concat(
                byteChunks(source).pipe(
                    Stream.timeout(idle),
                    Stream.mapEffect((chunk) =>
                        Effect.gen(function* () {
                            size += chunk.length;
                            if (size > maxBytes || (source.size !== undefined && size > source.size))
                                return yield* invalid("Attachment exceeds its size limit.");
                            return chunk;
                        })
                    )
                ),
                Stream.fromEffect(
                    Effect.gen(function* () {
                        if (source.size !== undefined && size !== source.size)
                            return yield* invalid("Incomplete attachment upload.");
                        yield* complete;
                    })
                ).pipe(Stream.drain)
            ).pipe(Stream.provideContext(captured)),
        };
    };
    const raw = Effect.fnUntraced(function* (request: Request, action: { name?: string }) {
        if (request.method !== "POST") return yield* invalid("Uploads require POST.");
        const headers = Headers.fromInput(request.headers);
        const url = new URL(request.url);
        if (url.searchParams.has(uploadParameter)) {
            const metadataText = url.searchParams.get(uploadParameter)!;
            if (metadataText.length > 16_384) return yield* invalid("Upload metadata is too large.");
            const metadata = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(AttachmentUploadSchema))(
                metadataText
            ).pipe(Effect.mapError(() => invalid("Invalid upload metadata.")));
            if (metadata.size !== undefined && metadata.size > maxBytes)
                return yield* invalid("Attachment exceeds its size limit.");
            yield* authorizeUpload(metadata, headers);
            const source = checked(
                readableByteSource(request.body ?? new Blob([]).stream(), metadata),
                authorizeUpload(metadata, headers)
            );
            const attachment = yield* handlers.create(metadata, source);
            return Response.json(Schema.encodeSync(Attachment)(attachment));
        }
        const backend = options.backend;
        const ir = options.ir ?? options.replica?.ir;
        const isFunction = url.searchParams.has(functionParameter);
        if (!backend || !ir)
            return yield* new BackendError({
                operation: isFunction ? "executeFunction" : "applyAction",
                kind: "NotImplemented",
                message: "Multipart calls require a native backend and its ontology definition.",
                retryable: false,
            });
        const requestContext = yield* Effect.context<R | Scope.Scope>();
        const result = yield* Deferred.make<Response, BackendError>();
        let payload: Effect.Success<ReturnType<typeof decodePayload>> | undefined;
        const check = (call: NonNullable<typeof payload>) =>
            call.operation === "ExecuteFunction"
                ? authorize({ operation: call.operation, ...call.request }, headers)
                : authorize({ operation: call.operation, invocation: call.request }, headers);
        let queues: Queue.Queue<Uint8Array, BackendError | Cause.Done>[] = [];
        let consumed = 0;
        let nextFile = 0;
        let total = 0;
        const parse = Stream.fromReadableStream({
            evaluate: () => request.body ?? new Blob([]).stream(),
            onError: failure,
        }).pipe(
            Stream.pipeThroughChannel(Multipart.makeChannel(headers)),
            Stream.mapError((cause) =>
                cause instanceof BackendError ? cause : invalid("Invalid multipart body.")
            )
        );
        const producer = Effect.gen(function* () {
            yield* Stream.runForEach(parse, (part) =>
                Effect.gen(function* () {
                    if (part._tag === "Field") {
                        if (payload || part.key !== "payload")
                            return yield* invalid("Expected one payload before files.");
                        const call = yield* decodePayload(part.value, isFunction).pipe(
                            Effect.mapError(() => invalid("Invalid multipart payload."))
                        );
                        payload = call;
                        if (call.operation === "ApplyAction") action.name = call.request.name;
                        yield* check(call);
                        queues = yield* Effect.forEach(call.files, () =>
                            Queue.bounded<Uint8Array, BackendError | Cause.Done>(1)
                        );
                        yield* Effect.addFinalizer(() =>
                            Effect.forEach(queues, Queue.shutdown, { discard: true })
                        );
                        const uploads = call.files.map((file, index) => ({
                            attachment: file.attachment,
                            blob: checked(
                                {
                                    size: file.size,
                                    type: file.type,
                                    name: file.name,
                                    stream: Stream.fromQueue(queues[index]!),
                                },
                                Effect.sync(() => {
                                    consumed++;
                                })
                            ),
                        }));
                        const dispatch = Effect.gen(function* () {
                            if (call.operation === "ExecuteFunction") {
                                const value = yield* executeUploadedFunction(options, call.request, uploads);
                                return Response.json(Schema.encodeSync(FunctionResult)(value));
                            }
                            const attachmentUploads = yield* resolveActionUploads(
                                ir,
                                call.request.name,
                                call.request.parameters,
                                uploads
                            );
                            const receipt = yield* backend.applyAction({
                                ...call.request,
                                attachmentUploads,
                            });
                            return Response.json(Schema.encodeSync(ActionReceiptSchema)(receipt));
                        });
                        yield* Effect.forkScoped(
                            dispatch.pipe(
                                Effect.exit,
                                Effect.flatMap((exit) => Deferred.done(result, exit))
                            )
                        );
                        return;
                    }
                    if (!payload || nextFile >= queues.length || part.key !== `file-${nextFile}`)
                        return yield* invalid("Unexpected multipart attachment part.");
                    const index = nextFile++;
                    yield* Stream.runForEach(
                        byteChunks({ type: part.contentType, stream: part.content }),
                        (bytes) =>
                            Effect.gen(function* () {
                                total += bytes.length;
                                if (total > maxTotal)
                                    return yield* invalid("Attachments exceed the total byte limit.");
                                if (!(yield* Queue.offer(queues[index]!, bytes)))
                                    return yield* invalid("The upload has ended.");
                            })
                    );
                    // Withhold the final EOF until the entire multipart body and final authorization pass.
                    // Providers cannot dispatch the call while an extra/malformed trailing part remains.
                    if (index < queues.length - 1) yield* Queue.end(queues[index]!);
                })
            );
            if (!payload || nextFile !== queues.length) return yield* invalid("Incomplete attachment list.");
            yield* check(payload);
            yield* Queue.end(queues.at(-1)!);
        }).pipe(
            Effect.provideContext(
                Context.merge(
                    requestContext,
                    Multipart.limitsServices({
                        maxParts: maxFiles + 1,
                        maxFieldSize: maxMetadataBytes,
                        maxFileSize: maxBytes,
                        maxTotalSize: maxTotal + maxMetadataBytes + maxFiles * 1024,
                    })
                )
            ),
            // A parser/authorization defect must wake the request too, rather than
            // leaving it waiting on a result that only the failed producer can supply.
            Effect.onError((cause) => Deferred.failCause(result, Cause.map(cause, failure)))
        );
        const pump = yield* Effect.forkScoped(producer);
        const response = yield* Deferred.await(result);
        if (consumed !== queues.length)
            return yield* invalid("The provider returned before reading the uploads.");
        yield* Fiber.join(pump);
        return response;
    });
    return (request: Request) => {
        const action: { name?: string } = {};
        return Effect.runPromiseWith(captured)(
            Effect.acquireUseRelease(
                Effect.forkIn(
                    Effect.scoped(raw(request, action)).pipe(
                        Effect.timeout(duration),
                        Effect.mapError(failure),
                        Effect.catchDefect(() =>
                            Effect.fail(
                                new BackendError({
                                    operation: "attachment.http",
                                    kind: "Internal",
                                    message: "Upload could not be completed.",
                                    retryable: false,
                                    actionOutcome: "unknown",
                                })
                            )
                        )
                    ),
                    scope
                ),
                Fiber.join,
                Fiber.interrupt
            ).pipe(
                Effect.catch((error) =>
                    Effect.sync(() => {
                        const projected = projectBackendError(
                            error,
                            options.errors,
                            errorContext(options, action.name)
                        );
                        return Response.json(Schema.encodeSync(BackendError)(projected), {
                            status: status(projected.kind),
                        });
                    }).pipe(
                        Effect.catchDefect(() =>
                            Effect.succeed(
                                Response.json(
                                    Schema.encodeSync(BackendError)(
                                        new BackendError({
                                            operation: "attachment.http",
                                            kind: "Internal",
                                            message: "The operation could not be completed.",
                                            retryable: false,
                                            actionOutcome: "unknown",
                                        })
                                    ),
                                    { status: 500 }
                                )
                            )
                        )
                    )
                )
            ),
            { signal: request.signal }
        );
    };
});

/** The HTTP transport shares its configured Effect HttpClient (credentials, tracing, cancellation). */
export const makeHttpAttachmentClient = Effect.fnUntraced(function* (url: string): Effect.fn.Return<
    {
        readonly create: ProtocolAttachments["create"];
        readonly executeFunction: OntologyBackendService["executeFunction"];
        readonly applyAction: (
            request: ActionRequest
        ) => Effect.Effect<import("@party-stack/ontology-backend").ActionReceipt, BackendError>;
    },
    never,
    HttpClient.HttpClient | Scope.Scope
> {
    const http = yield* HttpClient.HttpClient;
    const execute = Effect.fnUntraced(function* <A, I>(
        request: HttpClientRequest.HttpClientRequest,
        schema: Schema.Codec<A, I>
    ) {
        const response = yield* http.execute(request).pipe(Effect.mapError(failure));
        const data = yield* response.json.pipe(Effect.mapError(failure));
        if (response.status < 200 || response.status >= 300) {
            const error = yield* Schema.decodeUnknownEffect(BackendError)(data).pipe(
                Effect.mapError(failure)
            );
            return yield* error;
        }
        return yield* Schema.decodeUnknownEffect(schema)(data).pipe(Effect.mapError(failure));
    });
    const create: ProtocolAttachments["create"] = (input, options) =>
        Effect.gen(function* () {
            const source = attachmentByteSource(input);
            const request = HttpClientRequest.post(url).pipe(
                HttpClientRequest.setUrlParam(
                    uploadParameter,
                    JSON.stringify({ size: source.size, type: source.type, name: source.name, ...options })
                ),
                HttpClientRequest.bodyStream(byteChunks(source), {
                    contentType: "application/octet-stream",
                    contentLength: source.size,
                })
            );
            return { attachment: yield* execute(request, Attachment) };
        });
    const multipart = Effect.fnUntraced(function* <A, I>(
        parameter: string,
        uploads: readonly AttachmentUpload[],
        encodePayload: (files: typeof UploadFiles.Type) => unknown,
        response: Schema.Codec<A, I>
    ) {
        const payload = yield* Effect.try({
            try: () => JSON.stringify(encodePayload(uploadFiles(uploads))),
            catch: () => invalid("Invalid upload metadata."),
        });
        if (new TextEncoder().encode(payload).length > maxMetadataBytes)
            return yield* invalid("Upload metadata is too large.");
        const boundary = `party-${crypto.randomUUID()}`;
        const encode = (text: string) => new TextEncoder().encode(text);
        const content = Stream.concat(
            Stream.succeed(
                encode(
                    `--${boundary}\r\nContent-Disposition: form-data; name="payload"\r\nContent-Type: application/json\r\n\r\n${payload}\r\n`
                )
            ),
            Stream.concat(
                Stream.fromIterable(
                    uploads.map((upload, index) => ({ upload, index })),
                    { chunkSize: 1 }
                ).pipe(
                    Stream.flatMap(({ upload, index }) =>
                        Stream.concat(
                            Stream.succeed(
                                encode(
                                    `--${boundary}\r\nContent-Disposition: form-data; name="file-${index}"; filename="attachment.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`
                                )
                            ),
                            Stream.concat(byteChunks(upload.blob), Stream.succeed(encode("\r\n")))
                        )
                    )
                ),
                Stream.succeed(encode(`--${boundary}--\r\n`))
            )
        );
        return yield* execute(
            HttpClientRequest.post(url).pipe(
                HttpClientRequest.setUrlParam(parameter, "1"),
                HttpClientRequest.bodyStream(content, {
                    contentType: `multipart/form-data; boundary=${boundary}`,
                })
            ),
            response
        );
    });
    return {
        create,
        applyAction: (request) =>
            multipart(
                actionParameter,
                request.attachmentUploads ?? [],
                (files) => Schema.encodeSync(ActionPayload)({ request, files }),
                ActionReceiptSchema
            ),
        executeFunction: (name, parameters, uploads) =>
            multipart(
                functionParameter,
                uploads ?? [],
                (files) => Schema.encodeSync(FunctionPayload)({ request: { name, parameters }, files }),
                FunctionResult
            ),
    };
});
