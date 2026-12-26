import {
    field,
    literal,
    resolveQuerySources,
    selectedProperty,
    selectField,
    sub,
} from "@party-stack/ontology-spec/query/ir";
import type { OntologyIR, PolicyDef, QuerySelection } from "@party-stack/ontology-spec";

/** A host must authorize access to the instance before using this policy. In the
 * absence of a finer policy, grant exactly the published members to that caller. */
function grants(api: OntologyIR): PolicyDef {
    return {
        objects: {
            select: api.objectTypes.map((type, index) => {
                const binding = "row" + index;
                return sub(binding, {
                    from: { source: { objectType: type.name }, binding },
                    select: type.properties.map((p) => selectField(p.name, field(binding, p.name))),
                });
            }),
        },
        actions: api.actionTypes.map((a) => ({ actionType: a.name, check: literal(true) })),
        functions: api.functions.map((f) => ({ function: f.name, check: literal(true) })),
    };
}

/** Restrict the grants themselves. A schema-only projection would still return
 * private columns in identity reads, change pages and live delivery. Preserve
 * predicates, ancestors, and even empty conditional arms: dropping one can
 * accidentally grant its else branch. The caller-visible IR is restricted too. */
export function withExports(source: OntologyIR, api: OntologyIR): OntologyIR {
    if (!source.policy) return { ...source, policy: grants(api) };
    const columns = new Map(api.objectTypes.map((t) => [t.name, new Set(t.properties.map((p) => p.name))]));
    function select(items: readonly QuerySelection[], scope: ReadonlyMap<string, string>): QuerySelection[] {
        const result: QuerySelection[] = [];
        for (const item of items) {
            if (item.kind === "field") {
                const grant = selectedProperty(item.value.expression);
                const type = grant && scope.get(grant.binding);
                if (type && columns.get(type)?.has(grant!.property)) result.push(item);
            } else if (item.kind === "sub") {
                const q = item.value.query;
                const child = new Map(scope);
                if (!q.from.source.objectType) throw new TypeError("Unresolved grant type.");
                child.set(q.from.binding, q.from.source.objectType);
                result.push({
                    ...item,
                    value: { ...item.value, query: { ...q, select: select(q.select, child) } },
                });
            } else {
                result.push({
                    ...item,
                    value: {
                        branches: item.value.branches.map((b) => ({ ...b, select: select(b.select, scope) })),
                        ...(item.value.else && { else: select(item.value.else, scope) }),
                    },
                });
            }
        }
        return result;
    }
    const objects = resolveQuerySources(source, source.policy.objects);
    return {
        ...source,
        policy: {
            objects: { ...objects, select: select(objects.select, new Map()) },
            actions: source.policy.actions?.filter((rule) =>
                api.actionTypes.some((a) => a.name === rule.actionType)
            ),
            functions: source.policy.functions?.filter((rule) =>
                api.functions.some((f) => f.name === rule.function)
            ),
        },
    };
}
