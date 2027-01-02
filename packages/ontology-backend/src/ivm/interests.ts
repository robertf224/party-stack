import { planTemporalQuery } from "@party-stack/ontology-spec/query/ir";
import { userObjectName } from "@party-stack/ontology-spec/utils";
import { candidateKeys, type Key } from "@party-stack/ontology-storage";
import { moduleFingerprint } from "@party-stack/ontology-storage/module";
import { Effect } from "effect";
import { grantImpact } from "../policy/planner.js";
import { policyProperties } from "../policy/view.js";
import { queryObjectTypes } from "../query.js";
import { flatPlan } from "./plan.js";
import type { Projection } from "./authorized.js";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";

export const interestKey = (objectType: string, key?: Key) =>
    JSON.stringify(key === undefined ? [objectType] : [objectType, key]);

// A grant is resolved anew on each read. Neither a creator's current
// attributes nor any placeholder supplied while planning can pin these keys.
function dependsOnContext(value: unknown): boolean {
    if (!value || typeof value !== "object") return false;
    if (
        "kind" in value &&
        (value.kind === "contextReference" || value.kind === "user" || value.kind === "uuid")
    )
        return true;
    return Object.values(value).some(dependsOnContext);
}

// A specialized policy has already eliminated static role checks. Equality
// of two result sets is insufficient: a later write can distinguish their
// filters. Include the effective grant, its masks and the exposed read schema.
// Never share a query that depends on request context or a live account check.
export function sharedReadScope({ ir, visible }: Projection, document: QueryDocument) {
    if (ir.context || visible.context || userObjectName(ir) || dependsOnContext(document)) return;
    if (dependsOnContext(ir.policy?.objects)) {
        // A private rule on unrelated data need not unshare the public
        // catalog. Reuse the evaluator's exact all-rows/all-fields proof.
        const types = queryObjectTypes(visible, planTemporalQuery(document)?.at(0) ?? document);
        if (!types) return;
        const fields = policyProperties(ir);
        if (!types.every((name) => fields.unrestricted(name))) return;
    }
    return moduleFingerprint([
        ir.policy?.objects,
        visible.types,
        visible.objectTypes,
        visible.linkTypes,
        visible.user,
    ]);
}

/** Derive conservative wake dependencies from the same scan and grant
 * proofs as live maintenance. Never restrict a self join, moving temporal
 * boundary or another grant source to the selected row's primary key. */
export const queryInterests = Effect.fnUntraced(function* (
    ir: OntologyIR,
    document: QueryDocument,
    inputs?: Record<string, unknown>,
    user?: Key
) {
    const temporal = planTemporalQuery(document);
    const types = queryObjectTypes(ir, temporal?.at(0) ?? document);
    if (!types) return ["*"];
    const keys = new Set<string>();
    const account = userObjectName(ir);
    if (account && user !== undefined) keys.add(interestKey(account, user));
    const stable = temporal?.dependencies ?? document;
    const flat =
        types.length === 1 && !dependsOnContext(stable)
            ? yield* flatPlan({ ir }, stable, { inputs }).pipe(Effect.orElseSucceed(() => undefined))
            : undefined;
    for (const type of types) {
        const impact = grantImpact(ir, type);
        const selected =
            flat && impact.perKey && flat.request.scan.objectType === type
                ? candidateKeys(
                      flat.request.scan.query?.where,
                      ir.objectTypes.find((t) => t.name === type)!.primaryKey
                  )
                : undefined;
        for (const source of impact.types) {
            if (source === type && selected) for (const key of selected) keys.add(interestKey(type, key));
            else keys.add(interestKey(source));
        }
    }
    return [...keys];
});
