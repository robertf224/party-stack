import type { OntologyIR, TypeDef } from "../ir/generated/types.js";
import type { OntologyAttachmentCreateTarget } from "./targets.js";

export function unwrapType(type: TypeDef): { type: TypeDef; isOptional: boolean } {
    if (type.kind === "optional") {
        return { type: type.value.type, isOptional: true };
    }
    return { type, isOptional: false };
}

export function resolveType(ir: OntologyIR, type: TypeDef): TypeDef {
    if (type.kind !== "ref") {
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

/** The first attachment type inside a type, through optionals, lists, struct fields, union
 * variants and named types; undefined when it holds none. */
export function findAttachmentType(
    ir: OntologyIR,
    type: TypeDef,
    seen = new Set<string>()
): TypeDef | undefined {
    switch (type.kind) {
        case "attachment":
            return type;
        case "optional":
            return findAttachmentType(ir, type.value.type, seen);
        case "list":
            return findAttachmentType(ir, type.value.elementType, seen);
        case "struct":
            for (const field of type.value.fields) {
                const found = findAttachmentType(ir, field.type, seen);
                if (found) return found;
            }
            return undefined;
        case "union":
            for (const variant of type.value.variants) {
                const found = findAttachmentType(ir, variant.type, seen);
                if (found) return found;
            }
            return undefined;
        case "ref": {
            if (seen.has(type.value.name)) return undefined;
            seen.add(type.value.name);
            return findAttachmentType(ir, resolveType(ir, type), seen);
        }
        default:
            return undefined;
    }
}

function getFunctionParameterValueType(
    ir: OntologyIR,
    target: { function: string; parameter: string }
): TypeDef {
    const fn = ir.functions.find((candidate) => candidate.name === target.function);
    if (fn === undefined) throw new Error(`Unknown function "${target.function}".`);
    const parameter = fn.parameters.find((candidate) => candidate.name === target.parameter);
    if (parameter === undefined)
        throw new Error(`Unknown parameter "${target.parameter}" on "${target.function}".`);
    const found = findAttachmentType(ir, parameter.type);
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
