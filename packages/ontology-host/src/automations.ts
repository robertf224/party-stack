import { runAutomations } from "@party-stack/ontology-automations";
import {
    hasActiveWorkflows,
    hasWorkflowActions,
    type preparePrograms,
} from "@party-stack/ontology-backend/owned";
import { Effect } from "effect";
import { projectOntologyBackend, type OntologyProjectionOptions } from "./authorization.js";
import { CurrentInvocation } from "./binding.js";
import { failure, identity, protect } from "./deployments.js";
import { validateContext } from "./policyDefinition.js";
import type { OwnedBackendService } from "@party-stack/ontology-backend/owned";
import type { ReleaseManifest } from "@party-stack/ontology-spec";

/** A scheduled action is independent of whichever user opened the instance.
 * The host supplies its principal. A module cannot assign itself a role. */
export const checkAutomationContext = Effect.fnUntraced(function* (
    manifest: ReleaseManifest,
    context?: Record<string, unknown>
) {
    if (!Object.keys(manifest.automations ?? {}).length && !hasWorkflowActions(manifest)) return;
    const ir = manifest.ontology;
    if ((ir.context || ir.policy) && !context)
        return yield* failure("InvalidConfiguration", "A protected automation requires a service context.");
    return yield* validateContext(ir, ir.context ? (context ?? {}) : {});
});

/** Attach once per activation, before the runtime starts. The owner is used
 * for invalidation only. Reads and submissions both go through policy. */
export const activateAutomations = Effect.fn("Host.automations")(function* (
    manifest: ReleaseManifest,
    owner: OwnedBackendService,
    programs: ReturnType<typeof preparePrograms>,
    context?: Record<string, unknown>,
    guard?: OntologyProjectionOptions["guard"]
) {
    let service = yield* checkAutomationContext(manifest, context);
    const ir = manifest.ontology;
    if (!service) {
        // Removing the last trigger prevents new runs. Drain already accepted
        // ones only under their original service identity.
        if ((ir.policy || ir.context) && !context) return;
        const principal = ir.context ? (context ?? {}) : {};
        if (!(yield* protect(hasActiveWorkflows(identity(["automation", principal]), ir)))) return;
        service = yield* validateContext(ir, principal);
    }
    const view = yield* projectOntologyBackend(
        {
            ir,
            backend: owner,
            context: service,
            surface: ir.policy ? undefined : ir,
            guard: {
                check: guard?.check ?? Effect.void,
                run: (work) =>
                    Effect.provideService(guard ? guard.run(work) : work, CurrentInvocation, undefined),
            },
        },
        "owned"
    );
    const source = { owner, backend: view.backend, identity: identity(["automation", service]) };
    const runs = yield* protect(programs.activate(source));
    const rules = yield* protect(runAutomations(manifest, source));
    return { runs, rules };
});
