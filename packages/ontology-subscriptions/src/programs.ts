import { BackendError } from "@party-stack/ontology-backend";
import { actionExpressions } from "@party-stack/ontology-backend/actions";
import {
    CurrentActionAuthorization,
    CurrentExecutionContext,
    CurrentUser,
    receiptScope,
} from "@party-stack/ontology-backend/policy";
import { replicaOwner, type UserId } from "@party-stack/ontology-spec/utils";
import { readProgram, verifyRelease } from "@party-stack/ontology-storage/module";
import { Effect } from "effect";
import { fingerprint } from "./identity.js";
import { activitySurface } from "./workflowModule.js";
import { activateWorkflows, workflowScope, type WorkflowRunner } from "./workflows.js";
import { workflowStore, installedWorkflows } from "./workflowStore.js";
import type { HostedWorkflows } from "./workflows.js";
import type { OwnedModuleOptions } from "@party-stack/ontology-backend/owned";
import type { ModuleRelease, ReleaseManifest } from "@party-stack/ontology-spec";

const unbound = () =>
    new BackendError({
        operation: "workflow",
        kind: "InvalidConfiguration",
        retryable: false,
        actionOutcome: "not-committed",
        message: "The durable action needs an active workflow runner.",
    });
export const hasWorkflowActions = (manifest: ReleaseManifest) =>
    Object.values(manifest.implementation?.actions ?? {}).some((a) => a.kind === "workflow");

/** Acceptance joins the authorized action's transaction and receipt scope.
 * Every later step reopens a view for that same authenticated user. */
export function preparePrograms(input: ModuleRelease, environments?: HostedWorkflows["environments"]) {
    const programs = hasWorkflowActions(input.manifest);
    const { manifest, artifacts } = programs ? verifyRelease(input) : input;
    const { ontology: ir } = manifest;
    const mutators: Record<string, NonNullable<OwnedModuleOptions["mutators"]>[string]> = Object.create(null);
    let active: WorkflowRunner | undefined;
    for (const [name, action] of Object.entries(manifest.implementation.actions ?? {})) {
        if (action.kind !== "workflow") continue;
        const program = readProgram(ir, name, artifacts[action.artifact]!);
        mutators[name] = Effect.fn("Program.accept")(function* (tx, request) {
            const runner = active;
            if (!runner) return yield* unbound();
            const context = yield* CurrentExecutionContext;
            const auth = yield* CurrentActionAuthorization;
            const scope = auth?.scope ?? receiptScope(context ?? {});
            if ((yield* CurrentUser) === undefined)
                return yield* new BackendError({
                    operation: "workflow",
                    kind: "Forbidden",
                    retryable: false,
                    actionOutcome: "not-committed",
                    message: "A durable action requires an authenticated user.",
                });
            const parameters = yield* actionExpressions({ ir, tx, request, context }).resolve;
            const runId = fingerprint([scope, name, request.id]);
            yield* runner.start(program, { id: runId, parameters, submission: { action: name } }).pipe(
                Effect.mapError(
                    (cause) =>
                        new BackendError({
                            operation: "workflow",
                            kind: cause._tag === "RuntimeError" ? "InvalidRequest" : "Unavailable",
                            retryable: cause._tag !== "RuntimeError",
                            actionOutcome: "not-committed",
                            message: "Unable to start the durable action.",
                        })
                )
            );
            return { runId };
        });
    }
    const open = Effect.fn("Program.open")(function* (identity: string) {
        const scope = workflowScope(identity, ir);
        if (!programs && !(yield* installedWorkflows(scope))) return;
        const store = yield* workflowStore(scope);
        if (!programs && !store.initial) return;
        const dashboard = store.database;
        if (!programs && !store.initial?.active) return { dashboard };
        const activate = Effect.fn("Program.activate")(function* (
            source: Pick<HostedWorkflows, "owner" | "forUser">
        ) {
            const runner = yield* activateWorkflows(
                { ...source, ir, identity, functions: manifest.implementation.functions, environments },
                store
            );
            yield* Effect.acquireRelease(
                Effect.sync(() => {
                    active = runner;
                }),
                () =>
                    Effect.sync(() => {
                        if (active === runner) active = undefined;
                    })
            );
            return runner;
        });
        return { dashboard, activate };
    });
    return { mutators, open };
}

/** The private installation outlives a particular action binding. Even a
 * release without new entry points must finish its existing submissions.
 * Neither the host nor an importing application needs the private schema. */
export const workflowComponent = {
    name: "workflows",
    required: hasWorkflowActions,
    prepare(input: ModuleRelease, environments?: HostedWorkflows["environments"]) {
        const program = preparePrograms(input, environments);
        return {
            mutators: program.mutators,
            activate: Effect.fnUntraced(function* (
                identity: string,
                source: Pick<HostedWorkflows, "owner" | "forUser">
            ) {
                const installed = yield* program.open(identity);
                if (!installed) return [];
                if (installed.activate) yield* installed.activate(source);
                return [
                    {
                        backend: installed.dashboard,
                        surface: activitySurface,
                        context: (user: UserId) => ({ user: replicaOwner({ user }) }),
                    },
                ];
            }),
        };
    },
};
