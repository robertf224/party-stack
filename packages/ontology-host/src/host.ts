import {
    deploy as install,
    bindInvocation,
    preflightRelease,
    resolveRelease,
    type FunctionResolvers,
    type ObserveInputs,
} from "@party-stack/ontology-backend/owned";
import { makeReplica } from "@party-stack/ontology-replica";
import { makeCachedProxy } from "@party-stack/ontology-replica/infrastructure";
import { immutableDefinition } from "@party-stack/ontology-spec";
import { SourcedOntologyReference } from "@party-stack/ontology-spec/effect";
import { callerType, replicaOwner, resolveType, userId, type UserId } from "@party-stack/ontology-spec/utils";
import {
    compositionPlan,
    contractId,
    nodeContract,
    nodeOntology,
    readModuleState,
    revisionGuard,
    satisfiesModuleVersion,
    type ReleaseGraph,
    type ReleaseNode,
} from "@party-stack/ontology-storage/module";
import { Runtime, Platform } from "@party-stack/runtime";
import { Effect, RcMap, Schema, Scope } from "effect";
import { makeAdmission, type Admission } from "./admission.js";
import { exposeBinding, makeHostProjector } from "./authorization.js";
import { CurrentInvocation, type FollowReference, type InvocationImport } from "./binding.js";
import { composeBackend } from "./compose.js";
import {
    attempt,
    failure,
    identity,
    makeDeployments,
    protect,
    type Deployment,
    type Deployments,
} from "./deployments.js";
import {
    bindEgress,
    backgroundEgress,
    functionDestinations,
    localEgress,
    egressPins,
    egressCatalog,
    type LocalEgress,
    type EgressCheck,
    type EgressProvider,
    type OwnedEgressProvider,
} from "./egress.js";
import { makeInstances } from "./instances.js";
import { isolatedJavaScript } from "./isolated.js";
import { makeParentObject, type ReferenceGrant } from "./parentObject.js";
import { describePlan, type DeploymentPlan } from "./plan.js";
import { validateContext } from "./policyDefinition.js";
import { replicaBackend } from "./replica.js";
import {
    activateSubscriptions,
    openModuleOutput,
    checkInstallation,
    prepareActions,
    requiresPersistence,
} from "./subscriptions.js";
import type {
    BoundOntology,
    Invocation,
    OntologyBinding,
    BackendAdapter,
    InstanceRequest,
    ReferenceSnapshot,
} from "./binding.js";
import type { BackendError, OntologyBackendService } from "@party-stack/ontology-backend";
import type { ModuleContract, EgressReference, OntologyIR } from "@party-stack/ontology-spec";

type Values = Record<string, unknown>;
export interface HostOptions extends FunctionResolvers {
    readonly deployments?: Deployments;
    /** Target-local drivers keyed by adapter binding name. The same ontology can use several. */
    readonly adapters?: Readonly<Record<string, BackendAdapter>>;
    readonly egress?: Readonly<Record<string, EgressProvider | OwnedEgressProvider>>;
    readonly idleRetentionMs?: number;
}
/** Trusted input from authentication, never from a release or RPC argument. */
interface Installer {
    readonly user: UserId;
}
export interface Host {
    /** Store immutable build output without changing a running deployment. */
    readonly publish: Deployments["publish"];
    readonly current: Deployments["current"];
    /** Validate the entire graph against the current target, without activating it. */
    readonly plan: (
        name: string,
        release: ReleaseGraph | string,
        installer?: Installer
    ) => Effect.Effect<DeploymentPlan, BackendError>;
    readonly deploy: (
        ...args:
            | [plan: DeploymentPlan, installer?: Installer]
            | [
                  name: string,
                  release: ReleaseGraph | string,
                  options?: { readonly expected?: number | null; readonly user?: UserId },
              ]
    ) => Effect.Effect<Deployment & { readonly changed: boolean }, BackendError>;
    readonly bind: <const C extends ModuleContract>(
        name: string,
        contract: C
    ) => Effect.Effect<OntologyBinding<C>, BackendError>;
}

/** A child only receives the fields its contract declares. Unknown fields on the initial request fail. */
const delegateContext = (ir: OntologyIR, principal: Values) => {
    const caller = callerType(ir);
    const type = caller && resolveType(ir, caller);
    if (!type) return {};
    if (type.kind !== "struct") return principal;
    return Object.fromEntries(
        type.value.fields
            .filter((f) => Object.hasOwn(principal, f.name))
            .map((f) => [f.name, principal[f.name]])
    );
};

interface Frame {
    readonly path: Path;
    readonly child: (target: string) => Path;
}
type Edge = ReleaseNode["imports"][string];
interface Path {
    readonly enclosing?: Frame;
    readonly graph: ReleaseGraph;
    readonly deployment: Deployment;
    readonly node: string;
    readonly principal: Values;
    readonly reference?: Invocation["reference"];
    /** Only crossing a reference introduces a new address. Imports inherit it. */
    readonly crossed?: true;
    readonly grant?: ReferenceGrant;
    /** Nearest physical isolation boundary, independent of the reference path. */
    readonly storageOwner?: string;
    readonly inherited?: string;
    readonly lock: Admission;
    readonly parentAccess?: Effect.Effect<void, BackendError>;
}
// A private reference and the backend it opens must use the same identity.
const address = (path: Path) =>
    attempt(() => {
        const { deployment, graph, principal } = path;
        const node = graph.nodes[path.node]!;
        // Preserve the physical keys of existing installations without context selectors.
        const parent = path.inherited ?? identity([deployment.name, undefined]);
        const owner = path.crossed ? identity([parent, path.reference!.id, undefined]) : parent;
        // An active intermediate cache belongs to one exact authorization. A
        // device keeps its outbox across changes in claims, but drops old rows.
        const partitionOwner =
            node.implementation.kind === "upstream" && node.implementation.mode !== "proxy"
                ? identity([owner, principal])
                : owner;
        const id = identity([deployment.name, path.node, partitionOwner]);
        const key = identity([deployment.name, path.node, owner, replicaOwner(principal)]);
        const storage =
            node.implementation.kind === "owned" ? (node.implementation.storage ?? "isolated") : undefined;
        // A pure composition creates no store. Its imported writing and
        // presence implementations inherit the nearest enclosing workspace.
        const placement = typeof storage === "object" ? storage.layout : storage;
        const storageOwner = path.crossed && placement === "isolated" ? owner : (path.storageOwner ?? parent);
        const layout = placement === "pooled" ? identity([deployment.name, path.node]) : undefined;
        return {
            id,
            owner,
            key,
            partition: { namespace: "host-" + id, owner: storageOwner, ...(layout && { layout }) },
        };
    }, "Invalid ontology identity.");

/** A verified account may be private to the host. Only the reserved user
 * field can be omitted from the root schema. Extra claims still fail closed. */
const rootContext = Effect.fnUntraced(function* (ir: OntologyIR, input: Values) {
    const hidden = !ir.user;
    if (hidden && input && Object.hasOwn(input, "user")) {
        const { user, ...visible } = input;
        const context = yield* validateContext(ir, visible);
        return { context, actor: user === undefined ? context : { ...context, user } };
    }
    const context = yield* validateContext(ir, input);
    return { context, actor: context };
});

// Cache verified code only. Never retain the first actor, environment or open
// backend here. A failed import can be retried, including on another host.
function makeAdapterLoader(load: FunctionResolvers["loadJavaScript"]) {
    const modules = new WeakMap<ReleaseGraph, Map<string, Readonly<Record<string, unknown>>>>();
    return Effect.fnUntraced(function* (
        graph: ReleaseGraph,
        impl: Extract<ReleaseNode["implementation"], { artifact: string }>
    ) {
        if (!load) return yield* failure("InvalidConfiguration", "No JavaScript loader for adapter.");
        let entries = modules.get(graph);
        if (!entries) {
            entries = new Map();
            modules.set(graph, entries);
        }
        let exports = entries.get(impl.artifact);
        if (!exports) {
            exports = yield* load({
                kind: "adapter",
                id: impl.artifact,
                source: graph.artifacts![impl.artifact]!,
            });
            entries.set(impl.artifact, exports);
        }
        const fn = Object.hasOwn(exports, impl.export) ? exports[impl.export] : undefined;
        if (typeof fn !== "function")
            return yield* failure("InvalidConfiguration", "Missing adapter export " + impl.export + ".");
        return fn as BackendAdapter["open"];
    });
}

export const makeHost = Effect.fn("Host.make")(function* (
    options: HostOptions = {}
): Effect.fn.Return<Host, BackendError, Scope.Scope | Platform> {
    // Reject stale JavaScript callers rather than silently ignoring an admission policy.
    for (const key of Object.keys(options))
        if (
            ![
                "deployments",
                "adapters",
                "egress",
                "loadJavaScript",
                "externalFunctions",
                "externalActions",
                "idleRetentionMs",
            ].includes(key)
        )
            return yield* failure("InvalidConfiguration", "Unknown host option " + key + ".");
    const ttl = options.idleRetentionMs ?? 60_000;
    if (!Number.isSafeInteger(ttl) || ttl < 0)
        return yield* failure("InvalidConfiguration", "Invalid instance retention.");
    const platform = yield* Platform;
    const catalog =
        options.deployments ??
        makeDeployments(
            (yield* protect(platform.acquire({ namespace: "ontology-host", owner: "deployments" }))).tables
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
    const adapters = new Map(
        Object.entries(options.adapters ?? {}).map(
            ([name, driver]) => [name, { open: driver.open.bind(driver), version: driver.version }] as const
        )
    );
    if (platform.executor && options.loadJavaScript)
        return yield* failure(
            "InvalidConfiguration",
            "An isolated platform cannot load JavaScript in the host."
        );
    const execution: FunctionResolvers = {
        loadJavaScript: platform.executor ? isolatedJavaScript(platform.executor) : options.loadJavaScript,
        externalFunctions: options.externalFunctions,
        externalActions: options.externalActions,
    };
    const loadAdapter = makeAdapterLoader(execution.loadJavaScript);
    const registry = yield* attempt(() => egressCatalog(options.egress), "Invalid egress provider.");
    const planned = new WeakMap<DeploymentPlan, ReleaseGraph>();
    const prepare = Effect.fnUntraced(function* (
        input: ReleaseGraph | string,
        installedBy?: Deployment["installedBy"]
    ) {
        const graph = yield* typeof input === "string" ? catalog.resolve(input) : catalog.inspect(input);
        const versions = new Map<string, string>();
        for (const node of Object.values(graph.nodes)) {
            if (
                node.implementation.kind === "owned" &&
                typeof node.implementation.storage === "object" &&
                !platform.stores?.has(node.implementation.storage.store)
            )
                return yield* failure(
                    "InvalidConfiguration",
                    "Missing storage for " + node.implementation.storage.store + "."
                );
            if (node.implementation.kind === "owned") {
                const { manifest } = graph.releases[node.implementation.release]!;
                if (requiresPersistence(manifest) && node.implementation.storage === "memory")
                    return yield* failure(
                        "InvalidConfiguration",
                        "A scheduled action needs persistent storage."
                    );
                yield* checkInstallation(manifest, installedBy);
            }
            if (node.implementation.kind !== "adapter") continue;
            if ("artifact" in node.implementation) {
                if (!execution.loadJavaScript)
                    return yield* failure(
                        "InvalidConfiguration",
                        "A JavaScript loader is required for packaged adapters."
                    );
                continue;
            }
            const id = node.implementation.name;
            const version = adapters.get(id)?.version;
            if (!version?.trim())
                return yield* failure("InvalidConfiguration", "Missing provider for " + id + ".");
            versions.set(id, version);
        }
        const pins = versions.size ? Object.freeze(Object.fromEntries(versions)) : undefined;
        const egress = yield* attempt(
            () => egressPins(graph, registry),
            "An egress requirement is unsatisfied."
        );
        return { graph, pins, egress };
    });
    // A plan describes the identity that reviewed it. Possession of the plan
    // does not grant authority to deploy under that identity.
    const installer = (user?: UserId) =>
        user === undefined ? Effect.succeed(undefined) : attempt(() => userId(user), "Invalid installer.");
    const plan: Host["plan"] = Effect.fn("Host.plan")(function* (name, input, actor) {
        const installedBy = yield* installer(actor?.user);
        const { graph, pins, egress } = yield* prepare(input, installedBy);
        for (const release of Object.values(graph.releases)) yield* preflightRelease(release, execution);
        const { previous, result } = yield* catalog.preview(name, graph, pins, egress, installedBy);
        const old = previous ? yield* catalog.resolve(previous.release) : undefined;
        const output = describePlan(result, graph, previous, old);
        planned.set(output, graph);
        return output;
    });
    const deploy: Host["deploy"] = Effect.fn("Host.deploy")(function* (...args: Parameters<Host["deploy"]>) {
        const [first, releaseOrId, settings] = args;
        const reviewed = typeof first === "string" ? undefined : first;
        const input = reviewed
            ? planned.get(reviewed)
            : typeof releaseOrId === "string" || (releaseOrId && "nodes" in releaseOrId)
              ? releaseOrId
              : undefined;
        if (input === undefined)
            return yield* failure("InvalidConfiguration", "Expected a deployment plan from this host.");
        const name = typeof first === "string" ? first : first.name;
        const expected = reviewed ? reviewed.expected : settings?.expected;
        const installedBy = yield* installer(
            !reviewed
                ? settings?.user
                : typeof releaseOrId === "object" && "user" in releaseOrId
                  ? releaseOrId.user
                  : undefined
        );
        if (reviewed && reviewed.installedBy !== installedBy)
            return yield* failure("Forbidden", "Deploy a reviewed plan as the user who planned it.");
        const { graph, pins, egress } = yield* prepare(input, installedBy);
        for (const bundle of Object.values(graph.releases)) yield* resolveRelease(bundle, execution);
        for (const { implementation } of Object.values(graph.nodes))
            if (implementation.kind === "adapter" && "artifact" in implementation)
                yield* loadAdapter(graph, implementation);
        const release = yield* catalog.publish(graph);
        return yield* Effect.scoped(
            Effect.flatMap(RcMap.get(locks, name), (lock) =>
                lock.write(catalog.activate(name, release, expected, pins, egress, installedBy))
            )
        );
    });

    const open = Effect.fn("Host.get")(function* (path: Path): Effect.fn.Return<
        {
            view: BoundOntology;
            check: Effect.Effect<void, BackendError>;
            follow: FollowReference;
            observe?: ObserveInputs;
        },
        BackendError,
        Scope.Scope
    > {
        const { graph, deployment, principal, lock } = path;
        const node = graph.nodes[path.node]!;
        const ir = nodeOntology(graph, node);
        const { context, actor } = immutableDefinition(
            path.node === graph.root
                ? yield* rootContext(ir, principal)
                : { context: yield* validateContext(ir, delegateContext(ir, principal)), actor: principal }
        );
        const { owner, key, partition } = yield* address({ ...path, principal: actor });
        const reference = path.reference;
        const sourceObject = path.grant?.source;
        const parentObject = sourceObject
            ? Object.freeze({
                  objectType: sourceObject.objectType,
                  primaryKey: sourceObject.primaryKey,
              })
            : null;
        const invocation: Invocation = Object.freeze({
            node: path.node,
            parentObject,
            deployment,
            context,
            principal: actor,
            ontology: ir,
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
            if (dependency) yield* dependency;
        });
        // Each path belongs to one generation. Fence it once per operation,
        // then verify the whole chain of grants in the same admission.
        const check = catalog.check(deployment).pipe(Effect.andThen(access));
        yield* check;
        const childPath = (target: string): Path => ({
            graph,
            deployment,
            node: target,
            lock,
            parentAccess: access,
            principal: actor,
            reference,
            enclosing: frame,
            grant: path.grant,
            inherited: owner,
            storageOwner: partition.owner,
        });
        const frame: Frame = { path, child: childPath };
        // Restore the *instance* where a variable was bound, including its
        // namespace and nearest reference. Retain the caller's entire grant
        // chain so walking back up cannot extend a revoked child capability.
        const resolvePath = (edge: Edge): Path => {
            if (!edge.scope) return childPath(edge.target);
            let scope: Frame | undefined = frame;
            while (scope && scope.path.node !== edge.scope) scope = scope.path.enclosing;
            if (!scope) throw new TypeError("Missing verified lexical scope.");
            const selected = edge.target === edge.scope ? scope.path : scope.child(edge.target);
            return { ...selected, parentAccess: access };
        };
        const child = (edge: Edge) => check.pipe(Effect.andThen(open(resolvePath(edge))));
        const impl = node.implementation;
        const imports: Record<string, InvocationImport> = Object.create(null);
        for (const [slot, edge] of Object.entries(node.imports)) {
            if (impl.kind === "composed" || impl.kind === "upstream") continue;
            const dependency = graph.nodes[edge.target]!;
            const contract = { contractId: edge.contract, version: dependency.version };
            if (edge.reference) {
                // The worker still needs to check its version and schema. Only a
                // readable row can identify the instance and grant access.
                imports[slot] = Object.freeze(contract);
                continue;
            }
            const target = nodeOntology(graph, dependency);
            const { id } = yield* address(resolvePath(edge));
            const fixed = Object.freeze({
                reference: Object.freeze({ ontology: target.id!, id }),
                resolve: lock.read(
                    Effect.map(child(edge), ({ view }) => view),
                    true
                ),
            });
            imports[slot] = Object.freeze({ ...contract, fixed });
        }
        let openReference: FollowReference | undefined;
        // The physical authority can be shared even when its child
        // schema has no notion of the signed-in user.
        const receiptScope = identity(actor.user === undefined ? actor : { user: actor.user });
        const receiptAccess = identity(actor);
        const request: InstanceRequest = Object.freeze({ ...invocation, partition });
        // A callback can outlive the initial lookup. Run the complete
        // grant again for every dispatch, including through parent references.
        let drivers: LocalEgress | undefined;
        let upstreamEgress: BoundOntology["egress"];
        let egressGrant: EgressCheck = () => Effect.fail(failure("NotFound", "Resource not found."));
        const egress = bindEgress(
            node,
            request,
            registry,
            () => drivers,
            (effect) => lock.read(check.pipe(Effect.andThen(effect)), true),
            (ref, snapshot) => egressGrant(ref, snapshot),
            (ref) => upstreamEgress?.open(ref) ?? Effect.fail(failure("NotFound", "Resource not found."))
        );
        const user =
            typeof actor.user === "string" || typeof actor.user === "number" ? actor.user : undefined;
        const handler = Object.freeze({
            user,
            parentObject,
            receiptScope,
            receiptAccess,
            context,
            imports: Object.freeze(imports),
            egress: egress.fixed,
            openEgress: egress.sourced,
            open: (ref: Parameters<FollowReference>[0], read?: ReferenceSnapshot) =>
                openReference?.(ref, undefined, read) ??
                Effect.fail(failure("NotFound", "Resource not found.")),
        });
        const guard = {
            user,
            receiptScope,
            receiptAccess,
            check,
            run: <A, R>(eff: Effect.Effect<A, BackendError, R>) =>
                lock.read(
                    check.pipe(Effect.andThen(eff), Effect.provideService(CurrentInvocation, handler)),
                    path.parentAccess !== undefined || path.node !== graph.root
                ),
        };
        let backend: OntologyBackendService;
        let observe: ObserveInputs | undefined;
        let openExport: BoundOntology["openExport"] | undefined;
        let source = ir;
        let upstreamFollow: FollowReference | undefined;
        let surface = node.exports ? nodeContract(graph, path.node).ontology : undefined;
        if (impl.kind === "upstream" && impl.mode === "parentObject") {
            if (!path.grant || path.grant.source.objectType !== ir.objectTypes[0]!.name)
                return yield* failure("NotFound", "Resource not found.");
            ({ backend, source } = makeParentObject(request, path.grant));
            upstreamEgress = path.grant.egress;
        } else if (impl.kind === "composed") {
            const sources = new Map(
                yield* Effect.forEach(Object.entries(node.imports), ([slot, edge]) =>
                    Effect.map(child(edge), (opened) => [slot, opened] as const)
                )
            );
            const composed = composeBackend(request, compositionPlan(node), sources);
            surface = composed.visible(surface ?? ir);
            backend = composed.backend;
            observe = composed.observe;
            upstreamFollow = composed.follow;
            upstreamEgress = composed.egress;
        } else if (impl.kind === "adapter") {
            let factory: BackendAdapter["open"];
            if ("artifact" in impl) factory = yield* loadAdapter(graph, impl);
            else {
                const provider = adapters.get(impl.name);
                if (!provider || deployment.adapters?.[impl.name] !== provider.version)
                    return yield* failure("InvalidConfiguration", "Pinned provider unavailable.");
                factory = provider.open;
            }
            // Resolve code once, but always open for this invocation and its own imports.
            const bindings = yield* bindInvocation(
                handler,
                Object.fromEntries(
                    Object.entries(node.imports).map(([slot, edge]) => [slot, { contract: edge.contract }])
                ),
                ir
            );
            const effect = yield* attempt(
                () => factory(Object.freeze({ ...request, ...bindings })),
                "Adapter initialization failed."
            );
            if (!Effect.isEffect(effect))
                return yield* failure("InvalidConfiguration", "Expected an adapter Effect.");
            backend = yield* effect.pipe(Effect.provideService(CurrentInvocation, handler));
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
                        const bundle = graph.releases[impl.release]!;
                        const programs = prepareActions(
                            bundle,
                            functionDestinations(node, bundle.manifest, deployment)
                        );
                        const installed = yield* install(bundle, {
                            ...execution,
                            mutators: programs.mutators,
                            history: impl.storage === "memory" ? { maxCommits: 0 } : impl.history,
                            expected: current ? revisionGuard(current) : null,
                        });
                        const backend = yield* installed.open;
                        const drivers = yield* localEgress(node, registry, backend);
                        const active = catalog.check(deployment);
                        const admit: typeof guard.run = (work) =>
                            lock.read(active.pipe(Effect.andThen(work)), true);
                        const outputs = yield* activateSubscriptions(
                            bundle.manifest,
                            backend,
                            programs,
                            {
                                installedBy: deployment.installedBy,
                                deployment: deployment.name,
                                node: path.node,
                                instance: partition.namespace,
                            },
                            {
                                check: active,
                                run: admit,
                                egress: backgroundEgress(
                                    node,
                                    { deployment, partition, node: path.node, reference },
                                    registry,
                                    drivers,
                                    admit
                                ),
                            }
                        );
                        return { backend, ir, drivers, outputs };
                    }).pipe(Effect.provideService(Runtime, runtime)),
                impl.storage
            );
            drivers = instance.drivers;
            const outputs = instance.outputs;
            if (!node.exports && outputs?.size && user !== undefined)
                openExport = (contract) => openModuleOutput(outputs, contract, user, guard);
            // Memory receipts cannot deduplicate retries after the instance exits.
            backend =
                impl.storage === "memory"
                    ? {
                          ...instance.backend,
                          supportsIdempotency: false,
                          actionCapabilities: instance.backend.actionCapabilities?.map((a) => ({
                              ...a,
                              supportsIdempotency: false,
                          })),
                      }
                    : instance.backend;
        } else if (impl.mode === "export") {
            const upstream = yield* child(node.imports.upstream!);
            const exported = yield* upstream.view.openExport(ir);
            backend = exported.backend;
            source = exported.ir;
            upstreamFollow = (ref) => exported.open(ref);
            upstreamEgress = exported.egress;
        } else if (impl.mode === "proxy") {
            const upstream = yield* child(node.imports.upstream!);
            backend = upstream.view.backend;
            source = upstream.view.ir;
            // This direct child already checks the enclosing grant. Pointing the
            // parent back at its child's check would recurse on the first read.
            upstreamFollow = upstream.follow;
            upstreamEgress = upstream.view.egress;
        } else {
            if (
                impl.mode === "replica" &&
                (actor.user === undefined || actor.user === null || actor.user === "")
            )
                return yield* failure(
                    "Unauthenticated",
                    "An intermediate replica needs an authenticated user."
                );
            // Acquire the upstream in the activation's scope, not the first request's scope.
            // Resolve the lexical owner before detaching. Only copy identity
            // fields into the activation, never the request's grant or scope.
            const {
                node: target,
                reference: upstreamReference,
                inherited,
                storageOwner,
            } = resolvePath(node.imports.upstream!);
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
                        node: target,
                        principal: actor,
                        reference: upstreamReference,
                        inherited,
                        storageOwner,
                    });
                    const replica = yield* makeReplica({
                        definition: { kind: "static", ir: view.ir },
                        context: view.context,
                        backend: view.backend,
                        ...(impl.mode === "cachedProxy" && { onDefinitionChange: "reset" as const }),
                    });
                    const serving =
                        impl.mode === "replica"
                            ? replicaBackend(replica, view.backend)
                            : yield* makeCachedProxy({ replica, backend: view.backend });
                    return {
                        backend: serving,
                        ir: view.ir,
                        check: checkUpstream,
                        follow,
                        egress: view.egress,
                    };
                }).pipe(Effect.provideService(Runtime, runtime))
            );
            backend = cached.backend;
            source = cached.ir;
            dependency = cached.check;
            upstreamFollow = cached.follow;
            upstreamEgress = cached.egress;
            yield* check;
        }
        if (!source.policy) surface ??= source;
        const projection = { backend, ir: source, surface, context, guard };
        const projected = yield* projectOntologyBackend(
            projection,
            impl.kind === "owned"
                ? "owned"
                : impl.kind === "upstream" && impl.mode === "replica"
                  ? "private-replica"
                  : "upstream",
            observe
        );
        egressGrant = (ref, snapshot) =>
            projected.verifyEgress(ref, snapshot).pipe(Effect.provideService(CurrentInvocation, handler));
        yield* check;
        const follow: FollowReference = (ref, outer, snapshot) => {
            // Each hop keeps its own invocation and grant. Never consult an
            // idle cache alone when deciding whether a handle is still valid.
            const read = Effect.gen(function* () {
                if (outer) yield* outer;
                yield* access;
                return yield* projected.verify(ref, snapshot);
            }).pipe(Effect.provideService(CurrentInvocation, handler));
            const grant = Effect.asVoid(read);
            if (upstreamFollow) return upstreamFollow(ref, grant);
            return Effect.gen(function* () {
                // open checks the parent grant both before allocating and
                // after activation, even if the target is already warm.
                const edge = Object.hasOwn(node.imports, ref.ontology) && node.imports[ref.ontology];
                const target = edge && edge.reference && edge.target;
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
                    enclosing: frame,
                    crossed: true,
                    grant: {
                        source,
                        type,
                        read,
                        watch: () => projected.watchSource(source.objectType),
                        refresh: () => projected.refreshSource(source.objectType),
                        handles: { attachments: backend.attachments, encrypted: backend.encrypted },
                        // Lend exactly the authorizing row, including in a nested
                        // function that still owns the parent's read transaction.
                        egress: {
                            open: (value) =>
                                value.source?.objectType === source.objectType &&
                                value.source.primaryKey === source.primaryKey
                                    ? egress.sourced(value, () => read)
                                    : Effect.fail(failure("NotFound", "Resource not found.")),
                        },
                    },
                    reference: Object.freeze({ ontology: ref.ontology, id: ref.id }),
                    inherited: owner,
                    storageOwner: partition.owner,
                });
                return child.view;
            });
        };
        const openSourced: FollowReference = (value, outer, snapshot) =>
            Schema.decodeUnknownEffect(SourcedOntologyReference)(value).pipe(
                Effect.mapError(() => failure("NotFound", "Resource not found.")),
                Effect.flatMap((ref) => follow(immutableDefinition(ref), outer, snapshot))
            );
        openReference = (...args) => lock.read(check.pipe(Effect.andThen(openSourced(...args))), true);
        const view = exposeBinding(
            {
                ...projected.view,
                ...(openExport && { openExport }),
                ...((upstreamEgress || Object.values(node.egress ?? {}).some((edge) => edge.reference)) && {
                    // Only the transaction bridge may supply its own snapshot.
                    egress: Object.freeze({
                        open: (ref: EgressReference) => egress.sourced(ref),
                    }),
                }),
                replicaIdentity: Object.freeze({ key, access: identity([key, actor]) }),
                open: (value) => guard.run(openSourced(value)),
            },
            projection,
            impl.kind === "owned" ? "owned" : "upstream"
        );
        return { view, check, follow, observe: projected.observe };
    });

    const bind = <const C extends ModuleContract>(name: string, contract: C) =>
        Effect.gen(function* () {
            const expected = yield* attempt(() => contractId(contract), "Invalid binding contract.");
            const range = "ontology" in contract ? contract.range : undefined;
            const lookup = Effect.gen(function* () {
                const deployment = Object.freeze(yield* catalog.current(name));
                const graph = yield* catalog.resolve(deployment.release);
                if (
                    nodeContract(graph).id !== expected ||
                    !satisfiesModuleVersion(graph.nodes[graph.root]!.version, range)
                )
                    return yield* failure("SchemaMismatch", "The deployment does not satisfy this binding.");
                return { deployment, graph };
            });
            yield* lookup;
            const get = (context: Values, ...extra: never[]) =>
                extra.length
                    ? Effect.fail(
                          failure(
                              "InvalidConfiguration",
                              "Use view.open(reference) to reach a child instance."
                          )
                      )
                    : Effect.flatMap(RcMap.get(locks, name), (lock) =>
                          lock.read(
                              Effect.gen(function* () {
                                  const { deployment, graph } = yield* lookup;
                                  const { view } = yield* open({
                                      deployment,
                                      lock,
                                      graph,
                                      node: graph.root,
                                      principal: context,
                                  });
                                  return view;
                              })
                          )
                      );
            return { get } as OntologyBinding<C>;
        });
    return { publish: catalog.publish, current: catalog.current, plan, deploy, bind };
});
