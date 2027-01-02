import { handleTypes } from "./handleTypes.js";
import type { ActionTypeDef, OntologyIR, TypeDef } from "../ir/generated/types.js";
import type { OntologyAttachmentCreateTarget } from "./targets.js";

export { handleTypes };
export { referenceTargets, hasDynamicReferences, egressTargets, derivedEgress } from "./handleTypes.js";

/** Whether a value can contain an attachment, following named types but leaving encrypted data opaque. */
export function hasAttachments(type: TypeDef, types: ReadonlyMap<string, TypeDef>): boolean {
    for (const handle of handleTypes(type, types)) if (handle.kind === "attachment") return true;
    return false;
}

export function hasOntologyReferences(type: TypeDef, types: ReadonlyMap<string, TypeDef>): boolean {
    for (const handle of handleTypes(type, types)) if (handle.kind === "ontologyReference") return true;
    return false;
}

/** Only executable action expressions can request issuance. Predictions
 * and user data embedded in literals do not grant that capability. */
export function usesSubscriptions(action: ActionTypeDef): boolean {
    function subscribes(node: unknown): boolean {
        if (node === null || typeof node !== "object") return false;
        if ("kind" in node && node.kind === "literal") return false;
        if ("kind" in node && node.kind === "subscribe") return true;
        return Object.values(node).some(subscribes);
    }
    return subscribes(action.program) || action.parameters.some((p) => subscribes(p.defaultValue));
}

export function unwrapType(type: TypeDef): { type: TypeDef; isOptional: boolean } {
    if (type.kind === "optional") {
        return { type: type.value.type, isOptional: true };
    }
    return { type, isOptional: false };
}

export function resolveType(ir: Pick<OntologyIR, "types">, type: TypeDef): TypeDef {
    if (type.kind !== "reference") {
        return type;
    }
    const resolvedType = ir.types.find((candidate) => candidate.name === type.value.name)?.type;
    if (resolvedType === undefined) throw new Error(`Unknown type reference "${type.value.name}".`);
    return resolveType(ir, resolvedType);
}

/**
 * The object type an `updateObject`/`deleteObject` step changes through a parameter of this type.
 * A target is one object reference, or a list of them that the step applies to one by one.
 */
export function getActionTargetType(
    ir: OntologyIR,
    type: TypeDef
): { objectType: string; many: boolean } | undefined {
    const resolved = resolveType(ir, type);
    if (resolved.kind === "objectReference") return { objectType: resolved.value.objectType, many: false };
    if (resolved.kind !== "list") return undefined;
    const element = resolveType(ir, resolved.value.elementType);
    return element.kind === "objectReference"
        ? { objectType: element.value.objectType, many: true }
        : undefined;
}

export function unwrapValueType(ir: OntologyIR, type: TypeDef): TypeDef {
    if (type.kind === "optional") {
        return unwrapValueType(ir, type.value.type);
    }
    if (type.kind === "list") {
        return unwrapValueType(ir, type.value.elementType);
    }
    const resolvedType = resolveType(ir, type);
    return resolvedType === type ? type : unwrapValueType(ir, resolvedType);
}

function getObjectPropertyValueType(
    ir: OntologyIR,
    target: { objectType: string; property: string }
): TypeDef {
    const objectType = ir.objectTypes.find((candidate) => candidate.name === target.objectType);
    if (objectType === undefined) throw new Error(`Unknown object type "${target.objectType}".`);
    const property = objectType.properties.find((candidate) => candidate.name === target.property);
    if (property === undefined)
        throw new Error(`Unknown property "${target.property}" on "${target.objectType}".`);
    return unwrapValueType(ir, property.type);
}

function getActionParameterValueType(
    ir: OntologyIR,
    target: { actionType: string; parameter: string }
): TypeDef {
    const actionType = ir.actionTypes.find((candidate) => candidate.name === target.actionType);
    if (actionType === undefined) throw new Error(`Unknown action type "${target.actionType}".`);
    const parameter = actionType.parameters.find((candidate) => candidate.name === target.parameter);
    if (parameter === undefined)
        throw new Error(`Unknown parameter "${target.parameter}" on "${target.actionType}".`);
    return unwrapValueType(ir, parameter.type);
}

/** Compare the portable definition, including provider metadata, independently of object key order. */
const attachmentKey = (type: Extract<TypeDef, { kind: "attachment" }>) =>
    JSON.stringify(type.value, (_, value: unknown) =>
        value && typeof value === "object" && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
            : value
    );

function getFunctionParameterValueType(
    ir: OntologyIR,
    target: { function: string; parameter: string }
): TypeDef {
    const fn = ir.functions.find((candidate) => candidate.name === target.function);
    if (fn === undefined) throw new Error(`Unknown function "${target.function}".`);
    const parameter = fn.parameters.find((candidate) => candidate.name === target.parameter);
    if (parameter === undefined)
        throw new Error(`Unknown parameter "${target.parameter}" on "${target.function}".`);
    const types = new Map(ir.types.map((entry) => [entry.name, entry.type]));
    let found: Extract<TypeDef, { kind: "attachment" }> | undefined;
    for (const candidate of handleTypes(parameter.type, types)) {
        if (candidate.kind !== "attachment") continue;
        if (found && attachmentKey(found) !== attachmentKey(candidate))
            throw new Error(
                `Ambiguous attachment target for parameter "${target.parameter}" on "${target.function}". Pass the file directly at its position instead.`
            );
        found = candidate;
    }
    if (found === undefined)
        throw new Error(`Parameter "${target.parameter}" on "${target.function}" takes no attachments.`);
    return found;
}

export function getTargetValueType(ir: OntologyIR, target: OntologyAttachmentCreateTarget): TypeDef {
    switch (target.kind) {
        case "objectProperty":
            return getObjectPropertyValueType(ir, target);
        case "actionParameter":
            return getActionParameterValueType(ir, target);
        case "functionParameter":
            return getFunctionParameterValueType(ir, target);
    }
}
