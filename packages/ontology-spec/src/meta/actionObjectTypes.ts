import type { ActionTypeDef, TypeDef } from "../ir/generated/types.js";

function references(
    type: TypeDef,
    valueTypes?: ReadonlyMap<string, TypeDef>,
    seen: readonly string[] = []
): string[] {
    const nested = (child: TypeDef) => references(child, valueTypes, seen);
    switch (type.kind) {
        case "objectReference":
            return [type.value.objectType];
        case "optional":
        case "encrypted":
            return nested(type.value.type);
        case "list":
            return nested(type.value.elementType);
        case "struct":
            return type.value.fields.flatMap((field) => nested(field.type));
        case "union":
            return type.value.variants.flatMap((variant) => nested(variant.type));
        case "map":
            return [...nested(type.value.keyType), ...nested(type.value.valueType)];
        case "result":
            return [...nested(type.value.okType), ...nested(type.value.errType)];
        case "ref": {
            const { name } = type.value;
            const named = valueTypes?.get(name);
            return named && !seen.includes(name) ? references(named, valueTypes, [...seen, name]) : [];
        }
        default:
            return [];
    }
}

/**
 * Object types referenced by an action's inputs and targeted by its declared logic.
 * Pass the definition's value types to follow named references. Each create step is
 * preserved, including repeated types, so callers can recognize a single create.
 */
export function actionObjectTypes(
    action: Pick<ActionTypeDef, "parameters" | "logic">,
    valueTypes?: ReadonlyMap<string, TypeDef>
) {
    const inputs = new Map(action.parameters.map(({ name, type }) => [name, references(type, valueTypes)]));
    const createdObjectTypes: string[] = [];
    const updatedObjectTypes = new Set<string>();
    const deletedObjectTypes = new Set<string>();
    for (const step of action.logic) {
        if (step.kind === "createObject") {
            createdObjectTypes.push(step.value.objectType);
            continue;
        }
        const targets = step.kind === "updateObject" ? updatedObjectTypes : deletedObjectTypes;
        for (const name of inputs.get(step.value.object.name) ?? []) targets.add(name);
    }
    return {
        inputObjectTypes: [...new Set([...inputs.values()].flat())],
        createdObjectTypes,
        updatedObjectTypes: [...updatedObjectTypes],
        deletedObjectTypes: [...deletedObjectTypes],
    };
}
