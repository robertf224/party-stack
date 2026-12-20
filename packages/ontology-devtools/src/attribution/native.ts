import { demandId } from "../replicationActivity.js";
import { queryConsumers, type DemandOwner } from "./registry.js";
import type { OntologyDiagnostics, QueryDocument } from "@party-stack/ontology";

/** A shared producer can have many users and a correlated query can need many
 * physical scans. Only the originating view can recognize a snapshot. */
export function queryOwners(diagnostics: OntologyDiagnostics | undefined) {
    const tracked = new Map<string, { owners: DemandOwner[]; queries: QueryDocument[] }>();
    if (!diagnostics?.queryPlan) return tracked;
    for (const { owner, collection } of queryConsumers()) {
        const plan = diagnostics.queryPlan(collection);
        if (!plan) continue;
        for (const scan of plan.demands) {
            const key = demandId(scan);
            const entry = tracked.get(key) ?? { owners: [], queries: [] };
            if (!entry.owners.some((o) => o.id === owner.id)) entry.owners.push(owner);
            if (!entry.queries.includes(plan.document)) entry.queries.push(plan.document);
            tracked.set(key, entry);
        }
    }
    return tracked;
}
