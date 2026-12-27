import { runAutomations } from "@party-stack/ontology-automations";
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
    if (!Object.keys(manifest.automations ?? {}).length) return;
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
    context?: Record<string, unknown>,
    guard?: OntologyProjectionOptions["guard"]
) {
    const service = yield* checkAutomationContext(manifest, context);
    if (!service) return;
    const ir = manifest.ontology;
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
    return yield* protect(
        runAutomations(manifest, {
            owner,
            backend: view.backend,
            identity: identity(["automation", service]),
        })
    );
});
