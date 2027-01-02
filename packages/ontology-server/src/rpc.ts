import { BackendError, classifyBackendFailure, type LiveQueryBatch } from "@party-stack/ontology-backend";
import {
    ClientLeaseSchema,
    ClientSessionSchema,
    ClientTokenSchema,
} from "@party-stack/ontology-backend/clients";
import { DeliveryFrameSchema, DeliveryPositionSchema } from "@party-stack/ontology-backend/delivery";
import { OntologyDescriptionCodec, ontologyProtocolVersion } from "@party-stack/ontology-backend/description";
import { makeMetadataBackend, pull } from "@party-stack/ontology-backend/meta";
import {
    ClientStateCodec,
    ClientSubmissionCodec,
    ClientViewCodec,
    QueryDocumentCodec,
    LiveQueryBatchSchema,
    protocolValueCodec,
} from "@party-stack/ontology-backend/protocol";
import { objectDocument, planQueryWatch, liveQuery } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { systemOntology } from "@party-stack/ontology-replica";
import { replicaSessions, pendingActionCommand } from "@party-stack/ontology-replica/infrastructure";
import metaOntology from "@party-stack/ontology-spec/meta";
import {
    ontologyDefinitionSignature,
    ontologyDefinitionContractHash,
    ontologyDefinitionHash,
} from "@party-stack/ontology-storage";
import { Table } from "@party-stack/ontology-storage/tables";
import {
    Cause,
    Context,
    Deferred,
    Effect,
    Exit,
    Layer,
    PubSub,
    Random,
    Schedule,
    Schema,
    Scope,
    Stream,
    SubscriptionRef,
} from "effect";
import { Rpc, RpcClient, RpcGroup, RpcMiddleware, RpcSchema } from "effect/rpc";
import {
    bindingSourceId,
    privateReplica,
    expectedBindingHeaders,
    contractHash,
    withExpectedBinding,
} from "./bindingFence.js";
import {
    OntologyErrorProjection,
    errorProjectionLayer,
    projectStateFailures,
    projectActionFailure,
    type ErrorProjectionOptions,
} from "./errorProjection.js";
import {
    OntologyOperationRpcs,
    ontologyOperationHandlers,
    makeOntologyOperationsClient,
    type OntologyOperationRequest,
    type OntologyOperationsClient,
} from "./operations.js";
import { RpcActivity } from "./rpcActivity.js";
import { makeRpcBackend } from "./rpcBackend.js";
import type { AttachmentTransferPolicy } from "./attachmentTransfers.js";
import type { OntologyBackendService, SpeculativeReplication } from "@party-stack/ontology-backend";
import type { ClientSession, ClientToken } from "@party-stack/ontology-backend/clients";
import type { DeliveryFrame } from "@party-stack/ontology-backend/delivery";
import type { OntologyDescription } from "@party-stack/ontology-backend/description";
import type { ClientSubmission, ClientView } from "@party-stack/ontology-backend/protocol";
import type { ReplicaService } from "@party-stack/ontology-replica";
import type { TraceStore } from "@party-stack/runtime/tracing";
import type { Headers } from "effect/http/Headers";

const Counter = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));
const DeliveryStrategy = Schema.Literals(["auto", "snapshot", "incremental"]);
const Description = OntologyDescriptionCodec;
const ReplicaRpcs = RpcGroup.make(
    Rpc.make("Describe", { success: Description, error: BackendError }),
    Rpc.make("LiveQuery", {
        payload: Schema.Union([
            Schema.Struct({
                kind: Schema.Literal("result"),
                document: QueryDocumentCodec,
                inputs: Schema.optional(protocolValueCodec(Schema.Record(Schema.String, Schema.Unknown))),
            }),
            Schema.Struct({
                kind: Schema.Literal("retained"),
                document: QueryDocumentCodec,
                resume: Schema.optional(
                    Schema.Struct({
                        ...DeliveryPositionSchema.fields,
                        refresh: Schema.optional(Schema.Boolean),
                    })
                ),
                client: Schema.optional(
                    Schema.Struct({
                        session: ClientSessionSchema,
                        generation: Counter.check(Schema.isGreaterThan(0)),
                    })
                ),
            }),
        ]),
        success: protocolValueCodec(Schema.Union([LiveQueryBatchSchema, DeliveryFrameSchema])),
        error: BackendError,
        stream: true,
    }),
    Rpc.make("UpdateView", {
        payload: { session: ClientSessionSchema, view: ClientViewCodec },
        error: BackendError,
    }),
    Rpc.make("AckDelivery", {
        payload: { kind: Schema.Literals(["committed", "speculative"]), position: DeliveryPositionSchema },
        error: BackendError,
    }),
    Rpc.make("OpenClient", {
        payload: { resume: Schema.optional(ClientTokenSchema) },
        success: ClientLeaseSchema,
        error: BackendError,
    }),
    Rpc.make("Read", {
        payload: {
            session: ClientSessionSchema,
            view: Schema.optional(ClientViewCodec),
            consistency: Schema.optional(Schema.Literals(["local", "replica"])),
        },
        success: ClientStateCodec,
        error: BackendError,
    }),
    Rpc.make("Submit", { payload: ClientSubmissionCodec, error: BackendError }),
    Rpc.make("Acknowledge", {
        payload: {
            session: ClientSessionSchema,
            revision: Counter,
            through: Counter,
            viewGeneration: Schema.optional(Counter),
        },
        error: BackendError,
    })
);

export const OntologyRpcs = ReplicaRpcs.merge(OntologyOperationRpcs).middleware(OntologyErrorProjection);

// Client-only telemetry middleware: classification follows the RPC schema, not
// method-name guesses or elapsed duration. The server wire contract is unchanged.
class SubscriptionTracing extends RpcMiddleware.Service<SubscriptionTracing>()(
    "@party-stack/ontology-server/SubscriptionTracing",
    { requiredForClient: true }
) {}
const subscriptionTracingLayer = RpcMiddleware.layerClient(SubscriptionTracing, ({ rpc, request, next }) =>
    RpcSchema.isStreamSchema(rpc.successSchema)
        ? Effect.annotateCurrentSpan("activity", Context.get(rpc.annotations, RpcActivity)).pipe(
              Effect.andThen(next(request))
          )
        : next(request)
);
export const makeTracedRpcClient = <Rpcs extends Rpc.Any>(group: RpcGroup.RpcGroup<Rpcs>) =>
    RpcClient.make(group.middleware(SubscriptionTracing)).pipe(Effect.provide(subscriptionTracingLayer));

/** The in-process transport keeps the same subscription/transfer trace classification. */
export const makeTracedRpcClientNoSerialization = <Rpcs extends Rpc.Any, E>(
    group: RpcGroup.RpcGroup<Rpcs>,
    options: Parameters<
        typeof RpcClient.makeNoSerialization<Rpc.AddMiddleware<Rpcs, typeof SubscriptionTracing>, E>
    >[1]
) =>
    RpcClient.makeNoSerialization(group.middleware(SubscriptionTracing), options).pipe(
        Effect.provide(subscriptionTracingLayer)
    );

export const makeOntologyRpcClient = makeTracedRpcClient(OntologyRpcs);

import type { OntologyAddress, ReferenceAddress } from "@party-stack/ontology-backend/description";
export type {
    OntologyAddress,
    ReferenceAddress,
    OntologyDescription,
} from "@party-stack/ontology-backend/description";
export interface OntologyEndpointOptions {
    /** @internal The networks the transport reaches the server on, for the client's backends
     * (`OntologyBackendService.networks`). A transport on the same device is on none. */
    readonly networks?: readonly string[];
    /** Previously accepted, public source binding; never inferred from cached rows. */
    readonly description?: OntologyDescription;
    /** The definition `description` was accepted with. Required with `description`; otherwise
     * the client reads the definition from the server's `meta` resource. */
    readonly ir?: import("@party-stack/ontology-spec").OntologyIR;
    /** Open one of the endpoint's system resources (the definition as meta ontology rows, or
     * downloads) instead of the ontology itself. */
    readonly resource?: OntologyResource;
    /** @internal The server's own definition, for a client in the same runtime: used instead of
     * reading a copy while it is the one described. */
    readonly localDefinition?: Effect.Effect<import("@party-stack/ontology-spec").OntologyIR | undefined>;
    /** Validate/adopt definition compatibility after source/context/protocol checks. */
    readonly validate?: (fresh: OntologyDescription) => Effect.Effect<void, BackendError>;
    /** Notification only. Coordinate replacement outside this client scope. */
    readonly onIncompatible?: (error: BackendError) => Effect.Effect<void>;
}
export interface OntologyEndpointDefinitionStatus {
    readonly status: "retained" | "current" | "incompatible";
    readonly refreshing: boolean;
    readonly error?: BackendError;
}
export interface OntologyEndpointDefinition {
    readonly get: Effect.Effect<OntologyEndpointDefinitionStatus>;
    readonly changes: Stream.Stream<OntologyEndpointDefinitionStatus>;
    /** Explicit, coalesced metadata acquisition. Never required before ordinary operations. */
    readonly refresh: Effect.Effect<OntologyDescription, BackendError>;
}
/** A scoped client of an ontology server, separate from Connect's account connections. */
/** One transport shared by independently scoped, ontology-bound handles. */
export interface OntologyServerClient {
    readonly ontology: (
        name?: OntologyAddress,
        options?: OntologyEndpointOptions
    ) => Effect.Effect<OntologyEndpoint, BackendError, Scope.Scope>;
}

/** One route resolved for a concrete address and authenticated caller. */
export interface OntologyEndpoint {
    /** Present on clients opened through a reference. */
    readonly address?: ReferenceAddress;
    /** Open a reference through this same authenticated root. No child route is exposed. */
    readonly open: (
        ref: import("@party-stack/ontology-spec").OntologyReference
    ) => Effect.Effect<OntologyEndpoint & { readonly address: ReferenceAddress }, BackendError, Scope.Scope>;
    /** The accepted description used to construct this binding's fixed capabilities. */
    readonly description: OntologyDescription;
    readonly definition: OntologyEndpointDefinition;
    readonly sourceId: string;
    readonly definitionHash?: string;
    readonly ir?: import("@party-stack/ontology-spec").OntologyIR;
    readonly context?: Record<string, unknown>;
    readonly operations: OntologyOperationsClient;
    /** Ordinary ontology operations over the endpoint's system ontology: its downloads and replica status. */
    readonly systemBackend?: Effect.Effect<
        import("@party-stack/ontology-backend").OntologyBackendService,
        BackendError,
        Scope.Scope
    >;
    /** The endpoint's current definition as meta ontology rows (`@party-stack/ontology-spec/meta`).
     * It follows the endpoint: after a definition change it serves the new one. */
    readonly metaBackend?: Effect.Effect<
        import("@party-stack/ontology-backend").OntologyBackendService,
        BackendError,
        Scope.Scope
    >;
    /** Finite operations are available for all server roles. */
    readonly backend: import("@party-stack/ontology-backend").OntologyBackendService;
}

export type OntologyRpcRequest =
    | OntologyOperationRequest
    | { readonly operation: "Describe" }
    | { readonly operation: "OpenClient"; readonly resume?: ClientToken }
    | {
          readonly operation: "Read";
          readonly session: ClientSession;
          readonly view?: ClientView;
          readonly consistency?: "local" | "replica";
      }
    | { readonly operation: "Submit"; readonly submission: ClientSubmission }
    | {
          readonly operation: "LiveQuery";
          readonly document: ClientView["query"];
          readonly client?: { readonly session: ClientSession; readonly generation: number };
      }
    | { readonly operation: "UpdateView"; readonly session: ClientSession; readonly view: ClientView }
    | {
          readonly operation: "AckDelivery";
          readonly kind: "committed" | "speculative";
          readonly position: import("@party-stack/ontology-backend/delivery").DeliveryPosition;
      }
    | {
          readonly operation: "Acknowledge";
          readonly session: ClientSession;
          readonly revision: number;
          readonly through: number;
          readonly viewGeneration?: number;
      };

/** Bind to an authenticated source/principal partition. Authorization is mandatory:
 * granting domain row access alone does not authorize action parameters or base
 * state inspection. Restricted sources must also project their returned state.
 */
export interface OntologyRpcServerOptions<R = never> extends ErrorProjectionOptions {
    readonly release?: import("@party-stack/ontology-backend/meta").MetadataBackendOptions["release"];
    readonly replicaIdentity?: OntologyDescription["replicaIdentity"];
    /** Already projected client context. Never use request payloads as trusted context. */
    readonly context?: Record<string, unknown>;
    readonly attachmentTransfers?: AttachmentTransferPolicy<R>;
    /** Opt into downstream watches, change reads and replication sessions. Finite
     * queries/actions and the backend's own upstream lifecycle remain available.
     */
    readonly enableRealtime?: boolean;
    /** Outgoing replication only. Snapshot requests full replacements on native subscriptions
     * and disables journal reads. Incremental requires native selected delivery.
     */
    readonly deliveryStrategy?: Schema.Schema.Type<typeof DeliveryStrategy>;
    /** Server-controlled selected-delivery capacity, frame and acknowledgment bounds. */
    readonly delivery?: import("@party-stack/ontology-backend/delivery").DeliveryPolicy;
    readonly replica?: ReplicaService;
    readonly traces?: TraceStore;
    readonly backend?: OntologyBackendService;
    /** A private, unprojected replica without a backend can serve child sessions.
     * Still requires enableRealtime and per-operation authorization. */
    readonly dangerouslyAllowInternalAccess?: true;
    /** Worker bootstrap may run while transport starts accepting requests. */
    readonly ready?: Effect.Effect<void, BackendError, R>;
    /** Explicit local-partition administration; omitted helpers cannot delete data or stop an owner. */
    readonly deleteLocalData?: Effect.Effect<void, BackendError, R>;
    readonly releaseOwner?: Effect.Effect<void, BackendError, R>;
    readonly authorize: (
        request: OntologyRpcRequest,
        headers: Headers
    ) => Effect.Effect<void, BackendError, R>;
}

// This gate also rejects direct RPC calls: capability discovery is not enforcement.
const clientSyncOperations: ReadonlySet<OntologyRpcRequest["operation"]> = new Set([
    "Watch",
    "WatchChanges",
    "PullChanges",
    "LiveQuery",
    "AckDelivery",
    "UpdateView",
    "OpenClient",
    "Read",
    "Submit",
    "Acknowledge",
]);

const baseOntologyRpcHandlers = <R>(options: OntologyRpcServerOptions<R>) => {
    const clientSync = options.enableRealtime === true;
    const bindingAuthorization = withExpectedBinding(options);
    const authorize = Effect.fnUntraced(function* (request: OntologyRpcRequest, headers: Headers) {
        yield* bindingAuthorization(request, headers);
        const view =
            "view" in request ? request.view : "submission" in request ? request.submission.view : undefined;
        if (
            (request.operation === "LiveQuery" ? request.document : view?.query)?.select.some(
                (root) => root.kind === "sub" && root.value.query.from.source.ontology === "system"
            )
        )
            yield* bindingAuthorization({ operation: "System", selection: "client" }, headers);
        if (!clientSync && clientSyncOperations.has(request.operation))
            return yield* new BackendError({
                operation: request.operation,
                kind: "NotImplemented",
                message: "Client synchronization is disabled on this endpoint.",
                retryable: false,
                actionOutcome: "not-committed",
            });
    });
    const snapshots = options.deliveryStrategy === "snapshot";
    const deliveryPolicy = snapshots ? { ...options.delivery, snapshotOnly: true } : options.delivery;
    // Snapshot readers must not silently switch to the committed journal path.
    // Its watch stream can still provide ordinary subset invalidation hints.
    const operationOptions = snapshots
        ? {
              ...options,
              get replica() {
                  return options.replica;
              },
              get backend() {
                  const backend = options.backend;
                  if (!backend) return undefined;
                  return {
                      ...backend,
                      changes: undefined,
                      watch: backend.changes?.watch
                          ? (document: Parameters<NonNullable<OntologyBackendService["watch"]>>[0]) =>
                                planQueryWatch(options.ir ?? options.replica?.ir, document, backend)
                          : backend.watch,
                  };
              },
          }
        : options;
    const unavailableSource = () =>
        Effect.fail(
            new BackendError({
                operation: "replication",
                kind: "NotImplemented",
                message: "This endpoint serves stateless operations only.",
                retryable: false,
            })
        );
    const unavailableDelivery = () =>
        Effect.fail(
            new BackendError({
                operation: "delivery",
                kind: "NotImplemented",
                message: "Selected incremental delivery is disabled or unavailable on this endpoint.",
                retryable: false,
            })
        );
    const unavailable: SpeculativeReplication = {
        openClient: unavailableSource,
        read: unavailableSource,
        submit: unavailableSource,
        acknowledge: unavailableSource,
    };
    // The replica can become available after worker startup. Never derive raw sessions from
    // a projected endpoint or add upstream capabilities to a private port.
    const endpoint = (): Pick<OntologyBackendService, "liveQuery" | "speculative"> | undefined => {
        if (operationOptions.backend) return operationOptions.backend;
        const replica = privateReplica(options);
        return replica && replicaSessions(replica);
    };
    const parent = () => endpoint()?.speculative ?? unavailable;
    return ReplicaRpcs.toLayer({
        Describe: (_, context) =>
            authorize({ operation: "Describe" }, context.headers).pipe(
                Effect.andThen(options.ready ?? Effect.void),
                Effect.andThen(
                    Effect.gen(function* () {
                        const strategy = yield* Schema.decodeUnknownEffect(DeliveryStrategy)(
                            options.deliveryStrategy ?? "auto"
                        ).pipe(
                            Effect.mapError(
                                () =>
                                    new BackendError({
                                        operation: "describe",
                                        kind: "InvalidConfiguration",
                                        message: "Invalid delivery strategy.",
                                        retryable: false,
                                    })
                            )
                        );
                        const backend = endpoint();
                        const source = backend?.speculative;
                        const committedDelivery = clientSync && !!backend?.liveQuery?.acknowledge?.committed;
                        const speculativeDelivery =
                            clientSync &&
                            !!source &&
                            !!backend?.liveQuery &&
                            !!backend.liveQuery?.acknowledge?.speculative;
                        if (
                            clientSync &&
                            strategy === "incremental" &&
                            !(source ? speculativeDelivery : committedDelivery)
                        )
                            return yield* new BackendError({
                                operation: "describe",
                                kind: "NotImplemented",
                                message: "This source does not support incremental selected delivery.",
                                retryable: false,
                            });
                        const signature = options.ir
                            ? yield* Effect.try({
                                  try: () => ontologyDefinitionSignature(options.ir!),
                                  catch: (cause) =>
                                      new BackendError({
                                          operation: "describe",
                                          kind: "InvalidConfiguration",
                                          message: "Invalid ontology definition.",
                                          retryable: false,
                                          cause,
                                      }),
                              })
                            : undefined;
                        // Cached per definition: Describe must not rehash a large IR per client.
                        const definitionHash =
                            options.ir && signature !== undefined
                                ? yield* ontologyDefinitionHash(options.ir).pipe(
                                      Effect.mapError((cause) => classifyBackendFailure("describe", cause))
                                  )
                                : undefined;
                        const contractHash =
                            options.ir && signature !== undefined
                                ? yield* ontologyDefinitionContractHash(options.ir).pipe(
                                      Effect.mapError((cause) => classifyBackendFailure("describe", cause))
                                  )
                                : undefined;
                        return {
                            version: ontologyProtocolVersion,
                            speculative:
                                clientSync && source
                                    ? {
                                          delivery: speculativeDelivery,
                                          updateView: speculativeDelivery && !!source.updateView,
                                      }
                                    : undefined,
                            definitionHash,
                            contractHash,
                            sourceId: bindingSourceId(options),
                            replicaIdentity: options.replicaIdentity,
                            context: options.context,
                            actionCapabilities: options.backend?.actionCapabilities,
                            supportsIdempotency:
                                options.backend?.supportsIdempotency ?? Boolean(privateReplica(options)),
                            delivery: committedDelivery,
                            changes:
                                clientSync && operationOptions.backend?.changes
                                    ? {
                                          mode: operationOptions.backend.changes.mode,
                                          objectTypes: operationOptions.backend.changes.objectTypes,
                                          watch: !!operationOptions.backend.changes.watch,
                                      }
                                    : undefined,
                            watch:
                                clientSync &&
                                Boolean(
                                    operationOptions.backend?.watch ||
                                    operationOptions.backend?.check ||
                                    options.ir?.objectTypes.some(
                                        (type) =>
                                            typeof operationOptions.backend?.refresh?.(
                                                objectSubset(type.name)
                                            )?.pollIntervalMs === "number"
                                    )
                                ),
                            resolveActionParameters: Boolean(
                                operationOptions.backend?.resolveActionParameters || options.replica
                            ),
                            system: Boolean(options.replica),
                            meta: Boolean(options.ir),
                            attachments: operationOptions.backend
                                ? operationOptions.backend.attachments && {
                                      stage: Boolean(operationOptions.backend.attachments.stage),
                                  }
                                : options.replica
                                  ? { stage: true }
                                  : undefined,
                            encrypted: Boolean(
                                operationOptions.backend
                                    ? operationOptions.backend.encrypted
                                    : options.replica
                            ),
                        };
                    })
                )
            ),
        LiveQuery: (request, context) =>
            Stream.unwrap(
                Effect.gen(function* (): Effect.fn.Return<
                    Stream.Stream<DeliveryFrame | LiveQueryBatch, BackendError>,
                    BackendError,
                    R | Scope.Scope
                > {
                    const { document } = request;
                    if (request.kind === "result") {
                        // A result stream conveys the data of Query and the ongoing
                        // access of Watch. Require both, including on direct RPC calls.
                        yield* authorize(
                            { operation: "Query", document, inputs: request.inputs },
                            context.headers
                        );
                        yield* authorize({ operation: "Watch", document }, context.headers);
                        yield* options.ready ?? Effect.void;
                        const backend = operationOptions.backend;
                        if (!backend) return yield* unavailableDelivery();
                        return liveQuery(backend, options.ir ?? options.replica?.ir, document, {
                            inputs: request.inputs,
                        });
                    }
                    const { client, resume } = request;
                    yield* authorize({ operation: "LiveQuery", document, client }, context.headers);
                    yield* options.ready ?? Effect.void;
                    const backend = endpoint();
                    const kind = client ? "speculative" : "committed";
                    if (
                        !backend?.liveQuery ||
                        !backend.liveQuery?.acknowledge?.[kind] ||
                        (client && !backend.speculative)
                    )
                        return yield* unavailableDelivery();
                    const delivery = yield* backend.liveQuery(document, {
                        delivery: { client, policy: deliveryPolicy, resume },
                    });
                    const expectedSource = bindingSourceId(options);
                    return delivery.frames.pipe(
                        Stream.mapEffect((frame) => {
                            if (frame.metadata && frame.metadata.sourceId !== expectedSource)
                                return Effect.fail(
                                    new BackendError({
                                        operation: "delivery",
                                        kind: "SourceMismatch",
                                        retryable: false,
                                        message: "The delivery source changed.",
                                    })
                                );
                            if (!client) return Effect.succeed(frame);
                            return Effect.succeed({
                                ...frame,
                                changes: frame.changes.map((change) =>
                                    change.kind === "put" &&
                                    (change.record.kind === "pending" || change.record.kind === "completed")
                                        ? {
                                              ...change,
                                              record: {
                                                  ...change.record,
                                                  value: projectActionFailure(change.record.value, options),
                                              },
                                          }
                                        : change
                                ),
                            });
                        })
                    );
                })
            ),
        UpdateView: (request, context) =>
            authorize({ operation: "UpdateView", ...request }, context.headers).pipe(
                Effect.andThen(() => {
                    const source = parent();
                    if (!endpoint()?.liveQuery?.acknowledge?.speculative) return unavailableDelivery();
                    return source.updateView
                        ? source.updateView(request.session, request.view)
                        : Effect.fail(
                              new BackendError({
                                  operation: "UpdateView",
                                  kind: "ViewReplaced",
                                  retryable: true,
                                  message: "This source replaces views by subscribing again.",
                              })
                          );
                })
            ),
        AckDelivery: (request, context) =>
            authorize({ operation: "AckDelivery", ...request }, context.headers).pipe(
                Effect.andThen(() => {
                    const backend = endpoint();
                    if (request.kind === "speculative" && !backend?.speculative) return unavailableSource();
                    const ack = backend?.liveQuery?.acknowledge?.[request.kind];
                    return ack ? ack(request.position) : unavailableSource();
                })
            ),
        OpenClient: (request, context) =>
            authorize({ operation: "OpenClient", ...request }, context.headers).pipe(
                Effect.andThen(() => parent().openClient(request.resume))
            ),
        Read: (request, context) =>
            authorize({ operation: "Read", ...request }, context.headers).pipe(
                Effect.andThen(() =>
                    parent()
                        .read(request.session, request.view, request.consistency)
                        .pipe(
                            Effect.map((result) => ({
                                ...result,
                                state: projectStateFailures(result.state, options),
                            }))
                        )
                )
            ),
        Submit: (request, context) =>
            authorize({ operation: "Submit", submission: request }, context.headers).pipe(
                Effect.andThen(() => parent().submit(request))
            ),
        Acknowledge: (request, context) =>
            authorize({ operation: "Acknowledge", ...request }, context.headers).pipe(
                Effect.andThen(() =>
                    parent().acknowledge(
                        request.session,
                        request.revision,
                        request.through,
                        request.viewGeneration
                    )
                )
            ),
    }).pipe(
        Layer.merge(ontologyOperationHandlers(operationOptions, authorize)),
        Layer.merge(errorProjectionLayer(options))
    );
};

const resourceHeader = "x-party-stack-resource";

/** Administrative resources use the same ontology RPCs and transport. Access is
 * still gated by the parent endpoint before the resource is acquired. */
export const ontologyRpcHandlers = <R>(options: OntologyRpcServerOptions<R>) =>
    Layer.unwrap(
        Effect.gen(function* () {
            const scope = yield* Effect.scope;
            const ordinary = yield* Layer.buildWithScope(baseOntologyRpcHandlers(options), scope);
            const system = yield* Effect.cached(
                Effect.gen(function* () {
                    if (!options.replica)
                        return yield* new BackendError({
                            operation: "system",
                            kind: "NotImplemented",
                            retryable: false,
                            message: "This endpoint does not own downloads.",
                        });
                    const backend = yield* options.replica.demand.pins.backend;
                    return yield* Layer.buildWithScope(
                        baseOntologyRpcHandlers({
                            backend,
                            ir: systemOntology,
                            context: options.context,
                            enableRealtime: options.enableRealtime,
                            errors: options.errors,
                            authorize: (request, headers) =>
                                Effect.gen(function* () {
                                    yield* options.authorize({ operation: "System" }, headers);
                                    if (request.operation === "ApplyAction") {
                                        const control = yield* pendingActionCommand(request.invocation);
                                        if (control)
                                            yield* options.authorize(
                                                { operation: "ControlOutbox", ...control },
                                                headers
                                            );
                                    }
                                }),
                        }),
                        scope
                    );
                })
            );
            // The definition this endpoint serves, as meta ontology rows. Reading it needs the
            // same access as Describe.
            const describeAccess = (headers: Headers) =>
                options.authorize({ operation: "Describe" }, headers);
            const meta = yield* Effect.cached(
                Effect.gen(function* () {
                    if (!options.ir)
                        return yield* new BackendError({
                            operation: "meta",
                            kind: "NotImplemented",
                            retryable: false,
                            message: "This endpoint has no definition to describe.",
                        });
                    // A replica that reopens under another definition replaces this endpoint's;
                    // watches on it report that, so clients read the definition again.
                    const replica = options.replica;
                    const boundTo = replica?.ir;
                    return yield* Layer.buildWithScope(
                        baseOntologyRpcHandlers({
                            backend: makeMetadataBackend(options.ir, {
                                release: options.release,
                                ...(replica && {
                                    replaced: replica.definition.changes.pipe(
                                        Stream.filter((ir) => ir !== boundTo),
                                        Stream.take(1)
                                    ),
                                }),
                            }),
                            ir: metaOntology,
                            enableRealtime: options.enableRealtime,
                            errors: options.errors,
                            authorize: (_, headers) => describeAccess(headers),
                        }),
                        scope
                    );
                })
            );
            type Rpcs = RpcGroup.Rpcs<typeof OntologyRpcs>;
            type Handler = RpcGroup.HandlersFrom<Rpcs>[Rpcs["_tag"]];
            const handlers = Object.fromEntries(
                [...OntologyRpcs.requests].map(([tag, rpc]) => {
                    const invoke = (payload: never, request: Parameters<Handler>[1]) =>
                        Effect.gen(function* () {
                            const resource = request.headers[resourceHeader];
                            if (resource !== undefined && resource !== "system" && resource !== "meta")
                                return yield* new BackendError({
                                    operation: "ontology.resource",
                                    kind: "NotFound",
                                    retryable: false,
                                    message: "Unknown ontology resource.",
                                });
                            if (resource === "system")
                                yield* options.authorize({ operation: "System" }, request.headers);
                            const context =
                                resource === "system"
                                    ? yield* system
                                    : resource === "meta"
                                      ? yield* meta
                                      : ordinary;
                            const handler = yield* OntologyRpcs.accessHandler(tag as Rpcs["_tag"]).pipe(
                                Effect.provideContext(context)
                            );
                            return handler(payload, request);
                        });
                    return [
                        tag,
                        RpcSchema.isStreamSchema(rpc.successSchema)
                            ? (payload: never, request: Parameters<Handler>[1]) =>
                                  Stream.unwrap(
                                      invoke(payload, request).pipe(
                                          Effect.map(
                                              (result) => result as Stream.Stream<unknown, BackendError, R>
                                          )
                                      )
                                  )
                            : (payload: never, request: Parameters<Handler>[1]) =>
                                  Effect.flatten(
                                      invoke(payload, request).pipe(
                                          Effect.map(
                                              (result) => result as Effect.Effect<unknown, BackendError, R>
                                          )
                                      )
                                  ),
                    ];
                })
            ) as unknown as {
                readonly [Procedure in Rpcs as Procedure["_tag"]]: Rpc.ToHandlerFn<
                    Procedure,
                    R | Scope.Scope
                >;
            };
            return Layer.merge(OntologyRpcs.toLayer(handlers), errorProjectionLayer(options));
        })
    );

export type OntologyResource = "system" | "meta";
const resourceDefinitions = { system: systemOntology, meta: metaOntology } as const;
const selectResource = (client: OntologyRpcClient, resource: OntologyResource): OntologyRpcClient =>
    Object.fromEntries(
        [...OntologyRpcs.requests.keys()].map((tag) => [
            tag,
            (payload: unknown, settings?: { readonly headers?: Record<string, string> }) =>
                Reflect.apply(Reflect.get(client, tag), client, [
                    payload,
                    { ...settings, headers: { ...settings?.headers, [resourceHeader]: resource } },
                ]),
        ])
    ) as OntologyRpcClient;

export type OntologyRpcClient = Effect.Success<
    ReturnType<typeof RpcClient.make<RpcGroup.Rpcs<typeof OntologyRpcs>>>
>;
const unavailable = (cause: unknown) => classifyBackendFailure("remote.protocol", cause);
/** A fresh description must speak this client's protocol: an older server describes its
 * definition differently and has no `meta` resource. */
const requireProtocol = (description: OntologyDescription) =>
    description.version === ontologyProtocolVersion
        ? Effect.succeed(description)
        : Effect.fail(
              new BackendError({
                  operation: "remote.describe",
                  kind: "NotImplemented",
                  retryable: false,
                  message: `The server speaks ontology protocol version ${description.version}; this client needs version ${ontologyProtocolVersion}.`,
              })
          );
const copyDescription = (description: OntologyDescription) =>
    Effect.try({
        try: () => Schema.decodeUnknownSync(Description)(Schema.encodeSync(Description)(description)),
        catch: (cause) =>
            new BackendError({
                operation: "remote.describe",
                kind: "InvalidResponse",
                retryable: false,
                message: "Invalid ontology description.",
                cause,
            }),
    });

const descriptionValue = Table.make<unknown>({ name: "ontology-description-identity" });
const sameDescriptionValue = (left: unknown, right: unknown) =>
    descriptionValue.encode(left) === descriptionValue.encode(right);
const protocolIdentity = (description: OntologyDescription) => ({
    version: description.version,
    speculative: description.speculative,
    supportsIdempotency: description.supportsIdempotency,
    actionCapabilities: description.actionCapabilities,
    delivery: Boolean(description.delivery),
    changes: description.changes,
    watch: Boolean(description.watch),
    resolveActionParameters: Boolean(description.resolveActionParameters),
    system: Boolean(description.system),
    meta: Boolean(description.meta),
    attachments: Boolean(description.attachments),
    stageAttachments: Boolean(description.attachments?.stage),
    encrypted: Boolean(description.encrypted),
});
const checkBootstrapBinding = (accepted: OntologyDescription, fresh: OntologyDescription) =>
    Effect.gen(function* () {
        if (
            fresh.sourceId !== accepted.sourceId ||
            !sameDescriptionValue(fresh.replicaIdentity, accepted.replicaIdentity)
        )
            return yield* new BackendError({
                operation: "remote.validate",
                kind: "SourceMismatch",
                retryable: false,
                message: "The ontology source changed.",
            });
        if (!sameDescriptionValue(fresh.context ?? {}, accepted.context ?? {}))
            return yield* new BackendError({
                operation: "remote.validate",
                kind: "SourceMismatch",
                retryable: false,
                message: "The ontology context changed.",
            });
        if (!sameDescriptionValue(protocolIdentity(fresh), protocolIdentity(accepted)))
            return yield* new BackendError({
                operation: "remote.validate",
                kind: "SchemaMismatch",
                retryable: false,
                message: "The ontology protocol capabilities changed.",
            });
    });

const definitionFailure: unique symbol = Symbol("OntologyEndpoint.definitionFailure");
interface InternalDefinition extends OntologyEndpointDefinition {
    readonly [definitionFailure]: (error: BackendError) => Effect.Effect<void>;
}
/** HTTP byte operations use the same incompatibility notification as typed RPC. */
export const observeOntologyEndpointFailure = <A, R>(
    client: OntologyEndpoint,
    work: Effect.Effect<A, BackendError, R>
) =>
    work.pipe(
        Effect.tapError(
            (error) =>
                (client.definition as Partial<InternalDefinition>)[definitionFailure]?.(error) ?? Effect.void
        )
    );

type AcceptDescription = (
    description: OntologyDescription
) => Effect.Effect<OntologyDescription, BackendError>;

const makeDefinitionClient = Effect.fnUntraced(function* (
    raw: OntologyRpcClient,
    description: OntologyDescription,
    ir: import("@party-stack/ontology-spec").OntologyIR | undefined,
    options: OntologyEndpointOptions | undefined
) {
    const scope = yield* Effect.scope;
    const state = yield* SubscriptionRef.make<OntologyEndpointDefinitionStatus>({
        status: options?.description ? "retained" : "current",
        refreshing: false,
    });
    yield* Effect.addFinalizer(() => PubSub.shutdown(state.pubsub));
    let attempt: Deferred.Deferred<OntologyDescription, BackendError> | undefined;
    const incompatible = (error: BackendError) =>
        error.kind === "SchemaMismatch" || error.kind === "SourceMismatch";
    const notify = (error: BackendError) => options?.onIncompatible?.(error) ?? Effect.void;
    const failed = Effect.fnUntraced(function* (error: BackendError) {
        const previous = yield* SubscriptionRef.get(state);
        yield* SubscriptionRef.set(state, {
            ...previous,
            status: incompatible(error) ? "incompatible" : previous.status,
            refreshing: false,
            error: previous.status === "incompatible" && !incompatible(error) ? previous.error : error,
        });
        if (
            incompatible(error) &&
            (previous.status !== "incompatible" || previous.error?.kind !== error.kind)
        )
            yield* notify(error).pipe(
                Effect.catchCause((cause) =>
                    Effect.logError("Ontology incompatibility callback failed", cause)
                ),
                Effect.forkIn(scope),
                Effect.asVoid
            );
    });
    // The contract this client accepted: of its definition, or as described.
    const schemaHash = ir ? yield* contractHash(ir) : description.contractHash;
    const validate =
        options?.validate ??
        ((fresh: OntologyDescription) =>
            fresh.contractHash === schemaHash
                ? Effect.void
                : Effect.fail(
                      new BackendError({
                          operation: "remote.definition",
                          kind: "SchemaMismatch",
                          retryable: false,
                          message: "The ontology definition changed.",
                      })
                  ));
    const refresh = Effect.uninterruptibleMask((restore) =>
        Effect.suspend(() => {
            if (attempt) return restore(Deferred.await(attempt));
            const pending = Deferred.makeUnsafe<OntologyDescription, BackendError>();
            attempt = pending;
            const check = SubscriptionRef.update(state, (current) => ({ ...current, refreshing: true })).pipe(
                Effect.andThen(
                    raw.Describe().pipe(Effect.mapError(unavailable), Effect.flatMap(requireProtocol))
                ),
                Effect.tap((fresh) => checkBootstrapBinding(description, fresh)),
                Effect.tap(validate),
                Effect.tap(() => SubscriptionRef.set(state, { status: "current", refreshing: false })),
                Effect.onExit((exit) =>
                    Effect.gen(function* () {
                        if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
                            const error = Cause.findErrorOption(exit.cause);
                            yield* failed(
                                error._tag === "Some" ? error.value : unavailable(Cause.squash(exit.cause))
                            );
                        }
                        if (attempt === pending) attempt = undefined;
                        yield* Deferred.done(pending, exit);
                    })
                ),
                Effect.catchCause(() => Effect.void)
            );
            return Effect.forkIn(check, scope, { startImmediately: true }).pipe(
                Effect.andThen(restore(Deferred.await(pending)))
            );
        })
    );
    const report = Effect.fnUntraced(function* (error: BackendError) {
        if (!incompatible(error)) return;
        yield* failed(error);
        // Rebinding a source/account needs an explicit acquisition. A metadata
        // refresh must not turn that failure into permission to reset its cache.
        if (error.kind === "SourceMismatch") return;
        yield* refresh.pipe(
            Effect.catchCause(() => Effect.void),
            Effect.forkIn(scope),
            Effect.asVoid
        );
    });
    // Delivery metadata already carries the contract hash. Check it at the
    // client boundary too, so a receiver's schema failure reaches definition
    // lifecycle handling even when the transport successfully delivered a frame.
    // Requests carry it too, so a server whose definition changed rejects them with
    // SchemaMismatch instead of serving them under a contract the client does not know.
    const headers = expectedBindingHeaders(description, schemaHash);
    const checkFrame = Effect.fnUntraced(function* (frame: DeliveryFrame | LiveQueryBatch) {
        if ("metadata" in frame && frame.metadata) {
            if (frame.metadata.sourceId !== description.sourceId)
                return yield* new BackendError({
                    operation: "remote.definition",
                    kind: "SourceMismatch",
                    retryable: false,
                    message: "The delivered ontology source changed.",
                });
            if (schemaHash !== undefined && frame.metadata.schemaHash !== schemaHash)
                return yield* new BackendError({
                    operation: "remote.definition",
                    kind: "SchemaMismatch",
                    retryable: false,
                    message: "The delivered ontology definition changed.",
                });
        }
        return frame;
    });
    const client = Object.fromEntries(
        [...OntologyRpcs.requests].map(([tag, rpc]) => [
            tag,
            (payload: unknown, options?: { readonly headers?: Record<string, string> }) => {
                const invoke = () =>
                    Reflect.apply(Reflect.get(raw, tag), raw, [
                        payload,
                        tag === "Describe"
                            ? options
                            : { ...options, headers: { ...options?.headers, ...headers } },
                    ]);
                if (RpcSchema.isStreamSchema(rpc.successSchema)) {
                    const stream =
                        tag === "LiveQuery"
                            ? (invoke() as Stream.Stream<DeliveryFrame | LiveQueryBatch, BackendError>).pipe(
                                  Stream.mapEffect(checkFrame)
                              )
                            : (invoke() as Stream.Stream<unknown, BackendError>);
                    return stream.pipe(Stream.tapError(report));
                }
                return (invoke() as Effect.Effect<unknown, BackendError>).pipe(Effect.tapError(report));
            },
        ])
    ) as unknown as OntologyRpcClient;
    const definition: InternalDefinition = {
        get: SubscriptionRef.get(state),
        changes: SubscriptionRef.changes(state),
        refresh,
        [definitionFailure]: report,
    };
    return {
        client,
        definition,
    };
});

/**
 * Read the definition an endpoint describes from its `meta` resource. The rows are read in one
 * request, but the endpoint may change definition between `Describe` and the read: the result
 * must hash to the described definition, or the endpoint is described again.
 */
const readDefinition = Effect.fnUntraced(function* (
    client: OntologyRpcClient,
    described: OntologyDescription,
    open: (
        client: OntologyRpcClient,
        options?: OntologyEndpointOptions
    ) => Effect.Effect<OntologyEndpoint, BackendError, Scope.Scope>
) {
    let description = described;
    for (let attempt = 0; attempt < 3; attempt++) {
        const ir = yield* Effect.scoped(
            Effect.flatMap(open(client, { resource: "meta" }), (meta) => pull(meta.backend))
        );
        const hash = yield* ontologyDefinitionHash(ir).pipe(
            Effect.mapError((cause) => classifyBackendFailure("remote.definition", cause))
        );
        if (hash === description.definitionHash) return { description, ir };
        description = yield* client
            .Describe()
            .pipe(Effect.mapError(unavailable), Effect.flatMap(requireProtocol));
    }
    return yield* new BackendError({
        operation: "remote.definition",
        kind: "Unavailable",
        retryable: true,
        message: "The ontology definition changed while it was being read.",
    });
});

/**
 * While someone follows the definition status, notice a new definition without waiting for a
 * request to fail: watch the endpoint's metadata. Without realtime the endpoint offers no watch,
 * and the next request after a change reports it instead.
 */
const watchDefinition = (
    definition: InternalDefinition,
    metaBackend: NonNullable<OntologyEndpoint["metaBackend"]>
): InternalDefinition => {
    // Every client watching a route sees its change at once; spread their checks (a Describe and
    // a definition read each) over a couple of seconds.
    const check = Effect.andThen(
        Effect.flatMap(Random.nextIntBetween(0, 2_000), (delay) => Effect.sleep(delay)),
        Effect.ignore(definition.refresh)
    );
    const signals = Stream.unwrap(
        Effect.gen(function* () {
            const backend = yield* metaBackend;
            const events = backend.watch?.(objectDocument(objectSubset("Ontology")));
            // The watch reports changes after it is acquired; check once for any before.
            return events ? Stream.concat(Stream.make(undefined), yield* events) : Stream.empty;
        })
    ).pipe(
        // A dropped connection is watched again; a mismatch is already in the status.
        Stream.retry(($) =>
            $(Schedule.spaced("5 seconds")).pipe(
                Schedule.jittered,
                Schedule.while(({ input }) => input.retryable)
            )
        )
    );
    const watch = signals.pipe(
        Stream.mapEffect(() => check),
        Stream.catchCause(() => Stream.empty),
        Stream.drain
    );
    return { ...definition, changes: Stream.merge(definition.changes, watch, { haltStrategy: "left" }) };
};

const makeProtocolClient = (accept: AcceptDescription) => {
    const open: (
        client: OntologyRpcClient,
        options?: OntologyEndpointOptions
    ) => Effect.Effect<OntologyEndpoint, BackendError, Scope.Scope> = Effect.fn("RemoteOntology.protocol")(
        function* (client: OntologyRpcClient, options?: OntologyEndpointOptions) {
            return yield* openProtocolClient(client, options, accept, open);
        }
    );
    return open;
};
/** Use the same source contract with Effect RPC's worker, HTTP or socket transport. */
export const makeOntologyProtocolClient = makeProtocolClient(copyDescription);
/** Same-runtime transports without serialization receive the server's own,
 * already validated description. Skip the defensive wire copy: re-encoding and
 * decoding a large definition dominates startup on mobile JavaScript engines,
 * and sharing the definition object lets per-definition signature caches apply.
 */
export const makeTrustedOntologyProtocolClient = makeProtocolClient(Effect.succeed);

const openProtocolClient = Effect.fnUntraced(function* (
    client: OntologyRpcClient,
    options: OntologyEndpointOptions | undefined,
    accept: AcceptDescription,
    open: (
        client: OntologyRpcClient,
        options?: OntologyEndpointOptions
    ) => Effect.Effect<OntologyEndpoint, BackendError, Scope.Scope>
): Effect.fn.Return<OntologyEndpoint, BackendError, Scope.Scope> {
    const base = client;
    if (options?.resource) client = selectResource(client, options.resource);
    // Serialized RPC clients already decoded Describe with its success schema, and
    // a same-runtime client receives the server's validated value: neither needs a
    // second encode/decode copy. Only a caller-retained description is copied.
    let description = yield* options?.description
        ? accept(options.description)
        : client.Describe().pipe(Effect.mapError(unavailable), Effect.flatMap(requireProtocol));
    let ir = options?.ir ?? (options?.resource ? resourceDefinitions[options.resource] : undefined);
    // A client in the server's own runtime uses the server's definition object while it is still
    // the one described, instead of reading a copy.
    if (!ir && options?.localDefinition && description.definitionHash !== undefined) {
        const local = yield* options.localDefinition;
        const hash = local && (yield* Effect.orElseSucceed(ontologyDefinitionHash(local), () => undefined));
        if (hash === description.definitionHash) ir = local;
    }
    if (options?.description && !ir)
        return yield* new BackendError({
            operation: "remote.bootstrap",
            kind: "InvalidConfiguration",
            retryable: false,
            message: "A retained ontology description needs the definition it was accepted with.",
        });
    if (!ir && description.meta) ({ description, ir } = yield* readDefinition(client, description, open));
    const described = yield* makeDefinitionClient(client, description, ir, options);
    const systemBackend =
        description.system && !options?.resource
            ? open(base, { resource: "system", networks: options?.networks }).pipe(
                  Effect.map((resource) => resource.backend)
              )
            : undefined;
    const metaBackend =
        description.meta && !options?.resource
            ? open(base, { resource: "meta", networks: options?.networks }).pipe(
                  Effect.map((resource) => resource.backend)
              )
            : undefined;
    client = described.client;
    const operations = yield* makeOntologyOperationsClient(client, systemBackend);
    const common = {
        // A single raw procedure group has no dispatcher for other instances.
        open: () =>
            Effect.fail(
                new BackendError({
                    operation: "ontology.open",
                    kind: "NotImplemented",
                    retryable: false,
                    message: "Opening a reference requires a hosted server binding.",
                })
            ),
        description,
        definition:
            metaBackend && !options?.resource
                ? watchDefinition(described.definition, metaBackend)
                : described.definition,
        operations,
        systemBackend,
        metaBackend,
        sourceId: description.sourceId,
        definitionHash: description.definitionHash,
        ir,
        context: description.context,
        backend: {
            ...makeRpcBackend(client, description, operations),
            ...(options?.networks && { networks: options.networks }),
        },
    };
    if (!description.speculative) return common;
    const speculative: SpeculativeReplication = {
        outbox: description.system ? operations.outbox : undefined,
        openClient: (resume) => client.OpenClient({ resume }).pipe(Effect.mapError(unavailable)),
        read: (session, view, consistency) =>
            client.Read({ session, view, consistency }).pipe(Effect.mapError(unavailable)),
        submit: (request) => client.Submit(request).pipe(Effect.mapError(unavailable)),
        updateView: description.speculative.updateView
            ? (session, view) => client.UpdateView({ session, view }).pipe(Effect.mapError(unavailable))
            : undefined,
        acknowledge: (session, revision, through, viewGeneration) =>
            client
                .Acknowledge({ session, revision, through, viewGeneration })
                .pipe(Effect.mapError(unavailable)),
    };
    return { ...common, backend: { ...common.backend, speculative } };
});

export { errorProjectionLayer } from "./errorProjection.js";
