import { type BackendError, type OntologyBackendService } from "@party-stack/ontology-backend";
import {
    deploy,
    type DeployOptions,
    subscriptionFields,
    type OwnedBackendService,
    type QueryMaintenance,
    type Projection,
} from "@party-stack/ontology-backend/owned";
import {
    CurrentActionAuthorization,
    CurrentExecutionContext,
    CurrentUser,
    CurrentQueryAuthorization,
} from "@party-stack/ontology-backend/policy";
import { usesActionState } from "@party-stack/ontology-spec";
import { resolveType, userId, type UserId } from "@party-stack/ontology-spec/utils";
import { contractId, moduleObjects } from "@party-stack/ontology-storage/module";
import {
    hasPrivateActions,
    prepareModules,
    manageSubscriptions,
} from "@party-stack/ontology-subscriptions/hosting";
import { Effect, Stream } from "effect";
import {
    projectOntologyBackend,
    makeHostProjector,
    type OntologyProjectionOptions,
} from "./authorization.js";
import { CurrentInvocation } from "./binding.js";
import { attempt, failure, identity, protect, type Deployment } from "./deployments.js";
import { reconcileObjects } from "./objects.js";
import type { backgroundEgress, DispatchHttp, resolveHandlers } from "./egress.js";
import type { ReleaseManifest, ModuleRelease, OntologyIR } from "@party-stack/ontology-spec";

export const requiresPersistence = (manifest: ReleaseManifest) =>
    subscriptionFields(manifest.ontology).size > 0 || hasPrivateActions(manifest);

export const checkServiceActions = Effect.fnUntraced(function* (
    manifest: ReleaseManifest,
    installedBy?: Deployment["installedBy"]
) {
    if (installedBy !== undefined) yield* attempt(() => userId(installedBy), "Invalid installer.");
    for (const entry of Object.values(manifest.implementation?.actionTypes ?? {})) {
        if (!usesActionState(entry) || entry.runAs === undefined) continue;
        if (!manifest.ontology.policy || !manifest.ontology.user)
            return yield* failure(
                "InvalidConfiguration",
                "Running as a service account requires a user and policy."
            );
        if (entry.runAs !== installedBy)
            return yield* failure("Forbidden", "Install as the account that runs these actions.");
    }
});
export const checkInstallation = Effect.fnUntraced(function* (
    manifest: ReleaseManifest,
    installedBy?: Deployment["installedBy"]
) {
    yield* checkServiceActions(manifest, installedBy);
    const objects = moduleObjects(manifest);
    if (objects.some((object) => object.target))
        return yield* failure(
            "InvalidConfiguration",
            "This host cannot install objects in a provider system ontology."
        );
    const managed = objects.length > 0;
    if (managed && installedBy === undefined)
        return yield* failure("Forbidden", "Managed objects require an authenticated installer.");
    // An ID is enough when the policy reads membership from the ontology.
    // Omit optional session fields on a wake. Never persist or invent a
    // tenant, role or other external claim.
    const { ontology: ir } = manifest;
    if ((managed || requiresPersistence(manifest)) && ir.context?.type) {
        const type = resolveType(ir, ir.context.type);
        if (
            type.kind !== "struct" ||
            type.value.fields.some((f) => resolveType(ir, f.type).kind !== "optional")
        )
            return yield* failure(
                "InvalidConfiguration",
                "Background actions can require a user, but session inputs must be optional."
            );
    }
});

interface Installation {
    readonly deployment: string;
    readonly node: string;
    readonly instance: string;
    readonly installedBy?: Deployment["installedBy"];
}

// The first caller opening a lazy child can itself be an action. Neither
// that invocation nor a session creating a rule should donate its claims.
function outsideSession<A, E, R>(effect: Effect.Effect<A, E, R>) {
    return effect.pipe(
        Effect.provideService(CurrentInvocation, undefined),
        Effect.provideService(CurrentExecutionContext, undefined),
        Effect.provideService(CurrentUser, undefined),
        Effect.provideService(CurrentActionAuthorization, undefined),
        Effect.provideService(CurrentQueryAuthorization, undefined)
    );
}

type ModuleOptions = Omit<DeployOptions, "mutators"> & {
    readonly installation: Installation;
    readonly guard?: OntologyProjectionOptions["guard"] & {
        readonly destinations?: Readonly<Record<string, string>>;
        readonly handlers?: Effect.Success<ReturnType<typeof resolveHandlers>>;
        readonly egress?: ReturnType<typeof backgroundEgress>;
    };
};

/** Install a release on one scoped runtime. Platform entry points own the
 * incoming caller, durable address and alarm. The same activation sequence
 * applies whether the first event is an RPC, an alarm or a local open. */
export const activateModule = Effect.fn("Host.activateModule")(function* (
    release: ModuleRelease,
    options: ModuleOptions
) {
    const { installation, guard, ...bindings } = options;
    yield* checkInstallation(release.manifest, installation.installedBy);
    const privateModules = yield* attempt(
        () => prepareModules(release, guard?.destinations),
        "Invalid module actions."
    );
    const installed = yield* deploy(release, { ...bindings, mutators: privateModules.mutators });
    const backend = yield* installed.open;
    const active = yield* activateSubscriptions(
        release.manifest,
        backend,
        privateModules,
        installation,
        guard
    );
    return { id: installed.id, backend, ...active };
}, outsideSession);

/** Attach once per activation. The scheduler has only invalidation hooks on
 * the authority. Each operation passes through a fresh policy projection. */
const activateSubscriptions = Effect.fn("Host.subscriptions")(function* (
    manifest: ReleaseManifest,
    owner: OwnedBackendService,
    privateModules: ReturnType<typeof prepareModules>,
    installation: Installation,
    guard?: OntologyProjectionOptions["guard"] & {
        readonly handlers?: Effect.Success<ReturnType<typeof resolveHandlers>>;
        readonly egress?: ReturnType<typeof backgroundEgress>;
    }
) {
    const { installedBy, ...address } = installation;
    const ir = manifest.ontology;
    const projector = makeHostProjector();
    // A managed object and its subscription share one admission. Keep the
    // per-row checks inside the authority's actual read/write transaction.
    const resolved = new WeakSet<Projection>();
    const makeSource = (user: UserId) => {
        const key = identity(["subscription", { user }]);
        const context = ir.user ? { user } : {};
        let cached:
            | {
                  invocation?: Effect.Success<typeof CurrentInvocation>;
                  projection: Projection;
                  backend: OntologyBackendService;
                  incremental?: QueryMaintenance;
              }
            | undefined;
        const principal = Effect.gen(function* () {
            if (guard) yield* guard.check;
            if (cached) return cached;
            let invocation: Effect.Success<typeof CurrentInvocation>;
            const { view, incremental, projection, verifyEgress } = yield* projector(
                {
                    ir,
                    backend: owner,
                    context,
                    surface: ir.policy ? undefined : ir,
                    guard: {
                        user,
                        receiptScope: key,
                        receiptAccess: key,
                        check: guard?.check ?? Effect.void,
                        run: (work) => {
                            const checked = guard ? guard.run(work) : work;
                            return invocation
                                ? Effect.provideService(checked, CurrentInvocation, invocation)
                                : checked;
                        },
                    },
                },
                "owned"
            );
            const outbound = guard?.egress?.(verifyEgress, dispatchHttp, user);
            if (outbound)
                invocation = Object.freeze({
                    user,
                    receiptScope: key,
                    receiptAccess: key,
                    context,
                    imports: Object.freeze({}),
                    egress: outbound.fixed,
                    values: outbound.values,
                    openEgress: outbound.sourced,
                    egressIssuers: outbound.issuers,
                });
            resolved.add(projection);
            cached = { backend: view.backend, incremental, projection, invocation };
            return cached;
        });
        const authorized = <A>(run: (backend: OntologyBackendService) => Effect.Effect<A, BackendError>) =>
            Effect.provideService(
                Effect.flatMap(principal, ({ backend }) => run(backend)),
                CurrentInvocation,
                undefined
            );
        const backend: OntologyBackendService = {
            name: owner.name,
            sourceId: owner.sourceId,
            supportsIdempotency: owner.supportsIdempotency,
            actionCapabilities: owner.actionCapabilities,
            execute: (query, options) => authorized((b) => b.execute(query, options)),
            applyAction: (request) => authorized((b) => b.applyAction(request)),
            streamFunction: (name, args) =>
                Stream.unwrap(
                    Effect.map(
                        principal,
                        ({ backend }) =>
                            backend.streamFunction?.(name, args) ??
                            Stream.fail(failure("NotImplemented", "Function streaming is unavailable."))
                    )
                ).pipe(Stream.provideService(CurrentInvocation, undefined)),
            executeFunction: (name, args, uploads) =>
                authorized((b) => b.executeFunction(name, args, uploads)),
        };
        const maintain: QueryMaintenance = (document, compile) => {
            const open = (incremental: QueryMaintenance) => incremental(document, compile);
            let read: ReturnType<typeof open> | undefined;
            return (writes) =>
                Effect.flatMap(principal, ({ incremental }) => {
                    if (!incremental) return Effect.succeed(undefined);
                    read ??= open(incremental);
                    return read(writes);
                }).pipe(Effect.provideService(CurrentInvocation, undefined));
        };
        return {
            owner,
            backend,
            maintain,
            principal,
            identity: key,
        };
    };
    // Cache only the compiled policy. Membership and permissions remain data.
    const sources = new Map<UserId, ReturnType<typeof makeSource>>();
    const sourceFor = (user: UserId) => {
        const prior = sources.get(user);
        if (prior) return prior;
        if (sources.size >= 64) sources.delete(sources.keys().next().value!);
        const source = makeSource(user);
        sources.set(user, source);
        return source;
    };
    const dispatchHttp: DispatchHttp = (slot, exchange, caller) => {
        const handler = guard?.handlers?.get(slot);
        if (!handler || exchange.event.slot !== slot)
            return Effect.fail(failure("Forbidden", "Invalid egress implementation."));
        const principal = handler.runAs ?? caller;
        if (principal === undefined)
            return Effect.fail(failure("Unauthenticated", "An egress handler requires a principal."));
        // The source grant has already been checked under the caller. Supply
        // only the handler's scoped identity and fixed imports to its code.
        return outsideSession(
            Effect.flatMap(sourceFor(principal).principal, ({ invocation }) =>
                Effect.provideService(
                    handler.invoke(owner.storage, exchange, caller),
                    CurrentInvocation,
                    invocation
                )
            )
        );
    };
    yield* protect(
        manageSubscriptions(owner, sourceFor, (user, request) => {
            if (resolved.has(request)) return Effect.succeed(request);
            return outsideSession(Effect.map(sourceFor(user).principal, (principal) => principal.projection));
        })
    );
    yield* protect(
        reconcileObjects(
            owner,
            manifest,
            installedBy === undefined ? undefined : sourceFor(installedBy).principal
        )
    );
    const resources = new Map<string, InstalledExport>();
    const outputs = yield* protect(privateModules.activate(address, { owner, forUser: sourceFor }));
    for (const output of outputs) {
        const id = output.surface.id;
        if (!id || resources.has(id))
            return yield* failure("InvalidConfiguration", "Missing or duplicate module export.");
        resources.set(id, output);
    }
    return { outputs: resources, dispatchHttp };
}, outsideSession);

interface InstalledExport {
    readonly backend: OwnedBackendService;
    readonly surface: OntologyIR;
    readonly context: (user: UserId) => Record<string, unknown>;
}
export type ModuleOutputs = ReadonlyMap<string, InstalledExport>;

/** An output is an ordinary policy-projected ontology. Neither the
 * implementation nor private state is addressable through the contract. */
export const openModuleOutput = Effect.fn("Host.openExport")(function* (
    resources: ModuleOutputs,
    contract: OntologyIR,
    user: UserId,
    guard?: OntologyProjectionOptions["guard"]
) {
    if (guard) yield* guard.check;
    const output = contract.id && resources.get(contract.id);
    if (
        !output ||
        !(yield* attempt(
            () => contractId(contract) === contractId(output.surface),
            "Invalid exported contract."
        ))
    )
        return yield* failure("NotFound", "Unknown module export.");
    const context = yield* attempt(() => output.context(user), "Invalid export viewer.");
    return yield* projectOntologyBackend(
        { backend: output.backend, ir: output.backend.storage.ir, surface: output.surface, context, guard },
        "owned"
    );
});
