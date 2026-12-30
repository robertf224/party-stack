import { inputPath, compileRecord, recordExpression } from "@party-stack/ontology-spec";
import { getActionTargetType, unwrapType } from "@party-stack/ontology-spec/utils";
import type { ActionAccess, ObjectAccess } from "./index.js";
import type { Expression, ObjectEdit, OntologyIR } from "@party-stack/ontology-spec";

/** Only the authoritative interpreter can make this inference. In particular
 * an adapter's optimistic program is not evidence about the remote writes.
 * All direct object inputs count, even those only read by a lookup. */
export function analyzeActionAccess(
    ir: OntologyIR,
    action: OntologyIR["actionTypes"][number]
): ActionAccess | undefined {
    if (!action.program?.edits.length || ir.policy) return;
    const keys = new Map<string, string>();
    const reads = new Map<string, ObjectAccess>();
    const writes: ObjectAccess[] = [];
    const written = new Set<string>();
    for (const param of action.parameters) {
        const ref = getActionTargetType(ir, unwrapType(param.type).type);
        if (ref) {
            keys.set(param.name, ref.objectType);
            reads.set(param.name, { objectType: ref.objectType, key: inputPath(param.name) });
        }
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
            case "elementAt":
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
    // Reserve the union of possible writes. Evaluating the guard here
    // would require a snapshot as well as the serialized action inputs.
    function collect(edits: readonly ObjectEdit[]): boolean {
        for (const step of edits) {
            if (step.kind === "if") {
                if (!local(step.value.condition) || !collect(step.value.then) || !collect(step.value.else))
                    return false;
                continue;
            }
            if (step.kind !== "deleteObject" && !step.value.values.every((v) => local(v.value))) return false;
            if (step.kind === "createObject") {
                const type = ir.objectTypes.find((t) => t.name === step.value.objectType);
                if (!type) return false;
                const ids = step.value.values.filter((v) => v.property[0] === type.primaryKey);
                const id = ids[0];
                // Unknown or generated keys reserve this type. Expressions
                // evaluated from input alone can retain a precise identity.
                if (ids.length !== 1 || id?.property.length !== 1) {
                    writes.push({ objectType: type.name });
                    continue;
                }
                const key = id.value;
                try {
                    compileRecord(recordExpression({ key }));
                    writes.push({ objectType: type.name, key });
                    if (key.kind === "inputReference" && keys.get(key.value.name) === type.name)
                        written.add(key.value.name);
                } catch {
                    writes.push({ objectType: type.name });
                }
            } else {
                const name = step.value.object.name;
                const target = keys.get(name);
                if (!target) return false;
                if (!written.has(name)) writes.push({ objectType: target, key: inputPath(name) });
                written.add(name);
            }
        }
        return true;
    }
    if (!collect(action.program.edits)) return;
    for (const name of written) reads.delete(name);
    return { reads: [...reads.values()], writes };
}
