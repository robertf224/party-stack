import { replicaOwner } from "@party-stack/ontology-spec/utils";
import { readProgram, verifyRelease } from "@party-stack/ontology-storage/module";
import { Effect } from "effect";
import { actionExpressions } from "./actions.js";
import { BackendError } from "./errors.js";
import { fingerprint } from "./identity.js";
import { CurrentActionAuthorization, CurrentExecutionContext, receiptScope } from "./policy.js";
import { makeWorkflowRunner, hasActiveWorkflows, type WorkflowRunner } from "./workflows.js";
import type { OntologyBackendService } from "./index.js";
import type { OwnedBackendService, OwnedModuleOptions } from "./owned.js";
import type { WorkflowReporting } from "./workflowOntology.js";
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

/** Bind portable programs at the same boundary as JS mutators. The principal
 * used to execute later steps is a host decision. Acceptance still runs in
 * the caller's authorized write transaction and shares its receipt scope. */
export function preparePrograms(input: ModuleRelease) {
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
            const user = auth?.user ?? context?.user;
            const requestedBy = user === undefined ? undefined : replicaOwner({ user });
            const parameters = yield* actionExpressions({ ir, tx, request, context }).resolve;
            const runId = fingerprint([scope, name, request.id]);
            yield* runner
                .start(program, { id: runId, parameters, submission: { action: name, requestedBy } })
                .pipe(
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
    const activate = Effect.fn("Program.activate")(function* (source: {
        readonly identity: string;
        readonly reporting?: WorkflowReporting;
        readonly backend: OntologyBackendService;
        readonly owner: OwnedBackendService;
    }) {
        if (!programs && !(yield* hasActiveWorkflows(source.identity, ir))) return;
        const runner = yield* makeWorkflowRunner({ ...source, ir });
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
    return { mutators, activate };
}
