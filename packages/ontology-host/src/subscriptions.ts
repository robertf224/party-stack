import { queryHandler, type BackendError, type OntologyBackendService } from "@party-stack/ontology-backend";
import {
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
import { replicaOwner, resolveType, userId, type UserId } from "@party-stack/ontology-spec/utils";
import { moduleObjects } from "@party-stack/ontology-storage/module";
import {
    manageSubscriptions,
    hasWorkflowActions,
    type preparePrograms,
} from "@party-stack/ontology-subscriptions/hosting";
import { Effect } from "effect";
import {
    projectOntologyBackend,
    makeHostProjector,
    type OntologyProjectionOptions,
} from "./authorization.js";
import { CurrentInvocation } from "./binding.js";
import { attempt, failure, identity, protect, type Deployment } from "./deployments.js";
import { reconcileObjects } from "./objects.js";
import type { ReleaseManifest } from "@party-stack/ontology-spec";

/** The installation stores a user id. Resolve its live claims outside the
 * object's transaction each time it needs to read or submit an action. */
export interface PrincipalRequest {
    readonly user: UserId;
    readonly deployment: string;
    readonly ontology: string;
    readonly node: string;
    readonly instance: string;
}
export type ResolvePrincipal = (
    request: PrincipalRequest
) => Effect.Effect<({ readonly user: UserId } & Record<string, unknown>) | undefined, BackendError>;

export const checkExecutionIdentity = Effect.fnUntraced(function* (
    manifest: ReleaseManifest,
    installedBy?: Deployment["installedBy"],
    resolve?: ResolvePrincipal
) {
    if (installedBy !== undefined) yield* attempt(() => userId(installedBy), "Invalid installer.");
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
    if (
        !resolve &&
        (managed || subscriptionFields(ir).size || hasWorkflowActions(manifest)) &&
        ir.context?.type
    ) {
        const type = resolveType(ir, ir.context.type);
        if (
            type.kind !== "struct" ||
            type.value.fields.some((f) => f.name !== "user" && resolveType(ir, f.type).kind !== "optional")
        )
            return yield* failure(
                "InvalidConfiguration",
                "Supply resolvePrincipal for required context fields beyond user."
            );
    }
});

type Installation = Omit<PrincipalRequest, "user" | "ontology"> & {
    readonly installedBy?: Deployment["installedBy"];
    readonly resolvePrincipal?: ResolvePrincipal;
};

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

/** Attach once per activation. The scheduler has only invalidation hooks on
 * the authority. Each operation passes through a fresh policy projection. */
export const activateSubscriptions = Effect.fn("Host.subscriptions")(function* (
    manifest: ReleaseManifest,
    owner: OwnedBackendService,
    programs: ReturnType<typeof preparePrograms>,
    installation: Installation,
    guard?: OntologyProjectionOptions["guard"]
) {
    const { installedBy, resolvePrincipal, ...address } = installation;
    yield* checkExecutionIdentity(manifest, installedBy, resolvePrincipal);
    const ir = manifest.ontology;
    const resolve: ResolvePrincipal = resolvePrincipal ?? (({ user }) => Effect.succeed({ user }));
    // The installer and a running subscription have already resolved an
    // execution account. Never resolve it again inside a joined install.
    const resolved = new WeakSet<Projection>();
    const makeSource = (user: UserId) => {
        const key = identity(["subscription", { user }]);
        const request = Object.freeze({ ...address, user, ontology: ir.id! });
        const projector = makeHostProjector();
        const type = ir.context?.type && resolveType(ir, ir.context.type);
        const fields = type?.kind === "struct" ? type.value.fields.map((f) => f.name) : [];
        // Compiling a view also plans the indexes for policy reads. Reuse it only
        // while the current grant matches. Row-level checks still run in each
        // read snapshot and in each action's transaction.
        let last:
            | {
                  access: string;
                  projection: Projection;
                  backend: OntologyBackendService;
                  incremental?: QueryMaintenance;
              }
            | undefined;
        const principal = Effect.gen(function* () {
            if (guard) yield* guard.check;
            const actor = yield* resolve(request);
            if (!actor || actor.user !== user) {
                last = undefined;
                return yield* failure("Forbidden", "The execution account is unavailable.");
            }
            const access = yield* attempt(() => identity(actor), "Invalid execution principal.");
            if (last?.access === access) return last;
            const context = Object.fromEntries(
                fields.filter((k) => Object.hasOwn(actor, k)).map((k) => [k, actor[k]])
            );
            const { view, incremental, projection } = yield* projector(
                {
                    ir,
                    backend: owner,
                    context,
                    surface: ir.policy ? undefined : ir,
                    guard: {
                        user,
                        receiptScope: key,
                        receiptAccess: access,
                        check: guard?.check ?? Effect.void,
                        run: (work) => (guard ? guard.run(work) : work),
                    },
                },
                "owned"
            );
            resolved.add(projection);
            last = { access, backend: view.backend, incremental, projection };
            return last;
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
            query: queryHandler(
                (query, options) => authorized((b) => b.query(query, options)),
                (selection, options) => authorized((b) => b.query(selection, options))
            ),
            applyAction: (request) => authorized((b) => b.applyAction(request)),
            executeFunction: (name, args, uploads) =>
                authorized((b) => b.executeFunction(name, args, uploads)),
        };
        const maintain: QueryMaintenance = (document, inputs) => {
            let current: QueryMaintenance | undefined;
            let read: ReturnType<QueryMaintenance> | undefined;
            return (writes) =>
                Effect.flatMap(principal, ({ incremental }) => {
                    if (!incremental) {
                        current = undefined;
                        read = undefined;
                        return Effect.succeed(undefined);
                    }
                    if (current !== incremental) {
                        current = incremental;
                        read = incremental(document, inputs);
                    }
                    return read!(writes);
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
    // Cache the compiled projection per user. Resolving the account and
    // checking its current claims still happen on every read and write.
    const sources = new Map<UserId, ReturnType<typeof makeSource>>();
    const sourceFor = (user: UserId) => {
        const prior = sources.get(user);
        if (prior) return prior;
        if (sources.size >= 64) sources.delete(sources.keys().next().value!);
        const source = makeSource(user);
        sources.set(user, source);
        return source;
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
    // A run belongs to its submitting user. The partition and the wake
    // mechanism are shared, even if the release stops accepting new runs.
    const execution = yield* protect(programs.open(identity(["workflows", address])));
    const dashboard = execution?.dashboard;
    const runs = execution?.activate
        ? yield* protect(execution.activate({ owner, forUser: (id) => sourceFor(id).backend }))
        : undefined;
    return { runs, dashboard };
}, outsideSession);

/** Grant a regular read-only ontology on a separate binding. Opening it and
 * subsequent reads keep the original instance's revocation fence. */
export const openWorkflows = Effect.fn("Host.workflows")(function* (
    backend: OwnedBackendService,
    user: UserId,
    guard?: OntologyProjectionOptions["guard"]
) {
    if (guard) yield* guard.check;
    const account = yield* attempt(() => replicaOwner({ user }), "Invalid workflow viewer.");
    return yield* projectOntologyBackend(
        {
            backend,
            ir: backend.storage.ir,
            context: { user: account },
            guard,
        },
        "owned"
    );
});
