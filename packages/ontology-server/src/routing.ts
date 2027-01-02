import { BackendError, projectBackendError } from "@party-stack/ontology-backend";
import { CurrentExecutionContext } from "@party-stack/ontology-backend/policy";
import { isBoundOntology } from "@party-stack/ontology-host/projection";
import { makeAddressMatcher, type AddressParams, type ReplicaHost } from "@party-stack/ontology-host/replica";
import { replicaUpstream } from "@party-stack/ontology-replica/infrastructure";
import { Table } from "@party-stack/ontology-storage/tables";
import { Context, Effect, Equal, Hash, Layer, RcMap, Schema, Scope, Stream } from "effect";
import { Rpc, RpcGroup, RpcSchema } from "effect/rpc";
import { makeUploadRegistry, withUploadRegistry } from "./attachmentTransfers.js";
import { authorizeHosted } from "./authorization.js";
import { contractHash } from "./bindingFence.js";
import { prepareOntologyServer, bindOntologyServer } from "./composition.js";
import { errorProjectionLayer, errorContext, OntologyErrorProjection } from "./errorProjection.js";
import { followPath, referenceHeader } from "./referencePath.js";
import { OntologyRpcs, ontologyRpcHandlers } from "./rpc.js";
import type { OntologyAuthenticate, OntologyBindingOptions, OntologyInternalAccess } from "./composition.js";
import type { ErrorProjectionOptions } from "./errorProjection.js";
import type { OntologyRpcClient, OntologyRpcServerOptions } from "./rpc.js";
import type { BoundOntology } from "@party-stack/ontology-host";

/** Routing belongs to the transport envelope, not to individual ontology operations. */
export const ontologyHeader = "x-party-stack-ontology";
const ontologyParameter = "ontology";
const nameSchema = Schema.NonEmptyString.check(Schema.isMaxLength(4096));
const name = (value: unknown) =>
    Schema.decodeUnknownEffect(nameSchema)(value).pipe(
        Effect.mapError(
            () =>
                new BackendError({
                    operation: "ontology.route",
                    kind: "InvalidRequest",
                    retryable: false,
                    message: "An ontology name is required.",
                })
        )
    );

export interface OntologyResolver<T, R = never> {
    (ontology: string): Effect.Effect<T, BackendError, R | Scope.Scope>;
}

/** Select a target before Describe; the server may resolve that name dynamically. */
export function selectOntology(
    client: OntologyRpcClient,
    ontology?: string,
    path?: string
): OntologyRpcClient {
    if (ontology === undefined && path === undefined) return client;
    return Object.fromEntries(
        [...OntologyRpcs.requests.keys()].map((tag) => [
            tag,
            (payload: unknown, settings?: { readonly headers?: Record<string, string> }) =>
                Reflect.apply(Reflect.get(client, tag), client, [
                    payload,
                    {
                        ...settings,
                        headers: {
                            ...settings?.headers,
                            ...(ontology !== undefined && { [ontologyHeader]: ontology }),
                            ...(path !== undefined && { [referenceHeader]: path }),
                        },
                    },
                ]),
        ])
    ) as OntologyRpcClient;
}

/** URL selection also covers multipart uploads, not just RPC frames. */
export function ontologyUrl(url: string, ontology?: string): string {
    if (ontology === undefined) return url;
    const target = new URL(url);
    target.searchParams.set(ontologyParameter, ontology);
    return target.href;
}

/** Re-resolve the current owner on each request. A replica can reopen behind
 * the same handle when its definition changes. Give that generation its own
 * endpoint while existing requests finish against their original generation. */
const replicaGeneration = <R>(target: OntologyBindingOptions<R>): OntologyBindingOptions<R> => {
    if (target.kind !== "replica") return target;
    const ir = target.replica.ir;
    const backend = replicaUpstream(target.replica) ?? target.backend;
    return ir === target.ir && backend === target.backend
        ? target
        : ({ ...target, ir, backend } as OntologyBindingOptions<R>);
};

const contextIdentity = Table.make<unknown>({ name: "endpoint-context" });

class EndpointKey<T extends OntologyBindingOptions<unknown>> implements Equal.Equal {
    readonly identity;
    readonly hash: number;
    constructor(
        readonly ontology: string,
        readonly options: T,
        readonly context: Record<string, unknown> | undefined
    ) {
        // Context identity includes dates, maps, sets and undefined fields.
        const caller = context === undefined ? undefined : contextIdentity.encode(context);
        // A route usually has only one live owner. Hashing a backend or replica
        // walks the entire catalog and mutable service graph. Select a bucket
        // with the route and caller, then compare every binding option below
        // so a new owner or definition can coexist with the old one.
        this.hash = Hash.array([ontology, options.kind, caller]);
        this.identity = [
            ontology,
            options.kind,
            options.backend,
            options.kind === "replica"
                ? options.replica
                : options.kind === "cached-proxy"
                  ? options.cache
                  : undefined,
            options.ir,
            caller,
            options.authenticate,
            options.dangerouslyAllowInternalAccess,
            options.enableRealtime,
            options.upstreamErrors,
            options.deliveryStrategy,
            options.delivery,
            options.attachmentTransfers,
            options.traces,
        ];
    }
    [Hash.symbol]() {
        return this.hash;
    }
    [Equal.symbol](other: Equal.Equal) {
        return (
            other instanceof EndpointKey &&
            // Nested Equal.equals can hash even a shared reference to detect
            // cycles. These settings predate the key and cannot refer to it.
            this.identity.every(
                (value, index) =>
                    value === other.identity[index] || Equal.equals(value, other.identity[index])
            )
        );
    }
}

/** Supplied by HTTP bindings; worker routes use already authenticated contexts. */
export const OntologyTransportRequest = Context.Reference<Request | undefined>(
    "@party-stack/ontology-server/TransportRequest",
    { defaultValue: () => undefined }
);
export const OntologyTransportTarget = Context.Reference<string | undefined>(
    "@party-stack/ontology-server/TransportTarget",
    { defaultValue: () => undefined }
);
export const OntologyTransportBinding = Context.Reference<
    { readonly ontology: string; readonly bound: BoundEndpoint<unknown> } | undefined
>("@party-stack/ontology-server/TransportBinding", { defaultValue: () => undefined });
type Rpcs = RpcGroup.Rpcs<typeof OntologyRpcs>;
interface BoundEndpoint<R> {
    readonly follow?: (encoded: string) => Effect.Effect<BoundEndpoint<R>, BackendError, Scope.Scope | R>;
    readonly options: OntologyRpcServerOptions<R>;
    readonly handlers: Context.Context<Rpc.ToHandler<Rpcs> | OntologyErrorProjection>;
    readonly executionContext: Record<string, unknown> | undefined;
}

export const followReferences = <R>(root: BoundEndpoint<R>, path: string | undefined) =>
    path === undefined
        ? Effect.succeed(root)
        : root.follow
          ? root.follow(path)
          : Effect.fail(
                new BackendError({
                    operation: "ontology.open",
                    kind: "NotFound",
                    retryable: false,
                    message: "Resource not found.",
                })
            );

/** A transport-neutral dispatcher. The surrounding Scope owns its endpoint bindings. */
export interface OntologyServer<R = never> extends ErrorProjectionOptions {
    readonly _tag: "OntologyServer";
    readonly defaultOntology?: string;
    readonly bind: (
        ontology: string,
        request?: Request
    ) => Effect.Effect<BoundEndpoint<R>, BackendError, R | Scope.Scope>;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** A transport can also publish an already opened backend. A raw replica
 * endpoint is restricted to trusted peers with explicit internal access. */
export type OpenedOntologyRoute<R = never> = DistributiveOmit<
    OntologyBindingOptions<R>,
    "dangerouslyAllowInternalAccess" | "authenticate"
> & {
    readonly dangerouslyAllowInternalAccess?: never;
    readonly authenticate?: never;
};
export type OntologyRouteParams<Path extends string> = AddressParams<Path>;
/**
 * A route whose backend is acquired on demand. For each request the server authenticates the
 * caller, then asks for an already prepared backend. The host owns its lifetime.
 */
export interface OntologyRouteDeclaration<R = never, Path extends string = string> {
    /**
     * Allow internal commands (replica status, traces, outbox recovery, local-data deletion, owner
     * release) for every caller (`true`) or for callers whose context passes the predicate. A route
     * without an IR policy requires it, and then exposes raw backend capabilities and full error
     * messages. Replica routes require `true`.
     *
     * A caller allowed internal access also gets the original error when the route fails to open
     * (for example because its definition failed to load). A predicate can only allow that when
     * `authenticate` supplies the caller's context.
     */
    readonly dangerouslyAllowInternalAccess?: OntologyInternalAccess;
    /** Establish each request's context before the route opens. Without it, `open` supplies a fixed context. */
    readonly authenticate?: OntologyAuthenticate<R>;
    /** Acquire the route's backend and binding. */
    readonly open:
        | Effect.Effect<OpenedOntologyRoute<R>, BackendError, R | Scope.Scope>
        | ((
              params: OntologyRouteParams<Path>
          ) => Effect.Effect<OpenedOntologyRoute<R>, BackendError, R | Scope.Scope>);
}
/** Resolve a host binding per invocation. Only the application route may choose
 * a principal. The host owns reuse and the backend already enforces its policy. */
export interface HostedOntologyRoute<R = never, Path extends string = string> extends Pick<
    OntologyRpcServerOptions<R>,
    "enableRealtime" | "delivery" | "deliveryStrategy" | "attachmentTransfers"
> {
    readonly bind: (
        params: OntologyRouteParams<Path>,
        request?: Request
    ) => Effect.Effect<BoundOntology, BackendError, R | Scope.Scope>;
    readonly dangerouslyAllowInternalAccess?: never;
    readonly authenticate?: never;
}
export type OntologyRouteFactory<R = never, Path extends string = string> =
    | OntologyBindingOptions<R>
    | OntologyRouteDeclaration<R, Path>
    | HostedOntologyRoute<R, Path>;
export interface OntologyServerRoutes<R = never, Paths extends string = string> extends Omit<
    ErrorProjectionOptions,
    "errors"
> {
    /** Opt into client watches and replication sessions. Individual routes may override this default. */
    readonly enableRealtime?: boolean;
    readonly routes?: { readonly [Path in Paths]: OntologyRouteFactory<R, Path> };
    /** Advanced resolution for addresses outside the declared route table. */
    readonly resolve?: OntologyResolver<OntologyBindingOptions<R>, R>;
}

/** One public binding without a route table. Authentication precedes host acquisition. */
export interface HostedOntologyEndpoint<R = never> extends Omit<HostedOntologyRoute<R>, "bind"> {
    readonly bind: (request?: Request) => Effect.Effect<BoundOntology, BackendError, R | Scope.Scope>;
}
export type OntologyServerOptions<R = never> =
    | OntologyServerRoutes<R>
    | OntologyBindingOptions<R>
    | HostedOntologyEndpoint<R>;

/** Publish local replica administration to a trusted peer, e.g. a dedicated
 * device worker. The host can check in or forget partitions without this transport. */
export const replicaResolver =
    <R = never>(
        host: Pick<ReplicaHost, "get" | "forget">,
        settings: Pick<
            OntologyRpcServerOptions<R>,
            "deliveryStrategy" | "delivery" | "attachmentTransfers" | "enableRealtime"
        > & {
            readonly dangerouslyAllowInternalAccess: true;
        }
    ): OntologyResolver<OntologyBindingOptions<R>, R> =>
    (name) =>
        Effect.map(host.get(name), ({ ir, replica, backend, traces }) => ({
            ...settings,
            kind: "replica" as const,
            replica,
            backend,
            ir,
            traces,
            deleteLocalData: host.forget(name),
        }));

const isRouteDeclaration = <R>(factory: OntologyRouteFactory<R>): factory is OntologyRouteDeclaration<R> =>
    "open" in factory;

const allowsInternalAccess = (
    access: OntologyInternalAccess | undefined,
    context: Record<string, unknown> | undefined
) => {
    if (access === true) return true;
    if (typeof access !== "function" || context === undefined) return false;
    try {
        return access(context) === true;
    } catch {
        return false;
    }
};

const constructServer = Effect.fn("OntologyServer.make")(function* <R = never>(
    options: OntologyServerOptions<R>
) {
    const single = "kind" in options || "bind" in options;
    const settings: OntologyServerRoutes<R> = single ? {} : options;
    // Startup failures a route chose to show its caller in full; every other failure
    // before a route is bound gets the generic projection.
    const forwardedStartupErrors = new WeakSet<BackendError>();
    const matched = yield* makeAddressMatcher(settings.routes ?? {});
    // Share only transfer queues across calls. No view or request credentials
    // live on past their own scope, and an idle binding holds no registry.
    const uploads = yield* RcMap.make({ lookup: (_key: string) => Effect.sync(makeUploadRegistry<R>) });
    // Role composition is shared across authenticated bindings. Cache invalidation
    // belongs to the cache owner, rather than to an individual caller.
    const roles = yield* RcMap.make({
        lookup: (key: EndpointKey<OntologyBindingOptions<R>>) => prepareOntologyServer(key.options),
    });
    const endpoints = yield* RcMap.make({
        lookup: Effect.fnUntraced(function* (key: EndpointKey<OntologyBindingOptions<R>>) {
            const role = yield* RcMap.get(roles, new EndpointKey(key.ontology, key.options, undefined));
            const prepared = {
                ...role,
                ...key.options,
                enableRealtime: key.options.enableRealtime ?? settings.enableRealtime ?? false,
                backend: role.backend,
                ir: key.options.ir ?? role.ir,
            };
            const configured = yield* bindOntologyServer(
                prepared,
                key.context,
                key.options.dangerouslyAllowInternalAccess
            );
            return {
                options: configured,
                handlers: yield* Layer.buildWithScope(ontologyRpcHandlers(configured), yield* Effect.scope),
                executionContext:
                    prepared.kind === "owned" && (prepared.ir?.user || prepared.ir?.context?.type)
                        ? configured.context
                        : undefined,
            };
        }),
    });
    const authenticateRequest = (authenticate: OntologyAuthenticate<R>, request: Request | undefined) =>
        Effect.gen(function* () {
            if (!request)
                return yield* new BackendError({
                    operation: "ontology.authenticate",
                    kind: "InvalidConfiguration",
                    retryable: false,
                    message: "This ontology requires an HTTP authentication binding.",
                });
            const context = yield* authenticate(request);
            yield* Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Unknown))(context).pipe(
                Effect.mapError(
                    () =>
                        new BackendError({
                            operation: "ontology.authenticate",
                            kind: "InvalidConfiguration",
                            retryable: false,
                            message: "Authentication must return an ontology context.",
                        })
                )
            );
            return context;
        });
    const bind = Effect.fn("OntologyServer.bind")(function* (ontology: string, request?: Request) {
        if (!single) yield* name(ontology);
        const route = single ? undefined : yield* matched(ontology);
        const endpoint =
            "bind" in options ? options : route && "bind" in route.factory ? route.factory : undefined;
        if (endpoint) {
            const { enableRealtime, delivery, deliveryStrategy, attachmentTransfers } = endpoint;
            const session =
                "bind" in options
                    ? yield* options.bind(request)
                    : yield* (endpoint as HostedOntologyRoute<R>).bind(route!.params, request);
            if (!isBoundOntology(session))
                return yield* new BackendError({
                    operation: "server.bind",
                    kind: "InvalidConfiguration",
                    message: "Expected a projected ontology binding.",
                    retryable: false,
                });
            const prepare = Effect.fnUntraced(function* (view: BoundOntology) {
                const { backend, ir, context, replicaIdentity } = view;
                const key = contextIdentity.encode([
                    replicaIdentity,
                    route?.key,
                    backend.sourceId,
                    context,
                    yield* contractHash(ir),
                ]);
                const configuration: OntologyRpcServerOptions<R> = {
                    release: view.release,
                    replicaIdentity,
                    ir,
                    context,
                    backend,
                    errors: "projected",
                    authorize: authorizeHosted(view, enableRealtime ?? settings.enableRealtime ?? false),
                    enableRealtime: enableRealtime ?? settings.enableRealtime ?? false,
                    delivery,
                    deliveryStrategy,
                    attachmentTransfers: withUploadRegistry(
                        attachmentTransfers,
                        yield* RcMap.get(uploads, key)
                    ),
                };
                return {
                    options: configuration,
                    handlers: yield* Layer.buildWithScope(
                        ontologyRpcHandlers(configuration),
                        yield* Effect.scope
                    ),
                    executionContext: undefined,
                };
            });
            return {
                ...(yield* prepare(session)),
                follow: (encoded: string) => followPath(session, encoded).pipe(Effect.flatMap(prepare)),
            };
        }
        if (route && !("bind" in route.factory)) {
            const factory = route.factory;
            const { authenticate, dangerouslyAllowInternalAccess: access } = factory;
            const caller = authenticate ? yield* authenticateRequest(authenticate, request) : undefined;
            let binding: OntologyBindingOptions<R>;
            if (isRouteDeclaration(factory)) {
                const effect = typeof factory.open === "function" ? factory.open(route.params) : factory.open;
                const ready = yield* effect.pipe(
                    Effect.tapError((error) =>
                        Effect.sync(() => {
                            if (allowsInternalAccess(access, caller)) forwardedStartupErrors.add(error);
                        })
                    )
                );
                if (ready.kind === "replica" && access !== true)
                    return yield* new BackendError({
                        operation: "server.configure",
                        kind: "InvalidConfiguration",
                        retryable: false,
                        message: "Replica routes require dangerouslyAllowInternalAccess: true.",
                    });
                binding = {
                    ...ready,
                    authenticate,
                    dangerouslyAllowInternalAccess: access,
                } as OntologyBindingOptions<R>;
            } else binding = factory;
            const target = replicaGeneration(binding);
            const context = caller ?? (target.kind === "replica" ? target.replica.context : target.context);
            return yield* RcMap.get(endpoints, new EndpointKey(route.key, target, context));
        }
        const resolved = single
            ? (options as OntologyBindingOptions<R>)
            : settings.resolve
              ? yield* settings.resolve(ontology)
              : yield* Effect.fail(
                    new BackendError({
                        operation: "ontology.route",
                        kind: "NotFound",
                        retryable: false,
                        message: "Unknown ontology.",
                    })
                );
        const target = replicaGeneration(resolved);
        const context = target.authenticate
            ? yield* authenticateRequest(target.authenticate, request)
            : target.kind === "replica"
              ? target.replica.context
              : target.context;
        return yield* RcMap.get(endpoints, new EndpointKey(ontology, target, context));
    });
    const server: OntologyServer<R> = {
        _tag: "OntologyServer",
        defaultOntology: single ? "" : undefined,
        bind,
        // Failures before a route is bound: its IR policy is not known yet.
        errors: (error) =>
            forwardedStartupErrors.has(error) ? error : projectBackendError(error, "projected"),
        ir: settings.ir,
        upstreamErrors: settings.upstreamErrors,
    };
    // Preserve eager configuration validation for the single-ontology shorthand.
    if ("kind" in options && !options.authenticate) {
        const bound = yield* bind("");
        // Configuration is a binding, not a live reference to mutable app state.
        options = { ...options, context: bound.options.context } as OntologyBindingOptions<R>;
    }
    return server;
});

export const makeOntologyServer = constructServer as <R = never, const Paths extends string = string>(
    options: OntologyServerRoutes<R, Paths> | OntologyBindingOptions<R> | HostedOntologyEndpoint<R>
) => Effect.Effect<OntologyServer<Exclude<R, Scope.Scope>>, BackendError, R | Scope.Scope>;

/** One RPC server dispatches all targets, including calls in the same HTTP batch. */
export const ontologyServerDispatch = <R = never>(router: OntologyServer<R>) => {
    type Handler = RpcGroup.HandlersFrom<Rpcs>[Rpcs["_tag"]];
    const handlers = Object.fromEntries(
        [...OntologyRpcs.requests].map(([tag, rpc]) => {
            const invoke = (payload: never, request: Parameters<Handler>[1]) =>
                Effect.gen(function* () {
                    const ontology =
                        request.headers[ontologyHeader] ?? (yield* OntologyTransportTarget) ?? "";
                    const existing = yield* OntologyTransportBinding;
                    const root =
                        existing?.ontology === ontology
                            ? (existing.bound as BoundEndpoint<R>)
                            : yield* router.bind(ontology, yield* OntologyTransportRequest);
                    const bound = yield* followReferences(root, request.headers[referenceHeader]);
                    const handler = yield* OntologyRpcs.accessHandler(tag as Rpcs["_tag"]).pipe(
                        Effect.provideContext(bound.handlers)
                    );
                    const result = handler(payload, request) as
                        | Effect.Effect<unknown, BackendError, R>
                        | Stream.Stream<unknown, BackendError, R>;
                    const action = payload as { name?: string; invocation?: { name?: string } } | undefined;
                    const project = (error: BackendError) =>
                        projectBackendError(
                            error,
                            bound.options.errors,
                            errorContext(bound.options, action?.name ?? action?.invocation?.name)
                        );
                    return RpcSchema.isStreamSchema(rpc.successSchema)
                        ? (result as Stream.Stream<unknown, BackendError, R>).pipe(
                              Stream.mapError(project),
                              Stream.provideService(CurrentExecutionContext, bound.executionContext)
                          )
                        : (result as Effect.Effect<unknown, BackendError, R>).pipe(
                              Effect.mapError(project),
                              Effect.provideService(CurrentExecutionContext, bound.executionContext)
                          );
                }).pipe(Effect.mapError((error) => projectBackendError(error, router.errors)));
            return [
                tag,
                RpcSchema.isStreamSchema(rpc.successSchema)
                    ? (payload: never, request: Parameters<Handler>[1]) =>
                          Stream.unwrap(
                              invoke(payload, request).pipe(
                                  Effect.map((result) => result as Stream.Stream<unknown, BackendError, R>)
                              )
                          )
                    : (payload: never, request: Parameters<Handler>[1]) =>
                          Effect.scoped(
                              Effect.flatten(
                                  invoke(payload, request).pipe(
                                      Effect.map(
                                          (result) => result as Effect.Effect<unknown, BackendError, R>
                                      )
                                  )
                              )
                          ),
            ];
        })
    ) as unknown as {
        readonly [Procedure in Rpcs as Procedure["_tag"]]: Rpc.ToHandlerFn<Procedure, R | Scope.Scope>;
    };
    // Errors have already been projected for the selected ontology. Keep the
    // outer middleware for defect conversion without projecting them a second time.
    return Layer.merge(OntologyRpcs.toLayer(handlers), errorProjectionLayer({ errors: "forward" }));
};
