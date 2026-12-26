import { field } from "../model.js";
import { validateField } from "../ontology/fields.js";
import { candidateKeys, filterOperand } from "./filter.js";
import { primaryKeyOrder } from "./primaryKeyOrder.js";
import type { Field, Index, Query, Filter } from "../model.js";
import type { Expression, ModuleIndex, ObjectTypeDef, OntologyIR } from "@party-stack/ontology-spec";

const indexModes = { scalar: false, elements: true, size: "list", presence: "size" } as const;

/** Lazy query indexes are bounded by declared top-level properties, not query literals or
 * dynamic paths, and fit each property's type: a scalar property gets a scalar index, a
 * scalar list an element index for `contains`, and any list a size index for its
 * missing-value and `length` checks. Geopoint presence also uses the size projection:
 * it preserves undefined and null and maps every present point to zero. */
export function indexesForQuery(query: Query, ir: OntologyIR, object: ObjectTypeDef): readonly Index[] {
    const indexes = new Map<string, Index>();
    // A small eq/IN probe uses the row key directly. The final ascending
    // key is already the storage tie-breaker. Only other shapes (e.g.
    // descending order or a range) benefit from a secondary key index.
    const points = candidateKeys(query.where, object.primaryKey);
    const store = { name: object.name, definition: object };
    const add = (field: Field, kind: keyof typeof indexModes) => {
        if (field.path.length !== 1 || !object.properties.some((property) => property.name === field.path[0]))
            return false;
        try {
            validateField(ir, store, field, indexModes[kind]);
        } catch {
            return false;
        }
        if (kind === "scalar" && field.path[0] === object.primaryKey) {
            if (!points) indexes.set("primaryKey", { name: "primaryKey", field, unique: true });
            return true;
        }
        const index = queryIndex(field, kind);
        indexes.set(index.name, index);
        return true;
    };
    const visit = (p: Filter): void => {
        if (p.kind === "and" || p.kind === "or") return p.value.expressions.forEach(visit);
        if (p.kind === "not") return visit(p.value.expression);
        if (!("left" in p.value)) return;
        const left = filterOperand(p.value.left);
        const right = filterOperand(p.value.right);
        const missing = (operand: typeof left) => operand?.kind === "literal" && operand.value == null;
        const presence = (p.kind === "eq" || p.kind === "ne") && (missing(left) || missing(right));
        for (const [operand, index] of [
            [left, 0],
            [right, 1],
        ] as const) {
            if (operand?.kind === "length") add(operand.field, "size");
            else if (operand?.kind === "field") {
                if (index === 0 && p.kind === "contains") add(operand.field, "elements");
                else if (!add(operand.field, "scalar") && presence) {
                    // Reuse a list's size index before requesting a presence-only projection.
                    if (!add(operand.field, "size")) add(operand.field, "presence");
                }
            }
        }
    };
    if (query.where) visit(query.where);
    primaryKeyOrder(query, object.primaryKey).orderBy?.forEach((order) => add(order.field, "scalar"));
    return [...indexes.values()];
}

function queryIndex(field: Field, kind: keyof typeof indexModes): Index {
    const name = `query:${kind}:${JSON.stringify(field.path)}`;
    return {
        name,
        field,
        ...(kind === "elements" ? { multiEntry: true } : kind === "scalar" ? {} : { size: true }),
    };
}

/** Lower only expressions whose semantics the physical indexes implement. A
 * membership key emits an entry per distinct element, including none for []. */
export function indexKeys(index: ModuleIndex) {
    const key = (e: Expression) => {
        const size = e.kind === "length";
        const source = size ? e.value.expression : e;
        if (source.kind !== "inputReference" || (size && index.kind === "membership"))
            throw new Error("Unsupported index expression for " + index.name);
        return { property: source.value.name, size };
    };
    if (index.kind === "membership") return [key(index.expression)] as const;
    if (index.kind !== "ordered") throw new Error("Unsupported index kind");
    const keys = index.expressions.map(key);
    if (!keys.length || new Set(keys.map((k) => k.property)).size !== keys.length)
        throw new Error("An index requires distinct fields.");
    return keys;
}

/** The same validation for server and replica access paths. A replica can
 * service a compound order from its leading key plus a residual sort. */
export function indexesForModule(ir: OntologyIR, indexes: readonly ModuleIndex[]) {
    const projections = new Map<string, { objectType: string; index: Index }>();
    const objects = new Map(ir.objectTypes.map((o) => [o.name, o]));
    const names = new Set<string>();
    for (const index of indexes) {
        const object = objects.get(index.objectType);
        if (!object || !index.name || names.has(index.name))
            throw new Error(`Unknown object or duplicate index "${index.name}".`);
        names.add(index.name);
        const keys = indexKeys(index);
        for (const { property, size } of keys)
            validateField(
                ir,
                { definition: object, name: object.name },
                field(property),
                index.kind === "membership" ? true : size ? "list" : false
            );
        const head = keys[0]!;
        if (index.kind === "ordered" && head.property === object.primaryKey) continue;
        const projection = queryIndex(
            field(head.property),
            index.kind === "membership" ? "elements" : head.size ? "size" : "scalar"
        );
        projections.set(JSON.stringify([object.name, projection.name]), {
            objectType: object.name,
            index: projection,
        });
    }
    return [...projections.values()];
}
