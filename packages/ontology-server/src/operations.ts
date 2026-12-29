import {
    BackendError,
    classifyBackendFailure,
    BackendSnapshotSchema,
    BackendChangePageSchema,
    ValidationReportSchema,
    ActionReceiptSchema,
    EncryptRequestSchema,
    type BackendEncryptedValues,
    protectEncryption,
    EncryptedValueSchema,
    DecryptedValueSchema,
    encryptedPropertyCodec,
} from "@party-stack/ontology-backend";
import { ActionRequestSchema, protocolValueCodec } from "@party-stack/ontology-backend/protocol";
import { planQueryWatch } from "@party-stack/ontology-backend/query";
import { ObjectSubsetSchema } from "@party-stack/ontology-backend/subset";
import { ReplicaStatusSchema, makeReplicaMonitor } from "@party-stack/ontology-replica";
import { resolveFunctionUploads } from "@party-stack/ontology-replica/attachments";
import { QueryDocumentSchema } from "@party-stack/ontology-spec/effect";
import { getTargetValueType } from "@party-stack/ontology-spec/utils";
import { withObjectSources } from "@party-stack/ontology-storage";
import {
    attachmentByteSource,
    byteChunks,
    collectByteBlob,
    scopedByteSource,
    type ByteSource,
    type ByteRange,
} from "@party-stack/ontology-storage/blobs";
import { Deferred, Effect, Exit, Option, Queue, Schema, Sink, Stream, Fiber, Scope, Layer } from "effect";
import { Rpc, RpcGroup, RpcClient } from "effect/rpc";
import {
    Attachment,
    Target,
    FunctionRequest,
    FunctionResult,
    uploadFiles,
    AttachmentTransferRpcs,
    attachmentTransferHandlers,
    splitAttachmentChunk,
} from "./attachmentTransfers.js";
import { projectValidationReport, type ErrorProjectionOptions } from "./errorProjection.js";
import type { AttachmentTransferPolicy } from "./attachmentTransfers.js";
import type { ReplicaService } from "@party-stack/ontology-replica";
import type { AttachmentCreateOptions } from "@party-stack/ontology-replica";
import type { ObjectSubset } from "@party-stack/ontology-spec/query/ir";
import type { attachment } from "@party-stack/ontology-spec/values";
import type { ByteInput, ReadableByteInput } from "@party-stack/ontology-storage/blobs";
import type { TraceStore, TraceRecord } from "@party-stack/runtime/tracing";
import type { Headers } from "effect/http/Headers";
const Validation = ValidationReportSchema;
const Trace = Schema.Struct({
    id: Schema.String,
    traceId: Schema.String,
    parentId: Schema.optional(Schema.String),
    name: Schema.String,
    startedAt: Schema.Number,
    durationMs: Schema.Number,
    outcome: Schema.Literals(["running", "success", "failure", "interrupted"]),
    error: Schema.optional(
        Schema.Struct({ kind: Schema.Literals(["Error", "Defect"]), message: Schema.String })
    ),
    events: Schema.optional(
        Schema.Array(
            Schema.Struct({
                name: Schema.String,
                at: Schema.Number,
                attributes: Schema.Record(
                    Schema.String,
                    Schema.Union([Schema.String, Schema.Number, Schema.Boolean])
                ),
            })
        )
    ),
    eventCount: Schema.optional(Schema.Number),
    attributes: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean])),
});
const Parameters = Schema.Record(Schema.String, Schema.Unknown);
const Metadata = Schema.Struct({
    size: Schema.optional(Schema.Number),
    type: Schema.optional(Schema.String),
    name: Schema.optional(Schema.String),
    dimensions: Schema.optional(Schema.Struct({ width: Schema.Number, height: Schema.Number })),
});

/** Explicit helper operations alongside replica transfer. These do not bypass row replication. */
const HelperRpcs = RpcGroup.make(
    Rpc.make("Query", {
        payload: Schema.Union([
            Schema.Struct({
                document: protocolValueCodec(QueryDocumentSchema),
                inputs: Schema.optional(protocolValueCodec(Parameters)),
            }),
            Schema.Struct({
                selection: protocolValueCodec(ObjectSubsetSchema),
            }),
        ]),
        success: protocolValueCodec(
            Schema.Union([
                Schema.Struct({ value: Parameters }),
                Schema.Struct({ snapshot: BackendSnapshotSchema }),
            ])
        ),
        error: BackendError,
    }),
    Rpc.make("WatchChanges", { success: Schema.Literal("invalidate"), error: BackendError, stream: true }),
    Rpc.make("Watch", {
        payload: protocolValueCodec(QueryDocumentSchema),
        success: Schema.Literals(["reset", "invalidate"]),
        error: BackendError,
        stream: true,
    }),
    Rpc.make("PullChanges", {
        payload: Schema.Struct({
            cursor: Schema.optional(Schema.String),
            limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 }))),
        }),
        success: protocolValueCodec(BackendChangePageSchema),
        error: BackendError,
    }),
    Rpc.make("ApplyAction", {
        payload: protocolValueCodec(ActionRequestSchema),
        success: ActionReceiptSchema,
        error: BackendError,
    }),
    Rpc.make("Encrypt", {
        payload: protocolValueCodec(EncryptRequestSchema),
        success: EncryptedValueSchema,
        error: BackendError,
    }),
    Rpc.make("Decrypt", {
        payload: Schema.Struct({ value: EncryptedValueSchema, cache: Schema.optional(Schema.Boolean) }),
        success: protocolValueCodec(DecryptedValueSchema),
        error: BackendError,
    }),
    Rpc.make("ExecuteFunction", {
        payload: FunctionRequest,
        success: FunctionResult,
        error: BackendError,
    }),
    Rpc.make("StreamFunction", {
        payload: FunctionRequest,
        success: FunctionResult,
        error: BackendError,
        stream: true,
    }),
    Rpc.make("ResolveActionParameters", {
        payload: protocolValueCodec(Schema.Struct({ name: Schema.NonEmptyString, parameters: Parameters })),
        success: protocolValueCodec(Parameters),
        error: BackendError,
    }),
    Rpc.make("ValidateAction", {
        payload: protocolValueCodec(
            Schema.Struct({
                name: Schema.NonEmptyString,
                parameters: Parameters,
                knownParameters: Schema.optional(Schema.Array(Schema.String)),
            })
        ),
        success: protocolValueCodec(Validation),
        error: BackendError,
    }),
    Rpc.make("AttachmentMetadata", {
        payload: Schema.Struct({
            attachment: Attachment,
            select: Schema.optional(Schema.Array(Schema.Literals(["size", "type", "name", "dimensions"]))),
        }),
        success: Metadata,
        error: BackendError,
    }),
    Rpc.make("ReplicaStatus", {
        success: protocolValueCodec(ReplicaStatusSchema),
        error: BackendError,
        stream: true,
    }),
    Rpc.make("Traces", { success: Schema.Array(Trace), error: BackendError, stream: true }),
    Rpc.make("DeleteLocalData", { error: BackendError }),
    Rpc.make("ReleaseOwner", { error: BackendError })
);
export const OntologyOperationRpcs = HelperRpcs.merge(AttachmentTransferRpcs);
export type OntologyOperationRequest =
    | {
          readonly operation: "Query";
          readonly document: import("@party-stack/ontology-spec").QueryDocument;
          readonly inputs?: Record<string, unknown>;
      }
    | { readonly operation: "WatchChanges" }
    | { readonly operation: "PullChanges"; readonly cursor?: string; readonly limit?: number }
    | {
          readonly operation: "Query";
          readonly selection: ObjectSubset;
      }
    | { readonly operation: "Watch"; readonly document: import("@party-stack/ontology-spec").QueryDocument }
    | {
          readonly operation: "ApplyAction";
          readonly invocation: import("@party-stack/ontology-backend").ActionRequest;
      }
    | {
          readonly operation: "Encrypt";
          readonly actionType: string;
          readonly parameter: string;
      }
    | {
          readonly operation: "Decrypt";
          readonly value: import("@party-stack/ontology-spec/values").Encrypted;
          readonly cache?: boolean;
      }
    | {
          readonly operation: "ExecuteFunction" | "ValidateAction" | "ResolveActionParameters";
          readonly name: string;
          readonly parameters: Record<string, unknown>;
          readonly knownParameters?: readonly string[];
      }
    | {
          readonly operation: "CreateAttachment";
          readonly id?: string;
          readonly target?: Schema.Schema.Type<typeof Target>;
          readonly type: string;
          readonly size?: number;
      }
    | {
          readonly operation: "ReadAttachment" | "AttachmentMetadata";
          readonly attachment: Schema.Schema.Type<typeof Attachment>;
          readonly select?: readonly string[];
      }
    | {
          readonly operation: "ControlOutbox";
          readonly id: string;
          readonly command: "remove" | "retry" | "edit";
          readonly invocation?: Schema.Schema.Type<typeof ActionRequestSchema>;
      }
    /** Reads and writes of the endpoint's system ontology (the `system` resource): its replica's
     * downloads and status. */
    | {
          readonly operation: "System";
          /** Only selected pending actions and settlement in a private child session. */ readonly selection?: "client";
      }
    | { readonly operation: "ReplicaStatus" | "Traces" | "DeleteLocalData" | "ReleaseOwner" };

const failure = (cause: unknown) => classifyBackendFailure("ontology.operations", cause);
const decryptFailure = (cause: unknown) =>
    new BackendError({
        operation: "decrypt",
        kind: cause instanceof BackendError ? cause.kind : "Unavailable",
        retryable: cause instanceof BackendError ? cause.retryable : true,
        message: "Decryption failed.",
    });
const missing = (name: string) =>
    new BackendError({
        operation: name,
        kind: "NotImplemented",
        message: `Ontology operation ${name} is unavailable.`,
        retryable: false,
    });

export type OntologyOperationOptions<R = never> = ErrorProjectionOptions & {
    readonly attachmentTransfers?: AttachmentTransferPolicy<R>;
    readonly replica?: ReplicaService;
    readonly traces?: TraceStore;
    readonly backend?: import("@party-stack/ontology-backend").OntologyBackendService;
    readonly ready?: Effect.Effect<void, BackendError, R>;
    readonly deleteLocalData?: Effect.Effect<void, BackendError, R>;
    readonly releaseOwner?: Effect.Effect<void, BackendError, R>;
    readonly authorize: (
        request: OntologyOperationRequest,
        headers: Headers
    ) => Effect.Effect<void, BackendError, R>;
};

/** Shared storage/application operation; transports supply framing and authorization. */
export const ontologyAttachmentHandlers = <R>(
    options: OntologyOperationOptions<R>,
    authorize: OntologyOperationOptions<R>["authorize"] = options.authorize
) => ({
    create: (
        request: import("./attachmentTransfers.js").AttachmentUpload,
        blob: import("@party-stack/ontology-storage/blobs").ByteInput
    ) =>
        Effect.gen(function* () {
            yield* options.ready ?? Effect.void;
            if (options.backend) {
                if (!options.backend.attachments?.stage) return yield* missing("CreateAttachment");
                const ir = options.ir ?? options.replica?.ir;
                const type =
                    request.target && ir
                        ? yield* Effect.try({
                              try: () => getTargetValueType(ir, request.target!),
                              catch: () =>
                                  new BackendError({
                                      operation: "attachment.stage",
                                      kind: "InvalidRequest",
                                      message: "Invalid attachment target.",
                                      retryable: false,
                                  }),
                          })
                        : undefined;
                if (type && type.kind !== "attachment")
                    return yield* new BackendError({
                        operation: "attachment.stage",
                        kind: "InvalidRequest",
                        message: "Target is not an attachment.",
                        retryable: false,
                    });
                return yield* options.backend.attachments.stage(
                    { id: request.id ?? crypto.randomUUID(), type: request.type },
                    blob,
                    { target: type?.kind === "attachment" ? type.value : undefined }
                );
            }
            if (!options.replica) return yield* missing("CreateAttachment");
            const created = yield* options.replica.attachments.create(blob, request);
            if (created.isMaterialized) yield* created.isMaterialized;
            return created.attachment;
        }),
    read: (
        attachment: import("./attachmentTransfers.js").AttachmentValue,
        headers: Headers,
        range?: ByteRange
    ) =>
        Effect.gen(function* () {
            yield* authorize({ operation: "ReadAttachment", attachment }, headers);
            yield* options.ready ?? Effect.void;
            if (options.backend) {
                if (!options.backend.attachments?.read) return yield* missing("ReadAttachment");
                return yield* options.backend.attachments.read(attachment, range);
            }
            if (!options.replica) return yield* missing("ReadAttachment");
            return yield* options.replica.attachments.open(attachment, { range });
        }),
});

/** Resolve targets using the served definition, never metadata asserted by the caller. */
export const executeUploadedFunction = Effect.fnUntraced(function* <R>(
    options: OntologyOperationOptions<R>,
    request: typeof FunctionRequest.Type,
    uploads: readonly import("@party-stack/ontology-backend").AttachmentUpload[]
) {
    yield* options.ready ?? Effect.void;
    const ir = options.ir ?? options.replica?.ir;
    if (!ir || !options.backend) return yield* missing("ExecuteFunction");
    const resolved = yield* resolveFunctionUploads(ir, request.name, request.parameters, uploads);
    return yield* options.backend.executeFunction(request.name, request.parameters, resolved);
});

export const ontologyOperationHandlers = <R>(
    options: OntologyOperationOptions<R>,
    authorize: OntologyOperationOptions<R>["authorize"] = options.authorize
) => {
    return HelperRpcs.toLayer({
        Query: (request, context) =>
            Effect.gen(function* () {
                yield* authorize({ operation: "Query", ...request }, context.headers);
                yield* options.ready ?? Effect.void;
                if (!options.backend) return yield* missing("Query");
                if ("document" in request)
                    return {
                        value: yield* options.backend.query(request.document, {
                            inputs: request.inputs,
                        }),
                    };
                const subset = request.selection;
                const snapshot = yield* options.backend.query(subset);
                const ir = options.ir ?? options.replica?.ir;
                const objectType = ir?.objectTypes.find(
                    (type) => type.name === subset.from.source.objectType
                );
                return {
                    snapshot:
                        !ir || !objectType
                            ? snapshot
                            : {
                                  ...snapshot,
                                  rows: snapshot.rows.map((row) => ({
                                      ...row,
                                      value: withObjectSources({
                                          ir,
                                          objectType,
                                          object: row.value,
                                          key: row.key,
                                      }),
                                  })),
                              },
                };
            }),
        WatchChanges: (_, context) =>
            Stream.unwrap(
                Effect.gen(function* () {
                    yield* authorize({ operation: "WatchChanges" }, context.headers);
                    yield* options.ready ?? Effect.void;
                    if (!options.backend?.changes?.watch) return yield* missing("WatchChanges");
                    return Stream.concat(
                        Stream.make("invalidate" as const),
                        (yield* options.backend.changes.watch).pipe(Stream.map(() => "invalidate" as const))
                    );
                })
            ),
        Watch: (document, context) =>
            Stream.unwrap(
                Effect.gen(function* () {
                    yield* authorize({ operation: "Watch", document }, context.headers);
                    yield* options.ready ?? Effect.void;
                    if (!options.backend) return yield* missing("Watch");
                    const registration = planQueryWatch(
                        options.ir ?? options.replica?.ir,
                        document,
                        options.backend
                    );
                    if (!registration) return yield* missing("Watch");
                    const changes = yield* registration;
                    // Opening a watch is a repair boundary, not an observed change.
                    // A replica with another maintained covering watch can reuse its proof.
                    return Stream.concat(
                        Stream.make("reset" as const),
                        changes.pipe(
                            Stream.map((event) =>
                                event === "reset" ? ("reset" as const) : ("invalidate" as const)
                            )
                        )
                    );
                })
            ),
        PullChanges: (request, context) =>
            Effect.gen(function* () {
                yield* authorize({ operation: "PullChanges", ...request }, context.headers);
                yield* options.ready ?? Effect.void;
                if (!options.backend?.changes) return yield* missing("PullChanges");
                return yield* options.backend.changes.pull(request);
            }),
        ApplyAction: (invocation, context) =>
            Effect.gen(function* () {
                yield* authorize({ operation: "ApplyAction", invocation }, context.headers);
                yield* options.ready ?? Effect.void;
                if (!options.backend) return yield* missing("ApplyAction");
                return yield* options.backend.applyAction(invocation);
            }),
        Encrypt: (request, context) =>
            protectEncryption(
                Effect.gen(function* () {
                    // Never hand a plaintext parameter to the request observer.
                    yield* authorize(
                        {
                            operation: "Encrypt",
                            actionType: request.actionType,
                            parameter: request.parameter,
                        },
                        context.headers
                    );
                    yield* options.ready ?? Effect.void;
                    const encrypt = options.backend
                        ? options.backend.encrypted?.encrypt
                        : options.replica?.encrypt;
                    if (!encrypt) return yield* missing("Encrypt");
                    return yield* encrypt(request);
                })
            ),
        Decrypt: (request, context) =>
            Effect.gen(function* () {
                yield* authorize({ operation: "Decrypt", ...request }, context.headers);
                yield* options.ready ?? Effect.void;
                if (options.backend) {
                    if (!options.backend.encrypted) return yield* missing("Decrypt");
                    const result = yield* options.backend.encrypted.decrypt(request.value);
                    if (result.ciphertext !== undefined && result.ciphertext !== request.value.ciphertext)
                        return yield* new BackendError({
                            operation: "decrypt",
                            kind: "Conflict",
                            message: "The encrypted value changed.",
                            retryable: false,
                        });
                    return result;
                }
                if (!options.replica) return yield* missing("Decrypt");
                const result = yield* options.replica.decrypt(request.value, { cache: request.cache });
                return {
                    ...result,
                    value: encryptedPropertyCodec(options.replica.ir, request.value).encode(result.value),
                };
            }).pipe(Effect.mapError(decryptFailure)),
        ResolveActionParameters: (request, context) =>
            Effect.gen(function* () {
                yield* authorize({ operation: "ResolveActionParameters", ...request }, context.headers);
                yield* options.ready ?? Effect.void;
                // Describe advertises resolution for either implementation. A managed
                // replica resolves from its IR when the provider has no resolver.
                if (options.backend?.resolveActionParameters)
                    return yield* options.backend.resolveActionParameters(request.name, request.parameters);
                if (!options.replica) return yield* missing("ResolveActionParameters");
                return yield* options.replica.actions.resolveParameters(request.name, request.parameters);
            }),
        ExecuteFunction: (request, context) =>
            Effect.gen(function* () {
                yield* authorize({ operation: "ExecuteFunction", ...request }, context.headers);
                if (options.backend) {
                    yield* options.ready ?? Effect.void;
                    if (!options.backend.executeFunction) return yield* missing(request.name);
                    return yield* options.backend.executeFunction(request.name, request.parameters);
                }
                return yield* missing(request.name);
            }),
        StreamFunction: (request, context) =>
            Stream.unwrap(
                Effect.gen(function* () {
                    yield* authorize({ operation: "ExecuteFunction", ...request }, context.headers);
                    yield* options.ready ?? Effect.void;
                    if (!options.backend?.streamFunction) return yield* missing(request.name);
                    return options.backend.streamFunction(request.name, request.parameters);
                })
            ),
        ValidateAction: (request, context) =>
            Effect.gen(function* () {
                yield* authorize({ operation: "ValidateAction", ...request }, context.headers);
                if (options.backend?.validateAction)
                    return yield* options.backend
                        .validateAction(request.name, request.parameters, {
                            knownParameters: request.knownParameters,
                        })
                        .pipe(Effect.map((report) => projectValidationReport(report, options, request.name)));
                const report = options.replica
                    ? yield* options.replica.actions.validate(request.name, request.parameters, {
                          knownParameters: request.knownParameters,
                      })
                    : { certain: false as const };
                return projectValidationReport(report, options, request.name);
            }),
        AttachmentMetadata: (request, context) =>
            Effect.gen(function* () {
                yield* authorize({ operation: "AttachmentMetadata", ...request }, context.headers);
                if (options.backend) {
                    yield* options.ready ?? Effect.void;
                    if (!options.backend.attachments?.metadata) return yield* missing("AttachmentMetadata");
                    return yield* options.backend.attachments.metadata(request.attachment, {
                        select: request.select,
                    });
                }
                if (!options.replica) return yield* missing("AttachmentMetadata");
                return yield* options.replica.attachments
                    .metadata(request.attachment, { select: request.select })
                    .pipe(
                        Effect.map(({ name, dimensions, ...rest }) => ({
                            ...rest,
                            name: name ?? undefined,
                            dimensions: dimensions ?? undefined,
                        }))
                    );
            }),
        ReplicaStatus: (_, context) =>
            Stream.unwrap(
                Effect.gen(function* () {
                    yield* Effect.annotateCurrentSpan("activity", "subscription");
                    yield* authorize({ operation: "ReplicaStatus" }, context.headers);
                    yield* options.ready ?? Effect.void;
                    if (!options.replica) return yield* missing("ReplicaStatus");
                    return options.replica.status.changes;
                })
            ),
        Traces: (_, context) =>
            Stream.unwrap(
                Effect.gen(function* () {
                    yield* Effect.annotateCurrentSpan("activity", "subscription");
                    yield* authorize({ operation: "Traces" }, context.headers);
                    yield* options.ready ?? Effect.void;
                    const traces = options.traces;
                    if (!traces) return Stream.succeed([]);
                    return Stream.callback<readonly Schema.Schema.Type<typeof Trace>[]>(
                        (queue) =>
                            Effect.acquireRelease(
                                Effect.sync(() => {
                                    const send = (record?: TraceRecord) =>
                                        Queue.offerUnsafe(queue, record ? [record] : traces.getSnapshot());
                                    const unsubscribe = traces.subscribe(send);
                                    send();
                                    return unsubscribe;
                                }),
                                (unsubscribe) => Effect.sync(unsubscribe)
                            ),
                        { bufferSize: 500, strategy: "sliding" }
                    );
                })
            ),
        DeleteLocalData: (_, context) =>
            authorize({ operation: "DeleteLocalData" }, context.headers).pipe(
                Effect.andThen(options.deleteLocalData ?? Effect.fail(missing("DeleteLocalData")))
            ),
        ReleaseOwner: (_, context) =>
            authorize({ operation: "ReleaseOwner" }, context.headers).pipe(
                Effect.andThen(options.releaseOwner ?? Effect.fail(missing("ReleaseOwner")))
            ),
    }).pipe(
        Layer.merge(
            attachmentTransferHandlers({
                ...options.attachmentTransfers,
                authorizeFunction: (request, headers) =>
                    authorize({ operation: "ExecuteFunction", ...request }, headers),
                executeFunction: (request, uploads) => executeUploadedFunction(options, request, uploads),
                authorizeUpload: (request, headers) =>
                    authorize(
                        {
                            operation: "CreateAttachment",
                            id: request.id,
                            target: request.target,
                            type: request.type,
                            size: request.size,
                        },
                        headers
                    ),
                ...ontologyAttachmentHandlers(options, authorize),
            })
        )
    );
};

type OperationsRpcClient = Effect.Success<
    ReturnType<typeof RpcClient.make<RpcGroup.Rpcs<typeof OntologyOperationRpcs>>>
>;
export interface ProtocolAttachments {
    readonly create: (
        input: ByteInput | ReadableByteInput,
        options?: AttachmentCreateOptions
    ) => Effect.Effect<{ readonly attachment: attachment }, BackendError>;
    readonly open: (
        attachment: attachment,
        range?: ByteRange
    ) => Effect.Effect<ByteSource, BackendError, Scope.Scope>;
    readonly blob: (attachment: attachment) => Effect.Effect<Blob, BackendError>;
    readonly metadata: (
        attachment: attachment,
        options?: { readonly select?: readonly ("size" | "type" | "name" | "dimensions")[] }
    ) => Effect.Effect<Schema.Schema.Type<typeof Metadata>, BackendError>;
}
export interface OntologyOperationsClient {
    readonly query: (
        document: import("@party-stack/ontology-spec").QueryDocument,
        inputs?: Record<string, unknown>
    ) => Effect.Effect<Record<string, unknown>, BackendError>;
    readonly encrypt: NonNullable<BackendEncryptedValues["encrypt"]>;
    /** Portable plaintext; the view decodes it against its ontology definition. Cache policy runs at the owner. */
    readonly decrypt: (
        value: import("@party-stack/ontology-spec/values").Encrypted,
        options?: { cache?: boolean }
    ) => Effect.Effect<unknown, BackendError>;
    readonly executeFunction: import("@party-stack/ontology-backend").OntologyBackendService["executeFunction"];
    readonly streamFunction: NonNullable<
        import("@party-stack/ontology-backend").OntologyBackendService["streamFunction"]
    >;
    readonly resolveActionParameters: (
        name: string,
        parameters: Record<string, unknown>
    ) => Effect.Effect<Record<string, unknown>, BackendError>;
    readonly validate: (
        name: string,
        parameters: Record<string, unknown>,
        knownParameters?: readonly string[]
    ) => Effect.Effect<import("@party-stack/ontology-backend").ValidationReport, BackendError>;
    readonly attachments: ProtocolAttachments;
    readonly outbox: Pick<
        import("@party-stack/ontology-replica").ReplicaService["outbox"],
        "remove" | "retry" | "edit"
    >;
    readonly traces: TraceStore;
    readonly replicaMonitor: import("@party-stack/ontology-replica").ReplicaMonitor;
    readonly deleteLocalData: Effect.Effect<void, BackendError>;
    readonly releaseOwner: Effect.Effect<void, BackendError>;
}

export const makeOntologyOperationsClient = Effect.fnUntraced(function* (
    client: OperationsRpcClient,
    system?: Effect.Effect<
        import("@party-stack/ontology-backend").OntologyBackendService,
        BackendError,
        Scope.Scope
    >
): Effect.fn.Return<OntologyOperationsClient, never, Scope.Scope> {
    const control = (
        name: string,
        id: string,
        invocation?: import("@party-stack/ontology-backend").ActionRequest
    ) =>
        system
            ? Effect.scoped(
                  system.pipe(
                      Effect.flatMap((backend) =>
                          backend.applyAction({
                              id: crypto.randomUUID(),
                              name,
                              parameters: invocation ? { id, invocation } : { id },
                          })
                      ),
                      Effect.asVoid
                  )
              )
            : missing("System");
    const replicaMonitor = yield* makeReplicaMonitor(client.ReplicaStatus().pipe(Stream.mapError(failure)));
    const scope = yield* Effect.scope;
    const context = yield* Effect.context<never>();
    const listeners = new Set<() => void>();
    let spans: readonly TraceRecord[] = [];
    let watcher: Fiber.Fiber<void> | undefined;
    const notify = () => {
        for (const listener of listeners) {
            try {
                listener();
            } catch {
                /* Observers do not own the transport. */
            }
        }
    };
    const watch = Stream.runForEach(client.Traces(), (snapshot) =>
        Effect.sync(() => {
            for (const record of snapshot) {
                const index = spans.findIndex(
                    (previous) => previous.id === record.id && previous.traceId === record.traceId
                );
                spans =
                    index < 0
                        ? [...spans.slice(-499), record]
                        : spans.map((previous, at) => (at === index ? record : previous));
            }
            notify();
        })
    ).pipe(Effect.catch(() => Effect.void));
    const traces = {
        getSnapshot: () => spans,
        subscribe: (listener: () => void) => {
            listeners.add(listener);
            if (!watcher) watcher = Effect.runSyncWith(context)(Effect.forkIn(watch, scope));
            return () => {
                listeners.delete(listener);
                if (!listeners.size && watcher) {
                    Effect.runFork(Fiber.interrupt(watcher));
                    watcher = undefined;
                }
            };
        },
        clear: () => {
            spans = [];
            notify();
        },
    };
    yield* Effect.addFinalizer(() => (watcher ? Fiber.interrupt(watcher).pipe(Effect.asVoid) : Effect.void));
    const sendFiles = Effect.fnUntraced(function* (uploadId: string, files: readonly ByteInput[]) {
        let sequence = 0;
        for (const file of files) {
            yield* Stream.runForEach(byteChunks(file).pipe(Stream.mapError(failure)), (chunk) =>
                Effect.forEach(
                    splitAttachmentChunk(chunk),
                    (bytes) =>
                        client.WriteAttachmentChunk({ uploadId, sequence: sequence++, bytes, end: false }),
                    { discard: true }
                )
            );
            yield* client.WriteAttachmentChunk({
                uploadId,
                sequence: sequence++,
                bytes: new Uint8Array(0),
                end: true,
            });
        }
    });
    // Keep reading responses while writing chunks. A provider can reject the request
    // before it reads any bytes, even when the caller's byte source is stalled.
    const transfer = <A extends { kind: "ready"; uploadId: string } | { kind: "complete" }, E>(
        events: Stream.Stream<A, E>,
        files: readonly ByteInput[]
    ) =>
        Effect.gen(function* () {
            const ready = yield* Deferred.make<string>();
            const response = events.pipe(
                Stream.tap((event) =>
                    event.kind === "ready" ? Deferred.succeed(ready, event.uploadId) : Effect.void
                ),
                Stream.runLast,
                Effect.mapError(failure)
            );
            const send = Deferred.await(ready).pipe(
                Effect.flatMap((id) => sendFiles(id, files)),
                Effect.andThen(Effect.never),
                Effect.mapError(failure),
                // A late write can hit a closed queue while the original server error is in flight.
                Effect.catch((error) =>
                    error.operation === "attachment.transfer.closed" ? Effect.never : Effect.fail(error)
                )
            );
            const last = yield* Effect.raceFirst(response, send);
            const complete = (event: A): event is Extract<A, { kind: "complete" }> =>
                event.kind === "complete";
            if (Option.isNone(last) || !complete(last.value))
                return yield* missing("completed attachment transfer");
            return last.value;
        });
    const attachments: ProtocolAttachments = {
        create: (input, opts) =>
            Effect.gen(function* () {
                const blob = attachmentByteSource(input);
                const { attachment } = yield* transfer(
                    client.CreateAttachment({ size: blob.size, type: blob.type, name: blob.name, ...opts }),
                    [blob]
                );
                return { attachment };
            }),
        open: (attachment, range) =>
            scopedByteSource(
                Effect.gen(function* () {
                    const readScope = yield* Scope.fork(yield* Effect.scope);
                    return yield* Effect.gen(function* () {
                        // Read the stream's own header. A separate metadata request can
                        // otherwise download the whole body to derive unknown size/name.
                        const [header, tail] = yield* Scope.provide(
                            Stream.peel(
                                client.ReadAttachment(range ? { attachment, range } : attachment),
                                Sink.head<Stream.Success<ReturnType<OperationsRpcClient["ReadAttachment"]>>>()
                            ),
                            readScope
                        );
                        if (Option.isNone(header) || header.value.kind !== "metadata")
                            return yield* failure(new Error("Missing attachment metadata."));
                        const { kind: _kind, ...metadata } = header.value;
                        let consumed = false;
                        return {
                            ...metadata,
                            stream: Stream.suspend(() => {
                                if (consumed)
                                    return Stream.unwrap(
                                        attachments
                                            .open(attachment, range)
                                            .pipe(Effect.map((source) => source.stream))
                                    );
                                consumed = true;
                                let received = 0;
                                return Stream.concat(
                                    tail.pipe(
                                        Stream.mapEffect((event) =>
                                            Effect.gen(function* () {
                                                if (event.kind !== "bytes")
                                                    return yield* failure(
                                                        new Error("Duplicate attachment metadata.")
                                                    );
                                                received += event.bytes.length;
                                                if (metadata.size !== undefined && received > metadata.size)
                                                    return yield* failure(
                                                        new Error("Attachment exceeds its declared size.")
                                                    );
                                                return event.bytes;
                                            })
                                        )
                                    ),
                                    Stream.fromEffect(
                                        Effect.gen(function* () {
                                            if (metadata.size !== undefined && received !== metadata.size)
                                                return yield* failure(
                                                    new Error("Incomplete attachment download.")
                                                );
                                        })
                                    ).pipe(Stream.drain)
                                ).pipe(Stream.ensuring(Scope.close(readScope, Exit.void)));
                            }),
                        };
                    }).pipe(Effect.onError(() => Scope.close(readScope, Exit.void)));
                }),
                scope
            ).pipe(Effect.mapError(failure)),
        blob: (attachment) =>
            Effect.scoped(
                attachments.open(attachment).pipe(Effect.flatMap(collectByteBlob), Effect.mapError(failure))
            ),
        metadata: (attachment, opts) =>
            client.AttachmentMetadata({ attachment, select: opts?.select }).pipe(Effect.mapError(failure)),
    };
    return {
        query: (document, inputs) =>
            client.Query({ document, inputs }).pipe(
                Effect.mapError(failure),
                Effect.flatMap((answer) =>
                    "value" in answer ? Effect.succeed(answer.value) : missing("Query")
                )
            ),
        encrypt: (request) => protectEncryption(Effect.suspend(() => client.Encrypt(request))),
        decrypt: (value, settings) =>
            client.Decrypt({ value, cache: settings?.cache }).pipe(
                Effect.map((result) => result.value),
                Effect.mapError(decryptFailure)
            ),
        deleteLocalData: client.DeleteLocalData().pipe(Effect.mapError(failure)),
        releaseOwner: client.ReleaseOwner(undefined, { discard: true }).pipe(Effect.mapError(failure)),
        executeFunction: (name, parameters, uploads) => {
            const request = { name, parameters };
            if (!uploads?.length) return client.ExecuteFunction(request).pipe(Effect.mapError(failure));
            return transfer(
                client.ExecuteFunctionWithUploads({ request, files: uploadFiles(uploads) }),
                uploads.map((upload) => upload.blob)
            ).pipe(Effect.map((event) => event.result));
        },
        streamFunction: (name, parameters) =>
            client.StreamFunction({ name, parameters }).pipe(Stream.mapError(failure)),
        resolveActionParameters: (name, parameters) =>
            client.ResolveActionParameters({ name, parameters }).pipe(Effect.mapError(failure)),
        validate: (name, parameters, knownParameters) =>
            client.ValidateAction({ name, parameters, knownParameters }).pipe(Effect.mapError(failure)),
        attachments,
        outbox: {
            remove: (id) => control("removePendingAction", id),
            retry: (id) => control("retryPendingAction", id),
            edit: (id, invocation) => control("editPendingAction", id, invocation),
        },
        traces,
        replicaMonitor,
    };
});
