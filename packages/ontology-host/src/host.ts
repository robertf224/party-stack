import {
    bindInvocation,
    preflightRelease,
    resolveRelease,
    type FunctionResolvers,
    type OpenEgress,
    type ValueImport,
    type OntologyView,
    type ObserveInputs,
} from "@party-stack/ontology-backend/owned";
import { makeReplica } from "@party-stack/ontology-replica";
import { makeCachedProxy } from "@party-stack/ontology-replica/infrastructure";
import { immutableDefinition } from "@party-stack/ontology-spec";
import { SourcedOntologyReference } from "@party-stack/ontology-spec/effect";
import {
    handlerIdentity,
    callerType,
    replicaOwner,
    resolveType,
    userId,
    type UserId,
} from "@party-stack/ontology-spec/utils";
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
import { backendFor, discover } from "./adapterResult.js";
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
    type InstallationTarget,
} from "./deployments.js";
import {
    bindEgress,
    backgroundEgress,
    propertyEgress,
    propertyValue,
    functionDestinations,
    approveEgress,
    resolveHandlers,
    platformEgress,
    type DispatchHttp,
    type EgressCheck,
} from "./egress.js";
import { makeInstances } from "./instances.js";
import { adapterEnvironment, isolatedJavaScript } from "./isolated.js";
import { moduleBindings } from "./moduleBindings.js";
import { bindParameters, type ReadInputs, type Arguments } from "./parameters.js";
import { makeParentObject, type ReferenceGrant } from "./parentObject.js";
import { describePlan, type DeploymentPlan } from "./plan.js";
import { validateContext } from "./policyDefinition.js";
import { makeInstancePool } from "./pool.js";
import { indexProviders, type HostProvider } from "./providers.js";
import { makePublisher, type PublicationPolicy } from "./registry.js";
import { replicaBackend } from "./replica.js";
import {
    activateModule,
    openModuleOutput,
    checkInstallation,
    checkServiceActions,
    requiresPersistence,
} from "./subscriptions.js";
import type {
    BoundOntology,
    BackendAdapter,
    Invocation,
    OntologyBinding,
    InstanceRequest,
    ReferenceSnapshot,
} from "./binding.js";
import type { BackendError, OntologyBackendService } from "@party-stack/ontology-backend";
import type {
    ModuleContract,
    EgressReference,
    OntologyReference,
    OntologyIR,
} from "@party-stack/ontology-spec";

type Values = Record<string, unknown>;
/** Only the credential verifier can supply an installer identity. This service
 * lives outside the candidate release and must also work for a first install. */
export interface InstallationPolicy<C> {
    readonly authenticate: (credential: C, name: string) => Effect.Effect<UserId | undefined, BackendError>;
    /** Decide against the exact release, target, generation and provider grants. */
    readonly authorize: (
        user: UserId,
        plan: DeploymentPlan,
        operation: "plan" | "deploy"
    ) => Effect.Effect<boolean, BackendError>;
}
export interface HostOptions<C = never> extends Pick<FunctionResolvers, "loadJavaScript"> {
    /** Without a policy only local bootstrap without a user is possible. */
    readonly installation?: InstallationPolicy<C>;
    /** Without this policy, the registry cannot accept uploads. */
    readonly publication?: PublicationPolicy<C>;
    readonly deployments?: Deployments;
    readonly providers?: readonly HostProvider[];
    readonly idleRetentionMs?: number;
}
interface Install<C> {
    readonly credential?: C;
}
interface Target<C> extends Install<C> {
    /** Approve a customer package for one installed application's ontology reference. */
    readonly for?: InstallationTarget;
}
export interface Host<C = never> {
    /** Trusted bootstrap only. Store immutable build output without changing a running deployment. */
    readonly publish: Deployments["publish"];
    /** Accept an untrusted upload only through the publication policy. */
    readonly publishUpload: ReturnType<typeof makePublisher<C>>;
    readonly current: Deployments["current"];
    /** Validate the entire graph against the current target, without activating it. */
    readonly plan: (
        name: string,
        release: ReleaseGraph | string,
        options?: Target<C>
    ) => Effect.Effect<DeploymentPlan, BackendError>;
    readonly deploy: (
        ...args:
            | [plan: DeploymentPlan, options?: Install<C>]
            | [
                  name: string,
                  release: ReleaseGraph | string,
                  options?: Target<C> & { readonly expected?: number | null },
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
// The path needed to reconstruct a grant is serializable. It contains
// neither a caller's live scope nor an open backend or HTTP transport.
interface Issuer {
    readonly deployment: Deployment;
    readonly claims?: Values;
    readonly node: string;
    readonly owner: string;
    readonly storageOwner: string;
    readonly reference?: Invocation["reference"];
    readonly ref: OntologyReference;
}
type Issued = Pick<Path, "grant" | "args" | "parentAccess" | "issuers">;
type Issue = (
    ref: OntologyReference,
    outer?: Effect.Effect<void, BackendError>,
    snapshot?: ReferenceSnapshot
) => Effect.Effect<Issued, BackendError, Scope.Scope>;
interface Path {
    readonly args?: Arguments;
    readonly issuers?: readonly Issuer[];
    readonly enclosing?: Frame;
    /** Reopened independently of any caller, within one verified instance. */
    readonly detached?: true;
    readonly graph: ReleaseGraph;
    readonly deployment: Deployment;
    readonly node: string;
    readonly principal: Values;
    /** Only claims declared by the consuming application's public contract
     * may reach a package's private providers, including after detachment. */
    readonly claims?: Values;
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
function makeAdapterLoader(load: FunctionResolvers["loadJavaScript"], isolated: boolean) {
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
        const factory: BackendAdapter["open"] = isolated
            ? (fn as BackendAdapter["open"])
            : (request) => fn(adapterEnvironment(request));
        return factory;
    });
}

export const makeHost = Effect.fn("Host.make")(function* <C = never>(
    options: HostOptions<C> = {}
): Effect.fn.Return<Host<C>, BackendError, Scope.Scope | Platform> {
    // Reject stale JavaScript callers rather than silently ignoring an admission policy.
    for (const key of Object.keys(options))
        if (
            ![
                "deployments",
                "installation",
                "publication",
                "providers",
                "loadJavaScript",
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
    const network = yield* attempt(() => platformEgress(platform.egress), "Invalid platform egress policy.");
    const { adapters, externalFunctions, externalActions } = yield* attempt(
        () => indexProviders(options.providers),
        "Invalid host providers."
    );
    if (platform.executor && options.loadJavaScript)
        return yield* failure(
            "InvalidConfiguration",
            "An isolated platform cannot load JavaScript in the host."
        );
    const execution: FunctionResolvers = {
        loadJavaScript: platform.executor ? isolatedJavaScript(platform.executor) : options.loadJavaScript,
        externalFunctions,
        externalActions,
    };
    const modules = moduleBindings(catalog, !!platform.executor);
    const loadAdapter = makeAdapterLoader(execution.loadJavaScript, !!platform.executor);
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
                if (node.parameters && requiresPersistence(manifest))
                    return yield* failure(
                        "InvalidConfiguration",
                        "A scheduled action cannot borrow a caller's instance grants."
                    );
                if (requiresPersistence(manifest) && node.implementation.storage === "memory")
                    return yield* failure(
                        "InvalidConfiguration",
                        "A scheduled action needs persistent storage."
                    );
                yield* checkInstallation(manifest, installedBy);
                for (const { handler } of Object.values(node.egress ?? {})) {
                    if (!handler) continue;
                    if (!execution.loadJavaScript)
                        return yield* failure(
                            "InvalidConfiguration",
                            "A loader is required for egress handlers."
                        );
                    if (handler.runAs !== undefined && handler.runAs !== installedBy)
                        return yield* failure(
                            "Forbidden",
                            "Install as the account that runs this egress handler."
                        );
                }
            }
            if (
                (!platform.executor || installedBy === undefined) &&
                Object.values(node.imports).some((edge) => edge.module)
            )
                return yield* failure(
                    "InvalidConfiguration",
                    "Module references require an authenticated installer and isolated executor."
                );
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
            const provider = adapters.get(id);
            const version = provider?.version;
            if (provider?.manifest) yield* checkServiceActions(provider.manifest, installedBy);
            if (!version?.trim())
                return yield* failure("InvalidConfiguration", "Missing provider for " + id + ".");
            versions.set(id, version);
        }
        const pins = versions.size ? Object.freeze(Object.fromEntries(versions)) : undefined;
        const egress = yield* attempt(
            () => approveEgress(graph, network),
            "An egress requirement is unsatisfied."
        );
        return { graph, pins, egress };
    });
    // A plan describes the identity that reviewed it. Possession of the plan
    // does not grant authority to deploy under that identity.
    const installation = options.installation;
    const authenticate = Effect.fnUntraced(function* (name: string, settings?: Install<C>) {
        if (settings && "user" in settings)
            return yield* failure(
                "Unauthenticated",
                "Caller-supplied installer identities are not accepted."
            );
        const credential = settings?.credential;
        if (!installation && credential === undefined) return;
        if (!installation || credential === undefined)
            return yield* failure("Unauthenticated", "An installation credential is required.");
        const user = yield* installation.authenticate(credential, name);
        if (user === undefined) return yield* failure("Unauthenticated", "Sign in to install.");
        return yield* attempt(() => userId(user), "Invalid authenticated identity.");
    });
    const authorize = Effect.fnUntraced(function* (review: DeploymentPlan, operation: "plan" | "deploy") {
        if (
            installation &&
            (review.installedBy === undefined ||
                (yield* installation.authorize(review.installedBy, review, operation)) !== true)
        )
            return yield* failure("Forbidden", "Installation is not allowed.");
    });
    const review = Effect.fnUntraced(function* (
        name: string,
        input: ReleaseGraph | string,
        installedBy?: UserId,
        target?: InstallationTarget
    ) {
        const { graph, pins, egress } = yield* prepare(input, installedBy);
        const approval = yield* modules.approve(graph, target, installedBy);
        for (const release of Object.values(graph.releases)) yield* preflightRelease(release, execution);
        const { previous, result } = yield* catalog.preview(name, graph, pins, egress, installedBy, approval);
        const old = previous ? yield* catalog.resolve(previous.release) : undefined;
        const output = describePlan(result, graph, previous, old, (name, version) => {
            const driver = adapters.get(name);
            return driver?.version === version ? driver.manifest : undefined;
        });
        return { output, graph };
    });
    const plan: Host<C>["plan"] = Effect.fn("Host.plan")(function* (name, input, settings) {
        const installedBy = yield* authenticate(name, settings);
        const { output, graph } = yield* review(name, input, installedBy, settings?.for);
        yield* authorize(output, "plan");
        planned.set(output, graph);
        return output;
    });
    const deploy: Host<C>["deploy"] = Effect.fn("Host.deploy")(function* (
        ...args: Parameters<Host<C>["deploy"]>
    ) {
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
        const credentials = !reviewed
            ? settings
            : typeof releaseOrId === "object" && !("nodes" in releaseOrId)
              ? releaseOrId
              : undefined;
        const installedBy = yield* authenticate(name, credentials);
        if (reviewed && reviewed.installedBy !== installedBy)
            return yield* failure("Forbidden", "Deploy a reviewed plan as the user who planned it.");
        const direct =
            !reviewed && (installation || settings?.for)
                ? yield* review(name, input, installedBy, settings?.for)
                : undefined;
        const candidate = reviewed ?? direct?.output;
        const expected = reviewed
            ? reviewed.expected
            : settings?.expected !== undefined
              ? settings.expected
              : candidate?.expected;
        if (candidate && expected !== candidate.expected)
            return yield* failure("ViewReplaced", "The target changed.");
        if (candidate) yield* authorize(candidate, "deploy");
        const { graph, pins, egress } = yield* prepare(direct?.graph ?? input, installedBy);
        if (!candidate) yield* modules.approve(graph);
        for (const bundle of Object.values(graph.releases)) yield* resolveRelease(bundle, execution);
        for (const node of Object.values(graph.nodes)) {
            const { implementation } = node;
            if (implementation.kind === "adapter" && "artifact" in implementation)
                yield* loadAdapter(graph, implementation);
            if (node.egress) yield* resolveHandlers(graph, node, execution.loadJavaScript);
        }
        const commit = Effect.gen(function* () {
            // A queued writer can outlive a session or an administrator grant.
            if (installation && candidate) {
                if (installedBy !== (yield* authenticate(name, credentials)))
                    return yield* failure("Forbidden", "The installing account changed.");
                yield* authorize(candidate, "deploy");
            }
            const release = yield* catalog.publish(graph);
            return yield* catalog.activate(
                name,
                release,
                expected,
                pins,
                egress,
                installedBy,
                candidate?.for
            );
        });
        return yield* Effect.scoped(Effect.flatMap(RcMap.get(locks, name), (lock) => lock.write(commit)));
    });

    // A property import is a recipe for a read, never a captured handle.
    // Retain only the instance address. Rebuild the actor for every delivery.
    function forDelivery<T>(
        path: Path,
        source: NonNullable<Edge["source"]>,
        read: (
            view: OntologyView,
            property: NonNullable<Edge["source"]>
        ) => Effect.Effect<T, BackendError, Scope.Scope>
    ) {
        const { node, graph, deployment, reference, inherited, storageOwner, crossed } = path;
        const allowsUser = !path.claims || Object.hasOwn(path.claims, "user");
        return Effect.fnUntraced(function* (
            user: string | number
        ): Effect.fn.Return<T, BackendError, Scope.Scope> {
            const principal = { user };
            const lock = yield* RcMap.get(locks, deployment.name);
            const { view } = yield* open({
                node,
                graph,
                deployment,
                reference,
                inherited,
                storageOwner,
                crossed,
                principal,
                claims: allowsUser ? principal : {},
                lock,
                detached: true,
            });
            return yield* read(view, source);
        });
    }

    const open = Effect.fn("Host.get")(function* (path: Path): Effect.fn.Return<
        {
            view: BoundOntology;
            check: Effect.Effect<void, BackendError>;
            follow: FollowReference;
            issue: Issue;
            observe?: ObserveInputs;
        },
        BackendError,
        Scope.Scope
    > {
        // Link an unresolved import before opening the provider. All backends
        // use the regular opener. The caller's admission and the provider's
        // generation must both remain valid for every operation.
        const origin = path;
        const imported = !Object.hasOwn(path.graph.nodes, path.node);
        if (imported) {
            const access = catalog
                .check(path.deployment)
                .pipe(Effect.andThen(path.parentAccess ?? Effect.void));
            yield* access;
            const { fixed, ...linked } = yield* modules.load(
                path.deployment,
                path.graph,
                path.node,
                path.args?.values
            );
            path = {
                ...path,
                ...linked,
                claims: fixed
                    ? delegateContext(
                          nodeContract(linked.graph, linked.node).ontology,
                          path.claims ?? path.principal
                      )
                    : {},
                enclosing: undefined,
                grant: undefined,
                lock: yield* RcMap.get(locks, linked.deployment.name),
                parentAccess: access,
            };
        }
        const { graph, deployment, principal, claims, lock } = path;
        const node = graph.nodes[path.node]!;
        const ir = nodeOntology(graph, node);
        const { context, actor } = immutableDefinition(
            path.node === graph.root && !deployment.for
                ? yield* rootContext(ir, principal)
                : {
                      context: yield* validateContext(ir, delegateContext(ir, claims ?? principal)),
                      actor: principal,
                  }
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
        const alive = Effect.gen(function* () {
            if (!running || !live)
                return yield* failure("SessionExpired", "This ontology binding has been released.");
            if (path.parentAccess) yield* path.parentAccess;
        });
        const access = Effect.gen(function* () {
            yield* alive;
            if (dependency) yield* dependency;
        });
        // Each path belongs to one generation. Fence it once per operation,
        // then verify the whole chain of grants in the same admission.
        // A revoked module pin is indistinguishable from an absent resource.
        // Check its issuing grant before disclosing the provider generation.
        const check = deployment.for
            ? access.pipe(Effect.andThen(catalog.check(deployment)))
            : catalog.check(deployment).pipe(Effect.andThen(access));
        yield* check;
        const childPath = (target: string): Path => ({
            graph,
            deployment,
            node: target,
            lock,
            parentAccess: access,
            principal: actor,
            claims,
            reference,
            enclosing: frame,
            detached: path.detached,
            grant: path.grant,
            args: path.args,
            issuers: path.issuers,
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
            if (!scope) {
                // Graph verification proved this fixed dependency belongs to
                // the same instance. No request frame survives detachment.
                if (path.detached && edge.scope !== edge.target) return childPath(edge.target);
                throw new TypeError("Missing verified lexical scope.");
            }
            const selected = edge.target === edge.scope ? scope.path : scope.child(edge.target);
            return { ...selected, parentAccess: access };
        };
        const child = (edge: Edge) => check.pipe(Effect.andThen(open(resolvePath(edge))));
        const impl = node.implementation;
        const remote = impl.kind === "adapter" && "name" in impl ? adapters.get(impl.name) : undefined;
        const manifest = impl.kind === "owned" ? graph.releases[impl.release]!.manifest : remote?.manifest;
        const imports: Record<string, InvocationImport> = Object.create(null);
        const selected: Record<string, ReturnType<OpenEgress>> = Object.create(null);
        const checks: Effect.Effect<void, BackendError>[] = [];
        const deliveryImports: Record<string, (user: string | number) => ReturnType<OpenEgress>> =
            Object.create(null);
        const deliveryValues: Record<string, (user: string | number) => ReturnType<ValueImport>> =
            Object.create(null);
        const values: Record<string, ReturnType<ValueImport>> = Object.create(null);
        for (const [slot, edge] of Object.entries(node.imports)) {
            if (impl.kind === "composed" || impl.kind === "upstream") continue;
            const selection = edge.source;
            if (selection) {
                const target = { ...resolvePath(edge), parentAccess: alive };
                const resolveView = alive.pipe(Effect.andThen(open(target)));
                if (selection.type) {
                    const read = lock.read(
                        resolveView.pipe(Effect.flatMap(({ view }) => propertyValue(view, selection))),
                        true
                    );
                    if (impl.kind === "adapter" && !manifest) {
                        const value = yield* read;
                        const version = identity(value);
                        values[slot] = Effect.succeed(value);
                        checks.push(
                            Effect.scoped(
                                read.pipe(
                                    Effect.flatMap((next) =>
                                        identity(next) === version
                                            ? Effect.void
                                            : Effect.fail(
                                                  failure("SessionExpired", "An adapter input changed.")
                                              )
                                    )
                                )
                            )
                        );
                    } else {
                        values[slot] = read;
                        deliveryValues[slot] = forDelivery(target, selection, propertyValue);
                    }
                    continue;
                }
                const resolve = lock.read(
                    resolveView.pipe(Effect.flatMap(({ view }) => propertyEgress(view, selection))),
                    true
                );
                if (impl.kind === "adapter" && !manifest) {
                    // An ordinary adapter can cache responses. A module served
                    // remotely resolves each import inside the invoking handler.
                    // Recheck even cached reads and watch events. A live
                    // adapter can never silently change accounts.
                    const remote = yield* resolve;
                    selected[slot] = Effect.succeed(remote);
                    checks.push(remote.check);
                } else {
                    selected[slot] = resolve;
                    deliveryImports[slot] = forDelivery(target, selection, propertyEgress);
                }
                continue;
            }
            const dependency = graph.nodes[edge.target]!;
            const contract = { contractId: edge.contract, version: dependency?.version };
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
        if (checks.length) dependency = Effect.all(checks, { discard: true });
        let openReference: FollowReference | undefined;
        // The physical authority can be shared even when its child
        // schema has no notion of the signed-in user.
        const receiptScope = identity(actor.user === undefined ? actor : { user: actor.user });
        const receiptAccess = identity(actor);
        const request: InstanceRequest = Object.freeze({ ...invocation, partition });
        // A callback can outlive the initial lookup. Run the complete
        // grant again for every dispatch, including through parent references.
        let readInputs: ReadInputs | undefined;
        const params = yield* bindParameters(node.parameters, path.args);
        let dispatchHttp: DispatchHttp | undefined;
        let upstreamEgress: BoundOntology["egress"];
        let egressGrant: EgressCheck = () => Effect.fail(failure("NotFound", "Resource not found."));
        const egress = bindEgress(
            path.node,
            node,
            deployment,
            network,
            () => dispatchHttp,
            () => user,
            (effect) => lock.read(check.pipe(Effect.andThen(effect)), true),
            (ref, snapshot) => egressGrant(ref, snapshot),
            (ref) => upstreamEgress?.open(ref) ?? Effect.fail(failure("NotFound", "Resource not found.")),
            {
                manifest,
                grants: { ...params?.fixed, ...selected },
                selections: deliveryImports,
                values: {
                    ...values,
                    ...Object.fromEntries(
                        Object.entries(params?.data ?? {}).map(([name, value]) => [
                            name,
                            Effect.succeed(value),
                        ])
                    ),
                },
                valueSelections: deliveryValues,
            }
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
            values: egress.values,
            openEgress: egress.sourced,
            egressIssuers: egress.issuers,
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
        } else if (
            impl.kind === "adapter" &&
            (impl.dynamic || params || deployment.for) &&
            path.issuers &&
            !path.detached
        ) {
            // A referenced instance can own subscriptions and a request budget. Give
            // all borrowers of this exact authorized instance one scoped activation.
            const shared = yield* referenceInstances.get({
                deployment: origin.deployment,
                principal: actor,
                claims: origin.claims,
                node: origin.node,
                inherited: owner,
                storageOwner: partition.owner,
                reference,
                issuers: path.issuers,
            });
            dependency = shared.check;
            backend = shared.view.backend;
            source = surface = shared.view.ir;
            upstreamFollow = shared.follow;
            upstreamEgress = shared.view.egress;
            yield* check;
        } else if (impl.kind === "adapter") {
            let factory: BackendAdapter["open"];
            if ("artifact" in impl) factory = yield* loadAdapter(graph, impl);
            else {
                if (!remote || deployment.adapters?.[impl.name] !== remote.version)
                    return yield* failure("InvalidConfiguration", "Pinned provider unavailable.");
                factory = remote.open;
            }
            // Resolve code once, but always open for this invocation and its own imports.
            const bindings = yield* bindInvocation(handler, {
                // A remote module resolves its own inputs at the actual handler
                // boundary. The opening user may have no access to a service input.
                inputs: manifest ? {} : undefined,
                requirements: Object.fromEntries(
                    Object.entries(node.imports)
                        .filter(([, edge]) => !edge.source)
                        .map(([slot, edge]) => [slot, { contract: edge.contract }])
                ),
                ontology: ir,
            });
            const { context: claims, ontology: definition, ...instance } = request;
            const effect = yield* attempt(
                () =>
                    factory(
                        Object.freeze({
                            ...instance,
                            definition,
                            ...handlerIdentity(claims),
                            env: bindings.env,
                            open: bindings.open,
                            egress: bindings.egress,
                            ...(impl.dynamic && { dynamic: true as const }),
                            ...(params && {
                                open: (ref: OntologyReference) =>
                                    params.imports.get(ref) ?? bindings.open(ref),
                            }),
                        })
                    ),
                "Adapter initialization failed."
            );
            if (!Effect.isEffect(effect))
                return yield* failure("InvalidConfiguration", "Expected an adapter Effect.");
            const result = yield* effect.pipe(Effect.provideService(CurrentInvocation, handler));
            if (impl.dynamic)
                source = yield* discover(result, ir.id!).pipe(
                    Effect.provideService(CurrentInvocation, handler)
                );
            else if ("definition" in result)
                return yield* failure(
                    "InvalidConfiguration",
                    "A pinned adapter must implement the installed contract."
                );
            backend = yield* backendFor(result, source).pipe(
                Effect.provideService(CurrentInvocation, handler)
            );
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
                        const active = catalog.check(deployment);
                        const admit: typeof guard.run = (work) =>
                            lock.read(active.pipe(Effect.andThen(work)), true);
                        const installed = yield* activateModule(bundle, {
                            ...execution,
                            instanceParameters: modules.parameters(deployment, graph, node),
                            history: impl.storage === "memory" ? { maxCommits: 0 } : impl.history,
                            expected: current ? revisionGuard(current) : null,
                            installation: {
                                installedBy: deployment.installedBy,
                                deployment: deployment.name,
                                node: path.node,
                                instance: partition.namespace,
                            },
                            guard: {
                                check: active,
                                run: admit,
                                destinations: functionDestinations(
                                    graph,
                                    path.node,
                                    bundle.manifest,
                                    deployment
                                ),
                                handlers: yield* resolveHandlers(graph, node, execution.loadJavaScript),
                                egress: backgroundEgress(
                                    path.node,
                                    node,
                                    deployment,
                                    network,
                                    admit,
                                    deliveryImports,
                                    deliveryValues,
                                    bundle.manifest
                                ),
                            },
                        });
                        return { ...installed, ir, instanceInputs: installed.backend.instanceInputs };
                    }).pipe(Effect.provideService(Runtime, runtime)),
                impl.storage
            );
            dispatchHttp = instance.dispatchHttp;
            readInputs = instance.instanceInputs;
            const outputs = instance.outputs;
            // Private activity dashboards remain usable by explicit internal
            // export edges. They are not additional public package outputs.
            if (
                !node.exports &&
                outputs?.size &&
                user !== undefined &&
                !Object.values(deployment.for?.bindings ?? {}).some((binding) => binding.node === path.node)
            )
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
                issuers,
                inherited,
                storageOwner,
            } = resolvePath(node.imports.upstream!);
            const cached = yield* activate(deployment, partition, (runtime) =>
                Effect.gen(function* () {
                    // The first request can end long before this cache is evicted.
                    // Retain the installation lock for as long as the upstream is live.
                    const upstreamLock = yield* RcMap.get(locks, deployment.name);
                    const restored =
                        issuers && (path.args || deployment.for)
                            ? yield* restore(deployment, actor, issuers)
                            : undefined;
                    const {
                        view,
                        check: checkUpstream,
                        follow,
                    } = yield* open({
                        graph,
                        lock: upstreamLock,
                        ...restored,
                        detached: true,
                        deployment,
                        node: target,
                        principal: actor,
                        claims,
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
        const visibleContext =
            source === ir
                ? context
                : yield* validateContext(source, delegateContext(source, claims ?? actor));
        const projection = { backend, ir: source, surface, context: visibleContext, guard };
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
        const sourceRow = (
            ref: OntologyReference,
            outer?: Effect.Effect<void, BackendError>,
            snapshot?: ReferenceSnapshot
        ) =>
            Effect.gen(function* () {
                if (outer) yield* outer;
                yield* access;
                return yield* projected.verify(ref, snapshot);
            }).pipe(Effect.provideService(CurrentInvocation, handler));
        const issue: Issue = Effect.fnUntraced(function* (ref, outer, snapshot) {
            const read = sourceRow(ref, outer, snapshot);
            // The child's admission always checks its parent first. Only a
            // private input lookup needs authorization before entering it.
            if (readInputs) yield* read;
            const source = ref.source;
            const type = projected.view.ir.objectTypes.find((t) => t.name === source?.objectType);
            if (!source || !type) return yield* failure("NotFound", "Resource not found.");
            const inputs = readInputs ? yield* readInputs(ref) : undefined;
            const admission = inputs?.check ? read.pipe(Effect.andThen(inputs.check)) : Effect.asVoid(read);
            const checks = inputs?.handles.map(({ ref: argument }) =>
                "egress" in argument ? egress.checkInput(argument) : Effect.asVoid(sourceRow(argument))
            );
            const parentAccess = checks?.length
                ? Effect.asVoid(admission.pipe(Effect.andThen(Effect.all(checks))))
                : admission;
            return {
                parentAccess,
                issuers: [
                    ...(path.issuers ?? []),
                    {
                        deployment,
                        claims,
                        node: path.node,
                        reference,
                        owner,
                        storageOwner: partition.owner,
                        ref,
                    },
                ],
                ...(inputs && {
                    args: {
                        ...inputs,
                        // A socket can dispatch after the request that opened it.
                        // Require both the instance grant and the captured handle then.
                        egress: (value) => egress.sourced(value, undefined, admission),
                        open: (value: OntologyReference) => openReference!(value, admission),
                    },
                }),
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
            };
        });
        const follow: FollowReference = (ref, outer, snapshot) => {
            if (upstreamFollow) return upstreamFollow(ref, Effect.asVoid(sourceRow(ref, outer, snapshot)));
            return Effect.gen(function* () {
                const edge = Object.hasOwn(node.imports, ref.ontology) && node.imports[ref.ontology];
                if (!edge || !edge.reference) return yield* failure("NotFound", "Resource not found.");
                const child = yield* open({
                    graph,
                    deployment,
                    node: edge.target,
                    lock,
                    principal: actor,
                    claims,
                    enclosing: frame,
                    crossed: true,
                    ...(yield* issue(ref, outer, snapshot)),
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
                release: Object.freeze({ id: deployment.release, generation: deployment.generation }),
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
        return { view, check, follow, issue, observe: projected.observe };
    });

    // Rebuild each authority in the activation's own scope. A saved handle
    // identifies a path, never permission to bypass any link on that path.
    function restore(
        deployment: Deployment,
        principal: Values,
        issuers: readonly Issuer[]
    ): Effect.Effect<Issued, BackendError, Scope.Scope> {
        return Effect.gen(function* () {
            let issued: Issued = {};
            for (const [index, entry] of issuers.entries()) {
                // A package's private nodes can be opened from a different
                // release than the one that holds their reference and inputs.
                // Paths alone are ambiguous, even for two roots.
                const parent = yield* open({
                    graph: yield* catalog.resolve(entry.deployment.release),
                    deployment: entry.deployment,
                    lock: yield* RcMap.get(locks, entry.deployment.name),
                    principal,
                    claims: entry.claims,
                    node: entry.node,
                    inherited: entry.owner,
                    storageOwner: entry.storageOwner,
                    reference: entry.reference,
                    detached: true,
                    ...issued,
                });
                issued = yield* parent.issue(entry.ref);
                const next = issuers[index + 1]?.deployment ?? deployment;
                if (entry.deployment.name !== next.name) issued = { ...issued, grant: undefined };
            }
            return issued;
        });
    }
    type ReferenceAddress = Pick<
        Path,
        "deployment" | "principal" | "claims" | "node" | "inherited" | "storageOwner" | "reference"
    > & { readonly issuers: readonly Issuer[] };
    const referenceInstances = yield* makeInstancePool(
        (input: ReferenceAddress) =>
            Effect.gen(function* () {
                const { deployment, principal, issuers } = input;
                const lock = yield* RcMap.get(locks, deployment.name);
                yield* catalog.check(deployment);
                const graph = yield* catalog.resolve(deployment.release);
                const args = yield* restore(deployment, principal, issuers);
                return yield* open({ ...input, graph, lock, detached: true, ...args });
            }),
        { idleRetentionMs: ttl }
    );

    const bind = <const C extends ModuleContract>(name: string, contract: C) =>
        Effect.gen(function* () {
            const expected = yield* attempt(() => contractId(contract), "Invalid binding contract.");
            const range = "ontology" in contract ? contract.range : undefined;
            const lookup = Effect.gen(function* () {
                const deployment = Object.freeze(yield* catalog.current(name));
                if (deployment.for) return yield* failure("NotFound", "Open the issuing ontology reference.");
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
    return {
        publish: catalog.publish,
        publishUpload: makePublisher(catalog.publish, options.publication),
        current: catalog.current,
        plan,
        deploy,
        bind,
    };
});
