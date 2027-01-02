import { BackendError, classifyBackendFailure } from "@party-stack/ontology-backend";
import { SourcedOntologyReference } from "@party-stack/ontology-spec/effect";
import { equalValues } from "@party-stack/ontology-spec/query/ir";
import { replicaOwner } from "@party-stack/ontology-spec/utils";
import { ontologyDefinitionSignature } from "@party-stack/ontology-storage";
import { digestBytes, digestBytesSync } from "@party-stack/ontology-storage/blobs";
import { contractId } from "@party-stack/ontology-storage/module";
import { Table } from "@party-stack/ontology-storage/tables";
import { Runtime, Platform } from "@party-stack/runtime";
import { Effect, Exit, RcMap, Schema, Scope, Tracer, Stream } from "effect";
import { makeLiveDefinition } from "./definition.js";
import { makeReplicaResource } from "./live.js";
import { makeReplicaOntologyView } from "./view.js";
import type {
    OntologyReplicaOptions,
    OntologyReplica,
    OntologyDefinition,
    ReferenceContract,
    ReferencedReplica,
    OntologyEffects,
    EffectOntologyReplica,
} from "../live/OntologyReplica.js";
import type { OntologyEndpoint } from "@party-stack/ontology-server/rpc";
import type { OntologyReference } from "@party-stack/ontology-spec";
/** Native acquisition. Runtime, backend, collections and replica fibers share the caller's Scope. */
export const makeOntologyResource = Effect.fn("Ontology.acquire")(function* <
    Ontology extends OntologyDefinition = OntologyDefinition,
    Context extends Record<string, unknown> = Record<string, unknown>,
>(opts: OntologyReplicaOptions<Context>) {
    const scope = yield* Scope.fork(yield* Effect.scope);
    const opened = Effect.gen(function* () {
        // Close views/replication first, then transport, then local platform storage.
        const platformScope = yield* Scope.fork(scope);
        const transportScope = yield* Scope.fork(scope);
        const remote = opts.client
            ? yield* Scope.provide(
                  Effect.isEffect(opts.client) ? opts.client : Effect.succeed(opts.client),
                  transportScope
              )
            : undefined;
        const client =
            remote && "ontology" in remote
                ? yield* Scope.provide(remote.ontology(opts.ontology), transportScope)
                : remote;
        const ir = opts.ir ?? client?.ir;
        if (!ir)
            return yield* new BackendError({
                operation: "ontology.create",
                kind: "InvalidConfiguration",
                retryable: false,
                message: "Supply an ontology definition when the server does not describe one.",
            });
        if (client && opts.ir && client.definitionHash) {
            const signature = yield* Effect.try({
                try: () => ontologyDefinitionSignature(ir),
                catch: (cause) =>
                    new BackendError({
                        operation: "ontology.create",
                        kind: "InvalidConfiguration",
                        retryable: false,
                        message: "Invalid client ontology definition.",
                        cause,
                    }),
            });
            const hash = yield* digestBytes({
                type: "application/json",
                stream: Stream.make(new TextEncoder().encode(signature)),
            }).pipe(
                Effect.mapError(
                    (cause) =>
                        new BackendError({
                            operation: "ontology.create",
                            kind: "Internal",
                            retryable: false,
                            message: "Could not identify the client definition.",
                            cause,
                        })
                )
            );
            if (hash !== client.definitionHash)
                return yield* new BackendError({
                    operation: "ontology.create",
                    kind: "SchemaMismatch",
                    retryable: false,
                    message: "Server definition differs from this client.",
                });
        }
        if (client?.context && opts.context && !equalValues(client.context, opts.context))
            return yield* new BackendError({
                operation: "ontology.create",
                kind: "InvalidConfiguration",
                retryable: false,
                message: "Client context differs from the authenticated server context.",
            });
        const ontologyId =
            opts.id ??
            (client?.address
                ? "ontology-" +
                  digestBytesSync(
                      new TextEncoder().encode(
                          identity.encode([
                              client.address,
                              client.sourceId,
                              client.description.replicaIdentity?.key ?? replicaOwner(client.context ?? {}),
                          ])
                      )
                  )
                : client
                  ? JSON.stringify(["source", client.sourceId])
                  : "default");
        const context = (client?.context ?? opts.context ?? {}) as Context;
        const owner = yield* Effect.try({
            try: () =>
                client?.description.replicaIdentity
                    ? "hosted:" + client.description.replicaIdentity.key
                    : replicaOwner(context),
            catch: (cause) =>
                new BackendError({
                    operation: "runtime.partition",
                    kind: "InvalidConfiguration",
                    message: "Invalid context partition.",
                    retryable: false,
                    cause,
                }),
        });
        const runtime = yield* Scope.provide(
            Effect.flatMap(Platform, (platform) => platform.acquire({ owner, namespace: ontologyId })),
            platformScope
        );
        const resources = yield* Scope.fork(yield* Effect.scope);
        return yield* Scope.provide(
            Effect.gen(function* () {
                const backend =
                    client?.backend ??
                    (yield* (
                        Effect.isEffect(opts.backend) ? opts.backend : Effect.succeed(opts.backend!)
                    ).pipe(Effect.provideService(Runtime, runtime)));
                const host = yield* makeReplicaResource({
                    backend,
                    hydrate: opts.hydrate,
                    accessRevision: client?.description.replicaIdentity?.access,
                    ir,
                    traceRecording: opts.traceRecording,
                    context,
                    writes: opts.writes,
                    live: opts.live,
                    demand: opts.demand,
                    maxOverfetchFactor: opts.maxOverfetchFactor,
                    maxUnboundedRows: opts.maxUnboundedRows,
                    cache: opts.cache,
                    authentication: opts.authentication,
                    onDefinitionChange: opts.onDefinitionChange ?? (client ? "reset" : undefined),
                }).pipe(Effect.provideService(Runtime, runtime));
                const definition = yield* makeLiveDefinition(client);
                const open = client && (yield* makeReferenceViews(client, opts, ontologyId));
                const close = Scope.close(scope, Exit.void);
                const view = yield* Effect.cached(
                    Scope.provide(
                        makeReplicaOntologyView({
                            ir,
                            context,
                            replica: host.replica,
                            writes: opts.writes,
                            attachments: host.attachments,
                            open,
                            systemBackend: client?.systemBackend,
                            diagnosticLabel: opts.label,
                            parentDiagnostics:
                                client && (backend.speculative || opts.parent)
                                    ? {
                                          label: opts.parent?.label ?? "Parent",
                                          role: "host",
                                          location: opts.parent?.location,
                                          replica: client.operations.replicaMonitor,
                                          traces: client.operations.traces,
                                      }
                                    : undefined,
                            traces: host.traces,
                        }).pipe(Effect.provideService(Runtime, runtime), (work) =>
                            host.traces
                                ? work.pipe(Effect.provideService(Tracer.Tracer, host.traces.tracer))
                                : work
                        ),
                        resources
                    ).pipe(
                        Effect.map(
                            (view) =>
                                ({
                                    ...view,
                                    definition,
                                    cleanup: () => Effect.runPromise(close),
                                }) as unknown as OntologyReplica<Ontology>
                        )
                    )
                );
                return { ...host, ir, context, close, view };
            }),
            resources
        );
    });
    return yield* Scope.provide(opened, scope).pipe(
        Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void))
    );
});

export type OntologyResource = Effect.Success<ReturnType<typeof makeOntologyResource>>;

const referenceKey = Schema.fromJsonString(SourcedOntologyReference);
const identity = Table.make<unknown>({ name: "ontology-children" });
const unavailable = (kind: "NotFound" | "SchemaMismatch" | "SessionExpired") =>
    new BackendError({
        operation: "ontology.open",
        kind,
        retryable: false,
        message:
            kind === "SchemaMismatch" ? "Unexpected ontology contract." : "This reference is unavailable.",
    });

/** Each distinct property grant owns its client-side cache. A second grant
 * may be revoked independently even when both open the same remote instance. */
const makeReferenceViews = Effect.fnUntraced(function* (
    client: OntologyEndpoint,
    parent: OntologyReplicaOptions,
    namespace: string
): Effect.fn.Return<OntologyEffects["open"], never, Scope.Scope | Platform> {
    const owner = yield* Effect.scope;
    const platform = yield* Platform;
    const children = yield* RcMap.make({
        lookup: Effect.fnUntraced(function* (key: string) {
            const ref = Schema.decodeUnknownSync(referenceKey)(key);
            const target = yield* client.open(ref);
            const path = identity.encode([
                namespace,
                client.sourceId,
                client.description.replicaIdentity?.key ?? replicaOwner(client.context ?? {}),
                key,
                target.sourceId,
                target.description.replicaIdentity?.key ?? replicaOwner(target.context ?? {}),
            ]);
            // A contract mismatch must not start a local outbox. Share one
            // lazy view in the entry's scope only after a successful check.
            const scope = yield* Effect.scope;
            const view = yield* Effect.cached(
                makeOntologyResource({
                    client: Effect.succeed(target),
                    id: "ontology-" + digestBytesSync(new TextEncoder().encode(path)),
                    live: parent.live,
                    // Keep resource limits. Pinned indexes, local handlers and
                    // migration programs belong to the parent's own definition.
                    cache: parent.cache && {
                        ...parent.cache,
                        indexes: { maxIdleMs: parent.cache.indexes?.maxIdleMs },
                    },
                    onDefinitionChange:
                        typeof parent.onDefinitionChange === "string" ? parent.onDefinitionChange : undefined,
                    demand: parent.demand,
                    authentication: parent.authentication,
                    maxOverfetchFactor: parent.maxOverfetchFactor,
                    maxUnboundedRows: parent.maxUnboundedRows,
                    traceRecording: parent.traceRecording,
                }).pipe(
                    Effect.flatMap((resource) => resource.view),
                    Effect.provideService(Platform, platform),
                    Scope.provide(scope)
                )
            );
            return { target, view, fresh: true };
        }),
    });
    const open = Effect.fn("Ontology.openReference")(function* <
        const Id extends string,
        Inferred extends OntologyDefinition,
        Model extends OntologyDefinition = Inferred,
    >(
        ref: OntologyReference<Id, Inferred>,
        contract?: ReferenceContract<Id, Model>
    ): Effect.fn.Return<
        EffectOntologyReplica<Model> & { readonly view: ReferencedReplica<Model> },
        BackendError,
        Scope.Scope
    > {
        if (owner.state._tag === "Closed") return yield* unavailable("SessionExpired");
        const key = yield* Schema.encodeUnknownEffect(referenceKey)(ref).pipe(
            Effect.mapError(() => unavailable("NotFound"))
        );
        const lease = yield* Scope.fork(yield* Effect.scope);
        return yield* Effect.gen(function* () {
            const child = yield* Scope.provide(RcMap.get(children, key), lease);
            // Reuse local maintenance only after rechecking the live grant.
            if (!child.fresh) yield* child.target.definition.refresh;
            child.fresh = false;
            if (
                contract &&
                !(yield* Effect.try({
                    try: () => !!child.target.ir && contractId(contract) === contractId(child.target.ir),
                    catch: () => unavailable("SchemaMismatch"),
                }))
            )
                return yield* unavailable("SchemaMismatch");
            const view = {
                ...(yield* child.view),
                address: child.target.address,
                cleanup: () => Effect.runPromise(Scope.close(lease, Exit.void)),
            } as unknown as ReferencedReplica<Model>;
            return { ...view.effect, view };
        }).pipe(
            Effect.mapError((error) => classifyBackendFailure("ontology.open", error)),
            Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(lease, exit) : Effect.void))
        );
    });
    return open;
});
