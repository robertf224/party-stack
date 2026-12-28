import { planTemporalQuery } from "@party-stack/ontology-spec/query/ir";
import { userObjectName } from "@party-stack/ontology-spec/utils";
import { candidateKeys, type Key } from "@party-stack/ontology-storage";
import { Effect } from "effect";
import { grantImpact } from "../policy/planner.js";
import { queryObjectTypes } from "../query.js";
import { flatPlan } from "./plan.js";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";

export const interestKey = (objectType: string, key?: Key) =>
    JSON.stringify(key === undefined ? [objectType] : [objectType, key]);

// A grant is resolved anew on each read. Neither a creator's current
// attributes nor any placeholder supplied while planning can pin these keys.
function dependsOnContext(value: unknown): boolean {
    if (!value || typeof value !== "object") return false;
    if ("kind" in value && value.kind === "literal") return false;
    if ("kind" in value && (value.kind === "contextReference" || value.kind === "user")) return true;
    return Object.values(value).some(dependsOnContext);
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
