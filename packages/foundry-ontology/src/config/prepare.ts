import { handleTypes } from "@party-stack/ontology-spec/utils";
import {
    moduleObjects,
    verifyGraph,
    verifyRelease,
    type ReleaseGraph,
} from "@party-stack/ontology-storage/module";
import { Effect } from "effect";
import { planFoundryAutomations, isFoundryAutomation } from "./automations.js";
import { planCriteria, type FoundryCriteriaDeployment } from "./criteria.js";
import { planObjectPolicies } from "./objectPolicies.js";
import { plan as planFunctions, type FoundryDeployment, type Publication } from "./plan.js";
import type { ModuleRelease } from "@party-stack/ontology-spec";

/** Inspect the whole release before resolving credentials. An unsupported
 * operation blocks this target. Planning never installs a second executor. */
export const prepareFoundryDeployment = Effect.fn("Foundry.plan")(function* (
    input: ModuleRelease | ReleaseGraph,
    ontologyRid: string,
    target?: FoundryDeployment | FoundryCriteriaDeployment
) {
    const value = yield* Effect.try({
        try: () => ("nodes" in input ? verifyGraph(input) : verifyRelease(input)),
        catch: () => new TypeError("Invalid Foundry deployment input."),
    });
    const releases = "nodes" in value ? Object.values(value.releases) : [value];
    const automations = (yield* Effect.forEach(releases, (r) =>
        planFoundryAutomations(r, ontologyRid)
    )).flat();
    const blockers = automations.flatMap((rule) =>
        rule.kind === "unsupported"
            ? ["Unsupported Foundry automation " + rule.name + " (" + rule.reason + ")."]
            : []
    );
    if (automations.some((rule) => rule.kind !== "unsupported"))
        blockers.push(
            "Foundry monitor plans can be inspected as drafts. Publishing monitors is not implemented."
        );
    for (const { manifest } of releases) {
        const { ontology } = manifest;
        if (moduleObjects(manifest).some((row) => !isFoundryAutomation(row)))
            blockers.push(
                "Managed data objects require a target that reconciles their values and ownership."
            );
        const types = new Map(ontology.types.map((t) => [t.name, t.type]));
        if (
            ontology.objectTypes.some((o) =>
                o.properties.some((p) =>
                    Array.from(handleTypes(p.type, types)).some((h) => h.kind === "subscription")
                )
            )
        )
            blockers.push("Object-owned subscriptions require a transactional subscription host.");
    }
    const objectPolicies = releases.flatMap((r) => planObjectPolicies(r, ontologyRid));
    for (const policy of objectPolicies)
        if (policy.kind === "unsupported")
            blockers.push(
                "Unsupported Foundry object policy for " + policy.objectType + " (" + policy.reason + ")."
            );
    if (releases.some((r) => r.manifest.ontology.policy)) {
        blockers.push(
            "Object security policies can be inspected as drafts only. Deployment requires reviewing backing data access, markings and object permissions."
        );
        if (
            releases.some(
                (r) =>
                    r.manifest.ontology.policy &&
                    (r.manifest.ontology.actionTypes.length || r.manifest.ontology.functions.length)
            )
        )
            blockers.push("Object security does not implement action or function authorization.");
    }
    if (!target) blockers.push("Configure a Foundry deployment destination.");
    let publication: Publication | undefined;
    let criteria: ReturnType<typeof planCriteria> | undefined;
    if (target) {
        try {
            if ("submissionCriteria" in target) criteria = planCriteria(value, target);
            else publication = planFunctions(value, ontologyRid, target);
        } catch (cause) {
            blockers.push(cause instanceof Error ? cause.message : "Invalid Foundry publication.");
        }
    }
    const plan = {
        id: value.id,
        ontologyRid,
        functions: releases.flatMap((r) => r.manifest.ontology.functions.map((f) => f.name)),
        automations,
        objectPolicies,
        ...(criteria && { submissionCriteria: criteria }),
        blockers,
    };
    return {
        plan,
        criteria: blockers.length ? undefined : criteria,
        publication: blockers.length ? undefined : publication,
    };
});
