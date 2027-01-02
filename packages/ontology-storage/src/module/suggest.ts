import { inputPath, recordExpression } from "@party-stack/ontology-spec";
import { cast, supportsCast, type CastTarget } from "@party-stack/ontology-spec/query/ir";
import { sameResult } from "./actions.js";
import { compileFields, named, sameType } from "./fields.js";
import { revisionOf } from "./migration.js";
import { compileUpgradePlan } from "./plan.js";
import type {
    ActionParameterDef,
    Expression,
    OntologyRevision,
    OntologyIR,
    PropertyDef,
    RecordExpression,
    TypeDef,
} from "@party-stack/ontology-spec";

const targets: readonly CastTarget[] = [
    "string",
    "boolean",
    "integer",
    "float",
    "double",
    "date",
    "timestamp",
];
const inner = (type: TypeDef) => (type.kind === "optional" ? type.value.type : type);
type Field = PropertyDef | ActionParameterDef;
type Suggestions = Record<string, RecordExpression | false>;
/** Draft expressions for review. Never install a suggestion directly. Missing
 * values and destructive operations must be settled by the author. */
export function suggestMigration(from: OntologyRevision, target: OntologyIR) {
    const before = from.ontology;
    const review: string[] = [];
    const missing: string[] = [];
    const propose = (scope: string, source: Field[], next: Field[]) => {
        const previous = named(source, scope).ids;
        const values = new Map<string, Expression>();
        for (const dest of next) {
            const key = dest.id ?? dest.name;
            const prior = previous.get(key);
            if (prior) {
                previous.delete(key);
                const value = inputPath(prior.name);
                if (
                    sameType(before, target, prior.type, dest.type) ||
                    (dest.type.kind === "optional" && sameType(before, target, prior.type, inner(dest.type)))
                ) {
                    values.set(dest.name, value);
                    continue;
                }
                const type = targets.find((t) => t === inner(dest.type).kind);
                if (
                    type &&
                    inner(prior.type).kind !== type &&
                    supportsCast(inner(prior.type).kind, type) &&
                    (prior.type.kind !== "optional" || dest.type.kind === "optional")
                ) {
                    values.set(dest.name, cast(value, type));
                    continue;
                }
            } else if (dest.type.kind === "optional" || ("defaultValue" in dest && dest.defaultValue))
                continue;
            // The editor replaces this sentinel with a typed expression.
            missing.push(scope + "." + dest.name);
            values.set(dest.name, { kind: "literal", value: { value: undefined } });
        }
        for (const unused of previous.values())
            review.push("Confirm removal or map " + scope + "." + unused.name);
        return recordExpression(Object.fromEntries(values));
    };
    const objects: Suggestions = Object.create(null);
    const next = named(target.objectTypes, "objects").ids;
    for (const object of before.objectTypes) {
        const dest = next.get(object.id ?? object.name);
        if (!dest) {
            review.push("Confirm removal of object type " + object.name);
            objects[object.name] = false;
            continue;
        }
        try {
            compileFields({
                before,
                after: target,
                scope: object.name,
                source: object.properties,
                target: dest.properties,
            });
        } catch (cause) {
            if (!(cause instanceof TypeError)) throw cause;
            objects[object.name] = propose(object.name, object.properties, dest.properties);
        }
    }
    const actions: Suggestions = Object.create(null);
    const targetActions = named(target.actionTypes, "actions").ids;
    const to = revisionOf(target);
    // Reuse the actual replay proof. A change in logic can invalidate an
    // action even when its inputs and output have identical spelling.
    let inferred;
    if (!missing.length && from.revision !== to.revision) {
        inferred = compileUpgradePlan({ ...to, migrations: [{ id: "preview", from, objects }] }, from)
            .steps[0]?.actions;
    }
    for (const action of before.actionTypes) {
        const dest = targetActions.get(action.id ?? action.name);
        if (!dest || !sameResult(before, target, action, dest)) {
            actions[action.name] = false;
            review.push("Block incompatible queued invocations of " + action.name);
            continue;
        }
        if (inferred?.get(action.name)?.kind === "inferred") continue;
        // When a required object value is missing there is no complete
        // migration to prove replay against. Treat the action as unproven.
        review.push(
            "Check the effects of " +
                action.name +
                " before allowing old invocations, or set its mapping to false"
        );
        actions[action.name] = propose(action.name, action.parameters, dest.parameters);
    }
    return { objects, actions, review, missing };
}
