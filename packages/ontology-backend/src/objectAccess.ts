import { getActionTargetType, unwrapType } from "@party-stack/ontology-spec/utils";
import type { ActionObjectAccess } from "./index.js";
import type { Expression, OntologyIR } from "@party-stack/ontology-spec";

/** Only the authoritative interpreter can make this inference. In particular
 * an adapter's optimistic program is not evidence about the remote writes.
 * All direct object inputs count, even those only read by a lookup. */
export function programObjectAccess(
    ir: OntologyIR,
    action: OntologyIR["actionTypes"][number]
): readonly ActionObjectAccess[] | undefined {
    if (!action.logic.length || ir.policy) return;
    const keys = new Map<string, string>();
    for (const param of action.parameters) {
        const ref = getActionTargetType(ir, unwrapType(param.type).type);
        if (ref) keys.set(param.name, ref.objectType);
    }
    // Prove that every storage read in an expression uses an input already
    // accounted for above. Indirect references and relationship queries need
    // more than a key. Unknown operators remain barriers on upgrade.
    function local(e: Expression): boolean {
        switch (e.kind) {
            case "literal":
            case "inputReference":
            case "localReference":
            case "user":
            case "now":
            case "uuid":
                return true;
            case "lookup":
                return e.value.reference.kind === "inputReference" && keys.has(e.value.reference.value.name);
            case "getAt":
                return local(e.value.source);
            case "map":
                return local(e.value.source) && local(e.value.body);
            case "struct":
                return e.value.fields.every((f) => local(f.value));
            case "case":
                return (
                    e.value.branches.every((b) => local(b.condition) && local(b.result)) &&
                    local(e.value.else)
                );
            case "length":
            case "cast":
            case "not":
                return local(e.value.expression);
            case "and":
            case "or":
            case "concat":
            case "coalesce":
                return e.value.expressions.every(local);
            case "eq":
            case "ne":
            case "lt":
            case "lte":
            case "gt":
            case "gte":
            case "in":
            case "contains":
            case "like":
            case "ilike":
            case "add":
            case "subtract":
            case "multiply":
            case "divide":
                return local(e.value.left) && local(e.value.right);
            default:
                return false;
        }
    }
    if (!action.parameters.every((p) => !p.defaultValue || local(p.defaultValue))) return;
    for (const step of action.logic) {
        if (step.kind !== "deleteObject" && !step.value.values.every((v) => local(v.value))) return;
        if (step.kind === "createObject") {
            const type = ir.objectTypes.find((t) => t.name === step.value.objectType);
            if (!type) return;
            const ids = step.value.values.filter((v) => v.property[0] === type.primaryKey);
            const id = ids[0];
            if (ids.length !== 1 || id?.property.length !== 1 || id.value.kind !== "inputReference") return;
            const name = id.value.value.name;
            if (keys.has(name) && keys.get(name) !== type.name) return;
            keys.set(name, type.name);
        } else if (!keys.has(step.value.object.name)) return;
    }
    if (!keys.size) return;
    return [...keys].map(([parameter, objectType]) => ({ objectType, parameter }));
}
