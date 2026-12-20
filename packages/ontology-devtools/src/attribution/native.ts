import { resolveQuerySources } from "@party-stack/ontology/query/ir";
import { demandId } from "../replicationActivity.js";
import { queryConsumers, type DemandOwner } from "./registry.js";
import type {
    Expression,
    LiveQueryPlan,
    OntologyDiagnostics,
    OntologyIR,
    QueryDocument,
} from "@party-stack/ontology";

type Projection = { objectType: string; fields: readonly string[] };
type ProjectionIndex = WeakMap<object, Projection>;
const indexes = new WeakMap<object, ProjectionIndex>();

const fieldName = (name: string, expr: Expression) =>
    expr.kind === "getAt" && expr.value.source.kind === "localReference" ? expr.value.path.join(".") : name;

/** Follow only the explicit selections in a result. Never enumerate the user's
 * objects, inspect a scalar/attachment, or guess provenance by primary key.
 * Build once per ready snapshot, only while the inspector needs fragments. */
function projections(snapshot: object, plan: LiveQueryPlan, ir: OntologyIR) {
    const cached = indexes.get(snapshot);
    if (cached) return cached;
    const index: ProjectionIndex = new WeakMap();
    if (!("data" in snapshot)) return index;
    function struct(value: unknown, expression: Expression, objectType: string) {
        if (expression.kind !== "struct" || !value || typeof value !== "object") return;
        const members = expression.value.fields;
        index.set(value, {
            objectType,
            fields: members.filter((f) => f.value.kind !== "struct").map((f) => fieldName(f.name, f.value)),
        });
        for (const field of members)
            if (field.value.kind === "struct")
                struct(Reflect.get(value, field.name), field.value, objectType);
    }
    function visit(result: unknown, select: QueryDocument["select"], single: boolean, parent?: string) {
        if (!result || typeof result !== "object") return;
        const fields: string[] = [];
        for (const item of select) {
            if (item.kind === "field" && parent) {
                const { name, expression } = item.value;
                if (expression.kind === "struct") struct(Reflect.get(result, name), expression, parent);
                else fields.push(fieldName(name, expression));
            } else if (item.kind === "sub") {
                const { name, query, cardinality } = item.value;
                const rows = single ? result : Reflect.get(result, name);
                const type = query.from.source.objectType;
                if (cardinality === "one") visit(rows, query.select, false, type);
                else if (Array.isArray(rows)) for (const row of rows) visit(row, query.select, false, type);
            }
        }
        if (parent) index.set(result, { objectType: parent, fields });
    }
    // A stale snapshot can outlive its definition during a schema update.
    let document: QueryDocument;
    try {
        document = resolveQuerySources(ir, plan.document);
    } catch {
        return index;
    }
    visit(snapshot.data, document.select, plan.single);
    indexes.set(snapshot, index);
    return index;
}

export interface AttributedDemand {
    readonly owners: DemandOwner[];
    readonly queries: QueryDocument[];
    readonly fragments: Map<string, { owner: DemandOwner; fields: readonly string[] }>;
}

/** A producer can be shared, and a correlated query can need many physical
 * scans. Only the originating view can recognize a query snapshot. */
export function queryOwners(diagnostics: Pick<OntologyDiagnostics, "queryPlan"> | undefined, ir: OntologyIR) {
    const tracked = new Map<string, AttributedDemand>();
    if (!diagnostics?.queryPlan) return tracked;
    const consumers = queryConsumers();
    const fragments = consumers.filter((c) => c.kind === "fragment");
    const visited = new Set<object>();
    const ownerIds = new Map<string, Set<string>>();
    for (const { owner, kind, value } of consumers) {
        if (kind !== "query") continue;
        const plan = diagnostics.queryPlan(value);
        if (!plan) continue;
        const index = fragments.length && !visited.has(value) ? projections(value, plan, ir) : undefined;
        visited.add(value);
        for (const scan of plan.demands) {
            const key = demandId(scan);
            const entry: AttributedDemand = tracked.get(key) ?? {
                owners: [],
                queries: [],
                fragments: new Map(),
            };
            const ids = ownerIds.get(key) ?? new Set<string>();
            function include(component: DemandOwner) {
                if (!ids.has(component.id)) entry.owners.push(component);
                ids.add(component.id);
            }
            include(owner);
            if (!entry.queries.includes(plan.document)) entry.queries.push(plan.document);
            if (index)
                for (const fragment of fragments) {
                    const projection = index.get(fragment.value);
                    if (projection?.objectType !== scan.objectType) continue;
                    include(fragment.owner);
                    const { fields } = projection;
                    entry.fragments.set(
                        JSON.stringify([fragment.owner.name, fragment.owner.source, fields]),
                        { owner: fragment.owner, fields }
                    );
                }
            ownerIds.set(key, ids);
            tracked.set(key, entry);
        }
    }
    return tracked;
}
