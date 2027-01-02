import { resolveQuerySources } from "./sources.js";
import { selectedProperty } from "./validate.js";
import type { OntologyIR, Query, QuerySelection } from "../ir/generated/types.js";

/** Visibility of a row across all paths that can grant it. Shared by the
 * policy planner, generated transaction models and the action boundary. */
function analyze(ir: OntologyIR, mode: "policy" | "actions") {
    const allowed = new Map<string, Set<string>>();
    const guaranteed = new Map<string, Set<string>>();
    const universal = new Map<string, Set<string>>();
    type Scope = ReadonlyMap<string, Set<string>>;
    function query(q: Query, parent: Scope, root = false) {
        if (q.from.source.ontology) return;
        const object = ir.objectTypes.find((t) => t.name === q.from.source.objectType);
        if (!object) return;
        const upper = allowed.get(object.name) ?? new Set<string>();
        // Publish before descending: another binding of this type must extend
        // the same set, rather than have its grants overwritten on return.
        allowed.set(object.name, upper);
        const scope = new Map([...parent, [q.from.binding, upper]]);
        const always = new Set([object.primaryKey]);
        upper.add(object.primaryKey);
        function selections(items: readonly QuerySelection[]): Set<string> {
            const selected = new Set<string>();
            for (const item of items) {
                if (item.kind === "sub") query(item.value.query, scope);
                else if (item.kind === "selectCase") {
                    // Missing else is an empty grant. Traverse every arm even
                    // after the intersection is empty to collect allowed fields.
                    const common = selections(item.value.else ?? []);
                    for (const branch of item.value.branches) {
                        const fields = selections(branch.select);
                        for (const field of common) if (!fields.has(field)) common.delete(field);
                    }
                    for (const field of common) selected.add(field);
                } else {
                    const p = selectedProperty(item.value.expression);
                    if (p) {
                        scope.get(p.binding)?.add(p.property);
                        // An ancestor field selected inside a child query is
                        // conditional on that child having a matching row.
                        if (p.binding === q.from.binding) selected.add(p.property);
                    }
                }
            }
            return selected;
        }
        for (const field of selections(q.select)) always.add(field);
        // A field selected for every row survives the union with any other
        // grant. Conditional roots, child queries and bounded windows cannot
        // provide this proof, even when the projection itself is static.
        if (
            root &&
            !q.from.source.related &&
            !q.where &&
            !q.page &&
            !q.groupBy &&
            q.accuracy !== "approximate"
        )
            universal.set(object.name, new Set([...(universal.get(object.name) ?? []), ...always]));
        const existing = guaranteed.get(object.name);
        guaranteed.set(object.name, existing ? new Set([...existing].filter((p) => always.has(p))) : always);
    }
    function roots(items: readonly QuerySelection[], unconditional = false) {
        for (const item of items) {
            if (item.kind === "sub")
                query(item.value.query, new Map(), unconditional && item.value.cardinality === "many");
            else if (item.kind === "selectCase") {
                item.value.branches.forEach((b) => roots(b.select));
                roots(item.value.else ?? []);
            }
        }
    }
    if (ir.policy) roots(resolveQuerySources(ir, ir.policy.objects).select, true);
    if (mode === "actions") {
        // Each action may independently introduce rows through a narrower
        // grant. A full projection available to one action cannot lift the
        // guarantee for every other action.
        for (const rule of ir.policy?.actions ?? []) {
            if (rule.additionalObjects) roots(resolveQuerySources(ir, rule.additionalObjects).select);
        }
    } else {
        for (const [type, fields] of universal) for (const field of fields) guaranteed.get(type)!.add(field);
    }
    const unrestricted = (objectType: string) => {
        const all = universal.get(objectType);
        return all && all.size === allowed.get(objectType)?.size ? all : undefined;
    };
    return { allowed, guaranteed, universal, unrestricted };
}

export function policyProperties(ir: OntologyIR) {
    return analyze(ir, "policy");
}

/** The minimum projection an action implementation can rely on. */
export function actionReadProperties(ir: OntologyIR) {
    if (!ir.policy)
        return new Map(
            ir.objectTypes.map((type) => [type.name, new Set(type.properties.map((p) => p.name))])
        );
    const { guaranteed } = analyze(ir, "actions");
    for (const type of ir.objectTypes)
        if (!guaranteed.has(type.name)) guaranteed.set(type.name, new Set([type.primaryKey]));
    return guaranteed;
}
