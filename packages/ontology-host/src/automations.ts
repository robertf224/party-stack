import { runAutomations, hasWorkflowActions, type preparePrograms } from "@party-stack/ontology-automations";
import { queryHandler, type BackendError, type OntologyBackendService } from "@party-stack/ontology-backend";
import {
    CurrentActionAuthorization,
    CurrentExecutionContext,
    CurrentQueryAuthorization,
} from "@party-stack/ontology-backend/policy";
import { replicaOwner, resolveType } from "@party-stack/ontology-spec/utils";
import { Effect } from "effect";
import {
    projectOntologyBackend,
    makeHostProjector,
    type OntologyProjectionOptions,
} from "./authorization.js";
import { CurrentInvocation } from "./binding.js";
import { attempt, failure, identity, protect, type Deployment } from "./deployments.js";
import type { OwnedBackendService } from "@party-stack/ontology-backend/owned";
import type { ReleaseManifest } from "@party-stack/ontology-spec";

/** The installation stores a user id. Resolve its live claims outside the
 * object's transaction each time it needs to read or submit an action. */
export interface PrincipalRequest {
    readonly user: string | number;
    readonly deployment: string;
    readonly ontology: string;
    readonly node: string;
    readonly instance: string;
}
export type ResolvePrincipal = (
    request: PrincipalRequest
) => Effect.Effect<({ readonly user: string | number } & Record<string, unknown>) | undefined, BackendError>;

export const checkExecutionOwner = Effect.fnUntraced(function* (
    manifest: ReleaseManifest,
    runAs?: Deployment["runAs"],
    resolve?: ResolvePrincipal
) {
    if (runAs !== undefined) yield* attempt(() => replicaOwner({ user: runAs }), "Invalid execution owner.");
    if (!Object.keys(manifest.automations ?? {}).length && !hasWorkflowActions(manifest)) return;
    if (runAs === undefined || typeof resolve !== "function")
        return yield* failure(
            "InvalidConfiguration",
            "Scheduled work requires a runAs account and a principal resolver."
        );
});

type Installation = Omit<PrincipalRequest, "user" | "ontology"> & {
    readonly runAs?: Deployment["runAs"];
    readonly resolvePrincipal?: ResolvePrincipal;
};

/** Attach once per activation. The scheduler has only invalidation hooks on
 * the authority. Each operation passes through a fresh policy projection. */
export const activateAutomations = Effect.fn("Host.automations")(
    function* (
        manifest: ReleaseManifest,
        owner: OwnedBackendService,
        programs: ReturnType<typeof preparePrograms>,
        installation: Installation,
        guard?: OntologyProjectionOptions["guard"]
    ) {
        const { runAs, resolvePrincipal, ...address } = installation;
        yield* checkExecutionOwner(manifest, runAs, resolvePrincipal);
        if (runAs === undefined) return;
        const ir = manifest.ontology;
        const key = identity(["automation", { user: runAs }]);
        // Removing a trigger does not cancel previously accepted actions.
        const execution = yield* protect(programs.open(key, replicaOwner({ user: runAs })));
        const dashboard = execution?.dashboard;
        if (!Object.keys(manifest.automations ?? {}).length && !execution?.activate) return { dashboard };
        if (!resolvePrincipal)
            return yield* failure("InvalidConfiguration", "Active workflows require a principal resolver.");
        const request = Object.freeze({ ...address, user: runAs, ontology: ir.id! });
        const projector = makeHostProjector();
        const type = ir.context?.type && resolveType(ir, ir.context.type);
        const fields = type?.kind === "struct" ? type.value.fields.map((f) => f.name) : [];
        // Compiling a view also plans the indexes for policy reads. Reuse it only
        // while the current grant matches. Row-level checks still run in each
        // read snapshot and in each action's transaction.
        let last: { access: string; backend: OntologyBackendService } | undefined;
        const principal = Effect.gen(function* () {
            if (guard) yield* guard.check;
            const actor = yield* resolvePrincipal(request);
            if (!actor || actor.user !== runAs) {
                last = undefined;
                return yield* failure("Forbidden", "The execution account is unavailable.");
            }
            const access = yield* attempt(() => identity(actor), "Invalid execution principal.");
            if (last?.access === access) return last.backend;
            const context = Object.fromEntries(
                fields.filter((k) => Object.hasOwn(actor, k)).map((k) => [k, actor[k]])
            );
            const { view } = yield* projector(
                {
                    ir,
                    backend: owner,
                    context,
                    surface: ir.policy ? undefined : ir,
                    guard: {
                        user: runAs,
                        receiptScope: key,
                        receiptAccess: access,
                        check: guard?.check ?? Effect.void,
                        run: (work) => (guard ? guard.run(work) : work),
                    },
                },
                "owned"
            );
            last = { access, backend: view.backend };
            return view.backend;
        });
        const authorized = <A>(run: (backend: OntologyBackendService) => Effect.Effect<A, BackendError>) =>
            Effect.provideService(Effect.flatMap(principal, run), CurrentInvocation, undefined);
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
        const source = {
            owner,
            backend,
            identity: key,
        };
        const runs = execution?.activate ? yield* protect(execution.activate(source)) : undefined;
        const rules = yield* protect(runAutomations(manifest, source));
        return { runs, rules, dashboard };
    },
    (initialize) =>
        // The first caller opening a lazy child can itself be an action or
        // function. Never install that invocation as the scheduler's identity.
        initialize.pipe(
            Effect.provideService(CurrentInvocation, undefined),
            Effect.provideService(CurrentExecutionContext, undefined),
            Effect.provideService(CurrentActionAuthorization, undefined),
            Effect.provideService(CurrentQueryAuthorization, undefined)
        )
);

/** Grant a regular read-only ontology on a separate binding. Opening it and
 * subsequent reads keep the original instance's revocation fence. */
export const openWorkflows = Effect.fn("Host.workflows")(function* (
    backend: OwnedBackendService,
    user: string | number,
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
