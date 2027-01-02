import { resolveQuerySource, validateQueryDocument } from "@party-stack/ontology-spec/query/ir";
import { indexesForQuery, field, contains, eq } from "@party-stack/ontology-storage";
import type {
    Expression,
    OntologyIR,
    Query,
    QueryDocument,
    QuerySelection,
    TypeDef,
} from "@party-stack/ontology-spec";
import type { ObjectQuerySource } from "@party-stack/ontology-spec/query/ir";
import type { Index } from "@party-stack/ontology-storage";

/** A document may contain multiple sources, subqueries and correlations.
 * Only validated fields in predicates and orderings are index candidates.
 * Leave invalid documents to the executor for its normal typed diagnostics. */
export function documentIndexes(ir: OntologyIR, document: QueryDocument) {
    try {
        if (validateQueryDocument(ir, document).length) return [];
        return collectIndexes(ir, document);
    } catch {
        return [];
    }
}

/** Static policy dependencies keep transaction-local reads indexed without
 * creating indexes from request literals or from arbitrary dynamic paths.
 */
export function policyIndexes(ir: OntologyIR): { objectType: string; index: Index }[] {
    return collectIndexes(ir);
}

function collectIndexes(ir: OntologyIR, document?: QueryDocument) {
    const indexes = new Map<string, { objectType: string; index: Index }>();
    const unwrap = (type: TypeDef, seen = new Set<string>()): TypeDef => {
        if (type.kind === "optional") return unwrap(type.value.type, seen);
        if (type.kind !== "reference") return type;
        if (seen.has(type.value.name)) return { kind: "unknown", value: {} };
        const name = type.value.name;
        const definition = ir.types.find((t) => t.name === name)?.type;
        return definition ? unwrap(definition, new Set([...seen, name])) : { kind: "unknown", value: {} };
    };
    const scalar = (type: TypeDef) =>
        ["string", "integer", "double", "float", "boolean", "date", "timestamp", "objectReference"].includes(
            unwrap(type).kind
        );
    const add = (expression: Expression, scope: Map<string, string>, elements = false) => {
        if (
            expression.kind !== "getAt" ||
            expression.value.source.kind !== "localReference" ||
            expression.value.path.length !== 1
        )
            return;
        const name = scope.get(expression.value.source.value.name);
        const object = ir.objectTypes.find((t) => t.name === name);
        const property = object?.properties.find((p) => p.name === expression.value.path[0]);
        if (!object || !property) return;
        const type = unwrap(property.type);
        if (elements ? type.kind !== "list" || !scalar(type.value.elementType) : !scalar(type)) return;
        // Only the field matters: a scalar property's missing-value check still names its
        // scalar index, and a scalar list's membership its element index.
        const query = { where: (elements ? contains : eq)(field(property.name), undefined) };
        for (const index of indexesForQuery(query, ir, object))
            indexes.set(JSON.stringify([object.name, index.name]), { objectType: object.name, index });
    };
    function expression(e: Expression, scope: Map<string, string>) {
        if (e.kind === "literal") return;
        if (e.kind === "exists") {
            query(e.value.query, scope);
            return;
        }
        if (e.kind === "getAt") {
            add(e, scope);
            expression(e.value.source, scope);
            return;
        }
        if (e.kind === "contains") add(e.value.left, scope, true);
        const visit = (value: unknown): void => {
            if (!value || typeof value !== "object") return;
            if ("kind" in value) {
                expression(value as Expression, scope);
                return;
            }
            Object.values(value).forEach((v) => (Array.isArray(v) ? v.forEach(visit) : visit(v)));
        };
        visit(e.value);
    }
    function selection(items: readonly QuerySelection[], scope: Map<string, string>) {
        for (const item of items) {
            if (item.kind === "sub") query(item.value.query, scope);
            else if (item.kind === "selectCase") {
                for (const branch of item.value.branches) {
                    expression(branch.condition, scope);
                    selection(branch.select, scope);
                }
                selection(item.value.else ?? [], scope);
            }
        }
    }
    function query(q: Query, parent: Map<string, string>) {
        const resolved = resolveQuerySource(
            ir,
            q.from,
            new Map(
                [...parent].map(([binding, objectType]) => [
                    binding,
                    { objectType } satisfies ObjectQuerySource,
                ])
            )
        );
        if (resolved.source.ontology) return;
        const scope = new Map([...parent, [q.from.binding, resolved.source.objectType]]);
        if (resolved.correlation) expression(resolved.correlation, scope);
        if (q.where) expression(q.where, scope);
        q.orderBy?.forEach((order) => expression(order.expression, scope));
        selection(q.select, scope);
    }
    if (document) selection(document.select, new Map());
    else if (ir.policy) {
        selection(ir.policy.objects.select, new Map());
        for (const action of ir.policy.actions ?? []) {
            expression(action.check, new Map());
            action.bind?.forEach((binding) => expression(binding.expression, new Map()));
            if (action.additionalObjects) selection(action.additionalObjects.select, new Map());
        }
        for (const fn of ir.policy.functions ?? []) {
            expression(fn.check, new Map());
            if (fn.additionalObjects) selection(fn.additionalObjects.select, new Map());
        }
    }
    return [...indexes.values()];
}
