import { desiredCriteria } from "../meta/submissionCriteria.js";
import type { ModuleRelease } from "@party-stack/ontology-spec";
import type { ReleaseGraph } from "@party-stack/ontology-storage/module";

/** Reconcile only submission criteria of existing actions. Keys are IR names,
 * values are the exact Foundry action type RIDs in this ontology. */
export interface FoundryCriteriaDeployment {
    readonly submissionCriteria: Readonly<Record<string, string>>;
    readonly ontologyBranchRid: string;
    readonly expectedOntologyVersion: string;
}

export function planCriteria(input: ModuleRelease | ReleaseGraph, target: FoundryCriteriaDeployment) {
    const { submissionCriteria, ontologyBranchRid, expectedOntologyVersion } = target;
    if (!ontologyBranchRid.trim() || !expectedOntologyVersion.trim())
        throw new TypeError("Submission checks require a pinned branch and ontology version.");
    const node = "nodes" in input ? input.nodes[input.root] : undefined;
    if (
        "nodes" in input &&
        (Object.keys(input.nodes).length !== 1 ||
            Object.keys(input.releases).length !== 1 ||
            input.outputs ||
            !node ||
            node.implementation.kind !== "owned" ||
            node.implementation.storage ||
            node.implementation.history ||
            node.exports ||
            node.parameters ||
            node.router ||
            node.locals ||
            Object.keys(node.imports).length)
    )
        throw new TypeError("Submission criteria require a single action contract.");
    const release = "nodes" in input ? Object.values(input.releases)[0]! : input;
    const { ontology, implementation, imports, objects, components, indexes, migrations } = release.manifest;
    if (
        Object.keys(imports ?? {}).length ||
        Object.keys(objects ?? {}).length ||
        components ||
        indexes?.length ||
        migrations?.length ||
        ontology.policy ||
        ontology.context ||
        ontology.user ||
        ontology.types.length ||
        ontology.objectTypes.length ||
        ontology.linkTypes.length ||
        ontology.functions.length ||
        Object.keys(implementation.actionTypes ?? {}).length ||
        Object.keys(implementation.functions).length ||
        !ontology.actionTypes.length ||
        ontology.actionTypes.some((a) => a.program || a.returnType || !a.checks)
    )
        throw new TypeError(
            "Select only action contracts with explicit checks. This target does not deploy action implementations."
        );
    const rids = Object.values(submissionCriteria);
    if (
        rids.length !== ontology.actionTypes.length ||
        new Set(rids).size !== rids.length ||
        ontology.actionTypes.some(
            (a) => !Object.hasOwn(submissionCriteria, a.name) || !submissionCriteria[a.name]?.trim()
        )
    )
        throw new TypeError("Map each action name to one distinct existing action type RID.");
    for (const action of ontology.actionTypes) {
        if (action.id && action.id !== action.name && action.id !== submissionCriteria[action.name])
            throw new TypeError("Submission criteria belong to another action type RID.");
        desiredCriteria(action.checks!, action.parameters);
    }
    return {
        ontologyBranchRid,
        expectedOntologyVersion,
        actions: ontology.actionTypes.map((action) => ({
            action,
            actionTypeRid: submissionCriteria[action.name]!,
        })),
    };
}
