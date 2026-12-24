import {
    deploy as install,
    resolveRelease,
    type FunctionResolvers,
} from "@party-stack/ontology-backend/owned";
import { makeReplica } from "@party-stack/ontology-replica";
import { makeCachedProxy } from "@party-stack/ontology-replica/infrastructure";
import { immutableDefinition } from "@party-stack/ontology-spec";
import { SourcedOntologyReference } from "@party-stack/ontology-spec/effect";
import { contextPartition, resolveType } from "@party-stack/ontology-spec/utils";
import {
    compositionPlan,
    contractId,
    nodeContract,
    nodeOntology,
    readModuleState,
    revisionGuard,
    type ReleaseGraph,
    type ReleaseNode,
} from "@party-stack/ontology-storage/module";
import { Runtime, Runtimes } from "@party-stack/runtime";
import { Effect, RcMap, Schema, Scope } from "effect";
import { makeAdmission, type Admission } from "./admission.js";
import { makeHostProjector } from "./authorization.js";
import { boundOntology, CurrentModuleBindings, type FollowReference } from "./binding.js";
import { composeBackend, type ParentObject } from "./compose.js";
import {
    attempt,
    failure,
    identity,
    makeDeployments,
    protect,
    type Deployment,
    type Deployments,
} from "./deployments.js";
import { makeInstances } from "./instances.js";
import { validateContext } from "./policyDefinition.js";
import type { BoundOntology, Invocation, OntologyBinding, Provider, ProviderRequest } from "./binding.js";
import type { BackendError, OntologyBackendService } from "@party-stack/ontology-backend";
import type { ModuleContract, OntologyIR } from "@party-stack/ontology-spec";

type Values = Record<string, unknown>;
export interface HostOptions {
    /** Check the authenticated caller before opening a protected instance and on subsequent operations. */
    readonly authorize: (invocation: Invocation) => Effect.Effect<boolean, BackendError>;
    readonly deployments?: Deployments;
    readonly providers?: Readonly<Record<string, Provider>>;
    readonly functions?: FunctionResolvers;
    readonly idleRetentionMs?: number;
}
export interface Host {
    /** Store immutable build output without changing a running deployment. */
    readonly publish: Deployments["publish"];
    readonly current: Deployments["current"];
    readonly deploy: (
        name: string,
        release: ReleaseGraph | string,
        options?: { readonly expected?: number | null }
    ) => Effect.Effect<Deployment & { readonly changed: boolean }, BackendError>;
    readonly bind: <const C extends ModuleContract>(
        name: string,
        contract: C
    ) => Effect.Effect<OntologyBinding<C>, BackendError>;
}

const paramsFor = Effect.fnUntraced(function* (ir: OntologyIR, node: ReleaseNode, params?: Values) {
    const fields = Object.entries(node.params).map(([name, type]) => ({ name, type, displayName: name }));
    if ((!fields.length && params !== undefined) || (fields.length && !params))
        return yield* failure("InvalidRequest", "Unexpected or missing instance parameters.");
    if (!fields.length) return {};
    const checked = yield* validateContext(ir, params!, { kind: "struct", value: { fields } }).pipe(
        Effect.mapError(() => failure("InvalidRequest", "Invalid instance parameters."))
    );
    for (const field of fields) {
        const value = checked[field.name];
        if (typeof value === "number" && !Number.isSafeInteger(value))
            return yield* failure("InvalidRequest", "Invalid integer selector.");
    }
    return checked as Record<string, string | number | boolean>;
});
/** A child only receives the fields its contract declares. Unknown fields on the initial request fail. */
const delegateContext = (ir: OntologyIR, principal: Values) => {
    const type = ir.context?.type && resolveType(ir, ir.context.type);
    if (!type) return {};
    if (type.kind !== "struct") return principal;
    return Object.fromEntries(
        type.value.fields
            .filter((f) => Object.hasOwn(principal, f.name))
            .map((f) => [f.name, principal[f.name]])
    );
};

interface Path {
    readonly graph: ReleaseGraph;
    readonly deployment: Deployment;
    readonly node: string;
    readonly principal: Values;
    readonly params?: Values;
    readonly reference?: Invocation["reference"];
    /** Only crossing a reference introduces a new address. Imports inherit it. */
    readonly parentObject?: ParentObject;
    readonly rootOwner?: string;
    readonly inherited?: string;
    readonly lock: Admission;
    readonly parentAccess?: Effect.Effect<void, BackendError>;
}
const address = (path: Path, node: ReleaseNode, invocation: Invocation, shared: boolean) => {
    const { deployment, context, params } = invocation;
    const key = node.key.length
        ? contextPartition({ context: { partition: node.key.map((p) => [...p]) } }, context)
        : undefined;
    // Keep a tenant's children on the same storage owner. Provider-visible
    // namespaces distinguish documents, modules and per-principal caches.
    const rootOwner = path.rootOwner ?? identity([deployment.name, key]);
    // A named shared import is rooted at the deployment's partition, never at an
    // untrusted selector of an intervening child. Ordinary children inherit all keys.
    const parent = shared ? rootOwner : (path.inherited ?? rootOwner);
    const owner = path.parentObject
        ? identity([parent, path.reference!.id, key])
        : key !== undefined || Object.keys(node.params).length
          ? identity([parent, key, params])
          : parent;
    // A replica contains the authorized view and may also contain private queued
    // work. Two principals cannot reuse it merely because they share an authority.
    const partitionOwner = node.implementation.kind === "replica" ? identity([owner, path.principal]) : owner;
    const namespace = "host-" + identity([deployment.name, path.node, partitionOwner]);
    return { owner, rootOwner, partition: { namespace, owner: rootOwner } };
};

export const makeHost = Effect.fn("Host.make")(function* (
    options: HostOptions
): Effect.fn.Return<Host, BackendError, Scope.Scope | Runtimes> {
    const ttl = options.idleRetentionMs ?? 60_000;
    if (!Number.isSafeInteger(ttl) || ttl < 0)
        return yield* failure("InvalidConfiguration", "Invalid instance retention.");
    const runtimes = yield* Runtimes;
    const catalog =
        options.deployments ??
        makeDeployments(
            (yield* protect(runtimes.acquire({ namespace: "ontology-host", owner: "deployments" }))).tables
        );
    const activate = yield* makeInstances(ttl);
    const projectOntologyBackend = makeHostProjector();
    // A slow read in one installation cannot block another installation's rollout.
    const locks = yield* RcMap.make({ lookup: (_name: string) => makeAdmission() });
    let running = true;
    yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
            running = false;
        })
    );
    const providerFor = (name: string, version: string) => {
        const provided =
            options.providers && Object.hasOwn(options.providers, name) && options.providers[name];
        return provided && provided.version === version ? provided : undefined;
    };
    const deploy: Host["deploy"] = Effect.fn("Host.deploy")(function* (name, input, settings) {
        const release = typeof input === "string" ? input : yield* catalog.publish(input);
        const graph = yield* catalog.resolve(release);
        // Preflight all providers before publishing the new head. The storage
        // installation for each partition runs lazily at its first acquisition.
        for (const node of Object.values(graph.nodes)) {
            const impl = node.implementation;
            if (impl.kind === "external" && !providerFor(impl.name, impl.version))
                return yield* failure("InvalidConfiguration", "Missing pinned provider " + impl.name);
        }
        for (const bundle of Object.values(graph.releases)) yield* resolveRelease(bundle, options.functions);
        return yield* Effect.scoped(
            Effect.flatMap(RcMap.get(locks, name), (lock) =>
                lock.write(catalog.activate(name, release, settings?.expected))
            )
        );
    });

    const open = Effect.fn("Host.get")(function* (
        path: Path
    ): Effect.fn.Return<
        { view: BoundOntology; check: Effect.Effect<void, BackendError>; follow: FollowReference },
        BackendError,
        Scope.Scope
    > {
        const { graph, deployment, principal, lock } = path;
        const node = graph.nodes[path.node]!;
        const ir = nodeOntology(graph, node);
        const context = immutableDefinition(
            yield* validateContext(ir, path.node === graph.root ? principal : delegateContext(ir, principal))
        );
        const params = immutableDefinition(yield* paramsFor(ir, node, path.params));
        const actor = path.node === graph.root ? context : principal;
        const parts = JSON.parse(path.node) as (string | null)[];
        const shared = parts.length === 2 && parts[0] === "shared";
        const reference = shared ? undefined : path.reference;
        const invocation: Invocation = Object.freeze({
            node: path.node,
            deployment,
            context,
            principal: actor,
            ontology: ir,
            params,
            ...(reference && { reference }),
        });
        let live = true;
        yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
                live = false;
            })
        );
        let dependency: Effect.Effect<void, BackendError> | undefined;
        const access = Effect.gen(function* () {
            if (!running || !live)
                return yield* failure("SessionExpired", "This ontology binding has been released.");
            if (path.parentAccess) yield* path.parentAccess;
            if (!(yield* options.authorize(invocation)))
                return yield* failure("Forbidden", "Access to this instance was denied.");
            if (dependency) yield* dependency;
        });
        // Each path belongs to one generation. Fence it once per operation,
        // then verify the whole chain of grants in the same admission.
        const check = catalog.check(deployment).pipe(Effect.andThen(access));
        yield* check;
        const { owner, rootOwner, partition } = address(path, node, invocation, shared);
        const child = (target: string, selector?: Values) =>
            check.pipe(
                Effect.andThen(
                    open({
                        graph,
                        deployment,
                        node: target,
                        lock,
                        parentAccess: access,
                        params: selector,
                        principal: actor,
                        reference,
                        rootOwner,
                        inherited: owner,
                    })
                )
            );
        const bindings: ProviderRequest["bindings"] = Object.fromEntries(
            Object.entries(node.imports).map(([slot, edge]) => [
                slot,
                Object.freeze({
                    contractId: edge.contract,
                    get: (selector?: Values) => Effect.map(child(edge.target, selector), ({ view }) => view),
                }),
            ])
        );
        const request: ProviderRequest = Object.freeze({
            ...invocation,
            bindings: Object.freeze(bindings),
            partition,
        });
        const guard = {
            check,
            run: <A, R>(eff: Effect.Effect<A, BackendError, R>) =>
                lock.read(
                    check.pipe(
                        Effect.andThen(eff),
                        Effect.provideService(CurrentModuleBindings, request.bindings)
                    ),
                    path.node !== graph.root
                ),
        };
        const impl = node.implementation;
        let backend: OntologyBackendService;
        let source = ir;
        let upstreamFollow: FollowReference | undefined;
        let surface = node.exports ? nodeContract(graph, path.node).ontology : undefined;
        if (impl.kind === "composed") {
            const parent = impl.fromParent ? path.parentObject : undefined;
            if (impl.fromParent && parent?.source.objectType !== impl.fromParent)
                return yield* failure("NotFound", "Resource not found.");
            const sources = new Map(
                yield* Effect.forEach(Object.entries(node.imports), ([slot, edge]) =>
                    Effect.map(child(edge.target), (opened) => [slot, opened] as const)
                )
            );
            const composed = composeBackend(request, compositionPlan(node), sources, parent);
            surface = composed.visible(surface ?? ir);
            backend = composed.backend;
            upstreamFollow = composed.follow;
        } else if (impl.kind === "external") {
            const provider = providerFor(impl.name, impl.version);
            if (!provider) return yield* failure("InvalidConfiguration", "Pinned provider unavailable.");
            // A provider starting inside another handler must see only its own imports.
            backend = yield* provider
                .open(request)
                .pipe(Effect.provideService(CurrentModuleBindings, request.bindings));
        } else if (impl.kind === "owned") {
            const instance = yield* activate(
                deployment,
                partition,
                (runtime) =>
                    Effect.gen(function* () {
                        // Read the storage fence before rechecking the head. An old
                        // process cannot replace a newer physical installation.
                        const current = yield* protect(readModuleState(runtime.tables, runtime.namespace));
                        yield* catalog.check(deployment);
                        const installed = yield* install(graph.releases[impl.release]!, {
                            ...options.functions,
                            expected: current ? revisionGuard(current) : null,
                        });
                        return { backend: yield* installed.open, ir };
                    }).pipe(Effect.provideService(Runtime, runtime)),
                impl.storage
            );
            // Memory receipts cannot deduplicate retries after the instance exits.
            backend = impl.storage
                ? {
                      ...instance.backend,
                      supportsIdempotency: false,
                      actionCapabilities: instance.backend.actionCapabilities?.map((a) => ({
                          ...a,
                          supportsIdempotency: false,
                      })),
                  }
                : instance.backend;
        } else {
            // Acquire the upstream in the activation's scope, not the first request's scope.
            const upstream = node.imports.upstream!;
            const cached = yield* activate(deployment, partition, (runtime) =>
                Effect.gen(function* () {
                    // The first request can end long before this cache is evicted.
                    // Retain the installation lock for as long as the upstream is live.
                    const upstreamLock = yield* RcMap.get(locks, deployment.name);
                    const {
                        view,
                        check: checkUpstream,
                        follow,
                    } = yield* open({
                        graph,
                        lock: upstreamLock,
                        deployment,
                        node: upstream.target,
                        principal: actor,
                        params: Object.keys(params).length ? params : undefined,
                        reference,
                        inherited: owner,
                        rootOwner,
                    });
                    const replica = yield* makeReplica({
                        definition: { kind: "static", ir: view.ir },
                        context: view.context,
                        backend: view.backend,
                        onDefinitionChange: "reset",
                    });
                    const cache = yield* makeCachedProxy({ replica, backend: view.backend });
                    return { backend: cache, ir: view.ir, check: checkUpstream, follow };
                }).pipe(Effect.provideService(Runtime, runtime))
            );
            backend = cached.backend;
            source = cached.ir;
            dependency = cached.check;
            upstreamFollow = cached.follow;
            yield* check;
        }
        if (!source.policy) surface ??= source;
        const projected = yield* projectOntologyBackend(
            { backend, ir: source, surface, context, guard },
            impl.kind === "owned" ? "owned" : "upstream"
        );
        yield* check;
        const follow: FollowReference = (ref, outer) => {
            // Each hop keeps its own invocation and grant. Never consult an
            // idle cache alone when deciding whether a handle is still valid.
            const read = Effect.gen(function* () {
                if (outer) yield* outer;
                yield* access;
                return yield* projected.verify(ref);
            }).pipe(Effect.provideService(CurrentModuleBindings, request.bindings));
            const grant = Effect.asVoid(read);
            if (upstreamFollow) return upstreamFollow(ref, grant);
            return Effect.gen(function* () {
                // open checks the parent grant both before allocating and
                // after activation, even if the target is already warm.
                const targets = node.references ?? {};
                const target = Object.hasOwn(targets, ref.ontology) && targets[ref.ontology];
                const source = ref.source;
                const type = projected.view.ir.objectTypes.find((t) => t.name === source?.objectType);
                if (!target || !source || !type) return yield* failure("NotFound", "Resource not found.");
                const child = yield* open({
                    graph,
                    deployment,
                    node: target,
                    lock,
                    principal: actor,
                    parentAccess: grant,
                    parentObject: {
                        source,
                        type,
                        read,
                        watch: () => projected.watchSource(source.objectType),
                        refresh: () => projected.refreshSource(source.objectType),
                        handles: { attachments: backend.attachments, encrypted: backend.encrypted },
                    },
                    reference: Object.freeze({ ontology: ref.ontology, id: ref.id }),
                    rootOwner,
                    inherited: owner,
                });
                return child.view;
            });
        };
        const view = boundOntology({
            ...projected.view,
            ontologies: Object.freeze({
                open: (value) =>
                    guard.run(
                        Schema.decodeUnknownEffect(SourcedOntologyReference)(value).pipe(
                            Effect.mapError(() => failure("NotFound", "Resource not found.")),
                            Effect.flatMap((ref) => follow(immutableDefinition(ref)))
                        )
                    ),
            }),
        });
        return { view, check, follow };
    });

    const bind = <const C extends ModuleContract>(name: string, contract: C) =>
        Effect.gen(function* () {
            const expected = yield* attempt(() => contractId(contract), "Invalid binding contract.");
            const lookup = Effect.gen(function* () {
                const deployment = Object.freeze(yield* catalog.current(name));
                const graph = yield* catalog.resolve(deployment.release);
                if (nodeContract(graph).id !== expected)
                    return yield* failure("SchemaMismatch", "The deployment does not satisfy this binding.");
                return { deployment, graph };
            });
            yield* lookup;
            const get = (context: Values, params?: Values) =>
                Effect.flatMap(RcMap.get(locks, name), (lock) =>
                    lock.read(
                        Effect.gen(function* () {
                            const { deployment, graph } = yield* lookup;
                            const { view } = yield* open({
                                deployment,
                                lock,
                                graph,
                                node: graph.root,
                                principal: context,
                                params,
                            });
                            return view;
                        })
                    )
                );
            return { get } as OntologyBinding<C>;
        });
    return { publish: catalog.publish, current: catalog.current, deploy, bind };
});
