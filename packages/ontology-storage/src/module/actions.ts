import { actionTypeId, directInputPath } from "@party-stack/ontology-spec";
import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
import { Schema } from "effect";
import { compileFields, named, requireKeys, same, sameType } from "./fields.js";
import type { FieldPlan, Values } from "./fields.js";
import type { ObjectUpgrade } from "./plan.js";
import type { ObjectEdit, ActionTypeDef, OntologyIR, OntologyMigration } from "@party-stack/ontology-spec";

export type ActionUpgrade =
    | { readonly kind: "blocked"; readonly reason: string }
    | {
          readonly kind: "inferred" | "explicit";
          readonly target: string;
          readonly parameters: FieldPlan;
          readonly translate: (input: Values) => Values;
      };

export function objectFor(action: ActionTypeDef, step: Exclude<ObjectEdit, { kind: "if" | "forEach" }>) {
    if (step.kind === "createObject") return step.value.objectType;
    const ref = action.parameters.find((p) => p.name === step.value.object.name)?.type;
    return ref?.kind === "objectReference" ? ref.value.objectType : undefined;
}

/** Prove a small useful case: direct assignments into the same stable targets.
 * Changed effects, lookups and opaque handlers require an explicit assertion.
 * A default for old rows can also be a new create value, never an extra update. */
function checkWrites(
    previous: ActionTypeDef,
    next: ActionTypeDef,
    params: FieldPlan,
    rows: ReadonlyMap<string, ObjectUpgrade>
) {
    if (
        !previous.program?.edits.length ||
        !next.program ||
        !same(previous.meta, next.meta) ||
        previous.program.edits.length !== next.program.edits.length
    )
        return false;
    for (const [index, old] of previous.program.edits.entries()) {
        const current = next.program.edits[index]!;
        // A change in the predicate can direct the same inputs to
        // different writes. Require explicit compatibility for branches.
        if (
            old.kind === "if" ||
            current.kind === "if" ||
            old.kind === "forEach" ||
            current.kind === "forEach"
        )
            return false;
        const object = objectFor(previous, old);
        const row = object && rows.get(object);
        if (!row || current.kind !== old.kind || objectFor(next, current) !== row.target.name) return false;
        if (
            old.kind !== "createObject" &&
            (current.kind === "createObject" ||
                params.paths.get(old.value.object.name) !== current.value.object.name)
        )
            return false;
        if (old.kind === "deleteObject" || current.kind === "deleteObject") continue;
        const writes = current.value.values;
        if (old.value.values.length > writes.length) return false;
        for (const [i, assignment] of old.value.values.entries()) {
            const write = writes[i]!;
            if (
                assignment.property.length !== 1 ||
                write.property.length !== 1 ||
                row.fields.paths.get(assignment.property[0]!) !== write.property[0]
            )
                return false;
            const before = directInputPath(assignment.value);
            const after = directInputPath(write.value);
            if (
                before &&
                after &&
                before.length === 1 &&
                after.length === 1 &&
                params.paths.get(before[0]!) === after[0]
            )
                continue;
            if (assignment.value.kind !== "literal" || !same(assignment.value, write.value)) return false;
        }
        const added = writes.slice(old.value.values.length);
        if (added.length && current.kind !== "createObject") return false;
        const satisfied = new Set<string>();
        for (const extra of added) {
            const property = extra.property[0]!;
            const expected = row.fields.expressions.get(property);
            if (extra.property.length !== 1 || expected?.kind !== "literal" || satisfied.has(property))
                return false;
            const param = extra.value.kind === "inputReference" ? extra.value.value.name : undefined;
            if (param && params.expressions.has(param)) return false;
            const value = param ? next.parameters.find((p) => p.name === param)?.defaultValue : extra.value;
            if (!same(expected, value)) return false;
            satisfied.add(property);
        }
        if (current.kind === "createObject") {
            const carried = new Set(row.fields.paths.values());
            for (const property of row.fields.expressions.keys())
                if (!carried.has(property) && !satisfied.has(property)) return false;
        }
    }
    for (const parameter of previous.parameters) {
        const dest = params.paths.get(parameter.name);
        const after = next.parameters.find((p) => p.name === dest);
        if (!after || !same(parameter.defaultValue, after.defaultValue)) return false;
        if (parameter.defaultValue && parameter.defaultValue.kind !== "literal") return false;
    }
    return true;
}

export function sameResult(before: OntologyIR, next: OntologyIR, old: ActionTypeDef, target: ActionTypeDef) {
    return old.returnType && target.returnType
        ? sameType(before, next, old.returnType, target.returnType)
        : old.returnType === target.returnType;
}

export function planActions(
    edge: OntologyMigration,
    next: OntologyIR,
    rows: ReadonlyMap<string, ObjectUpgrade>
) {
    const before = edge.from.ontology;
    const from = named(before.actionTypes, "source actions");
    const to = named(next.actionTypes, "target actions");
    const actions = new Map<string, ActionUpgrade>();
    requireKeys(from.names, Object.keys(edge.actions ?? {}), "source action");
    for (const old of before.actionTypes) {
        const target = to.ids.get(actionTypeId(old));
        const mapping =
            edge.actions && Object.hasOwn(edge.actions, old.name) ? edge.actions[old.name] : undefined;
        const block = (reason: string) => actions.set(old.name, { kind: "blocked", reason });
        if (mapping === false) {
            block("Action retired by the module.");
            continue;
        }
        if (!target || !sameResult(before, next, old, target)) {
            if (mapping)
                throw new TypeError(
                    `Cannot translate ${old.name} across a changed action identity or result.`
                );
            block("The action identity or result changed.");
            continue;
        }
        let fields: FieldPlan;
        try {
            fields = compileFields({
                before,
                after: next,
                scope: old.name,
                source: old.parameters,
                target: target.parameters,
                projection: mapping,
            });
        } catch (error) {
            if (mapping || !(error instanceof TypeError)) throw error;
            block(error.message);
            continue;
        }
        if (!mapping && !checkWrites(old, target, fields, rows)) {
            block("The action's effects require an explicit compatibility mapping.");
            continue;
        }
        const validate = (ir: OntologyIR, name: string) =>
            Schema.decodeUnknownSync(
                Schema.toEncoded(compileEffectSchemas(ir).actionParameterSchemas[name]!),
                {
                    onExcessProperty: "error",
                }
            );
        const source = validate(before, old.name),
            destination = validate(next, target.name);
        actions.set(old.name, {
            kind: mapping ? "explicit" : "inferred",
            target: target.name,
            parameters: fields,
            translate: (input) => destination(fields.forward(source(input))),
        });
    }
    return actions;
}
