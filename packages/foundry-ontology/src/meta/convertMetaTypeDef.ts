import { compileCheck, membershipCheck, patternCheck, stringChoices } from "@party-stack/ontology-spec";
import { gte, input, length, literal, lte } from "@party-stack/ontology-spec/query/ir";
import { foundryAttachmentMeta } from "./foundryAttachmentMetadata.js";
import type {
    ObjectPropertyType,
    StructFieldType,
    ValueTypeConstraint,
    ValueTypeFieldType,
} from "@osdk/foundry.ontologies";
import type { Check, Expression, PropertyDef, StringTypeDef, TypeDef } from "@party-stack/ontology-spec";

export function convertFoundryValueTypeFieldType(
    type: ValueTypeFieldType,
    constraints: ValueTypeConstraint[] = []
): TypeDef {
    switch (type.type) {
        case "string":
            return { kind: "string", value: stringConstraints(constraints) };
        case "boolean":
            return { kind: "boolean", value: {} };
        case "byte":
        case "short":
        case "integer":
        case "long":
            return { kind: "integer", value: numericConstraints("integer", constraints) };
        case "float":
            return { kind: "float", value: numericConstraints("float", constraints) };
        case "double":
        case "decimal":
            return { kind: "double", value: numericConstraints("double", constraints) };
        case "date":
            return { kind: "date", value: {} };
        case "timestamp":
            return { kind: "timestamp", value: {} };
        case "array": {
            if (!type.subType) throw new Error("Expected Foundry array subtype.");
            const checks: Check[] = [];
            const elements: ValueTypeConstraint[] = [];
            for (const constraint of constraints) {
                if (constraint.type !== "array") continue;
                checks.push(
                    ...bounds(length(input("value")), constraint.minimumSize, constraint.maximumSize)
                );
                if (constraint.valueConstraint) elements.push(constraint.valueConstraint);
            }
            return {
                kind: "list",
                value: {
                    elementType: convertFoundryValueTypeFieldType(type.subType, elements),
                    ...(checks.length && { checks }),
                },
            };
        }
        case "optional":
            if (!type.wrappedType) throw new Error("Expected Foundry optional type.");
            return {
                kind: "optional",
                value: { type: convertFoundryValueTypeFieldType(type.wrappedType, constraints) },
            };
        case "map":
            return {
                kind: "map",
                value: {
                    keyType: (() => {
                        if (!type.keyType) throw new Error("Expected Foundry map key type.");
                        return convertFoundryValueTypeFieldType(type.keyType);
                    })(),
                    valueType: (() => {
                        if (!type.valueType) throw new Error("Expected Foundry map value type.");
                        return convertFoundryValueTypeFieldType(type.valueType);
                    })(),
                },
            };
        case "struct":
            return {
                kind: "struct",
                value: {
                    fields: type.fields.map((field, index) => ({
                        name: field.name ?? `field${index + 1}`,
                        displayName: field.name ?? `Field ${index + 1}`,
                        type: (() => {
                            if (!field.fieldType)
                                throw new Error(
                                    `Expected Foundry struct field "${field.name ?? index}" type.`
                                );
                            return convertFoundryValueTypeFieldType(field.fieldType);
                        })(),
                    })),
                },
            };
        case "union":
            return {
                kind: "union",
                value: {
                    variants: type.memberTypes.map((memberType, index) => ({
                        name: `variant${index + 1}`,
                        type: convertFoundryValueTypeFieldType(memberType),
                    })),
                },
            };
        default:
            throw new Error(`Unsupported Foundry value type "${type.type}".`);
    }
}

export function convertFoundryObjectPropertyType(type: ObjectPropertyType): TypeDef {
    switch (type.type) {
        case "string":
            return { kind: "string", value: {} };
        case "boolean":
            return { kind: "boolean", value: {} };
        case "byte":
        case "short":
        case "integer":
        case "long":
            return { kind: "integer", value: {} };
        case "float":
            return { kind: "float", value: {} };
        case "double":
        case "decimal":
            return { kind: "double", value: {} };
        case "date":
            return { kind: "date", value: {} };
        case "timestamp":
            return { kind: "timestamp", value: {} };
        case "geopoint":
            return { kind: "geopoint", value: {} };
        case "cipherText":
            return { kind: "encrypted", value: { type: { kind: "string", value: {} } } };
        case "geoshape":
        case "geotimeSeriesReference":
        case "marking":
        case "timeseries":
            return { kind: "string", value: {} };
        case "attachment":
        case "mediaReference":
            return {
                kind: "attachment",
                value: {
                    meta: foundryAttachmentMeta(type.type === "attachment" ? "attachment" : "media"),
                },
            };
        case "vector":
            return {
                kind: "list",
                value: {
                    elementType: { kind: "double", value: {} },
                },
            };
        case "array":
            return {
                kind: "list",
                value: {
                    elementType: (() => {
                        if (!type.subType) throw new Error("Expected Foundry array subtype.");
                        return convertFoundryObjectPropertyType(type.subType);
                    })(),
                },
            };
        case "struct":
            return {
                kind: "struct",
                value: {
                    fields: type.structFieldTypes.map(convertFoundryStructField),
                },
            };
    }
}

export function convertFoundryStructField(field: StructFieldType): PropertyDef {
    return {
        name: field.apiName,
        displayName: field.apiName,
        type: {
            kind: "optional",
            value: {
                type: convertFoundryObjectPropertyType(field.dataType),
            },
        },
    };
}

function bounds(value: Expression, minimum: unknown, maximum: unknown): Check[] {
    const checks: Check[] = [];
    if (Number.isFinite(minimum)) checks.push({ test: gte(value, literal(minimum)) });
    if (Number.isFinite(maximum)) checks.push({ test: lte(value, literal(maximum)) });
    return checks;
}

function numericConstraints(kind: "integer" | "float" | "double", constraints: ValueTypeConstraint[]) {
    const checks: Check[] = [];
    for (const constraint of constraints) {
        if (constraint.type === "range") {
            checks.push(...bounds(input("value"), constraint.minimumValue, constraint.maximumValue));
        } else if (constraint.type === "enum" && kind === "integer") {
            const options = constraint.options.filter((option): option is number =>
                Number.isSafeInteger(option)
            );
            if (options.length) checks.push(membershipCheck(options));
        }
    }
    return checks.length ? { checks } : {};
}

function stringConstraints(constraints: ValueTypeConstraint[]): StringTypeDef {
    const checks: Check[] = [];
    let suggestions: StringTypeDef["suggestions"];
    for (const constraint of constraints) {
        switch (constraint.type) {
            case "enum": {
                const options = constraint.options
                    .filter((option): option is string => typeof option === "string")
                    .map((value) => ({ value }));
                if (!options.length) break;
                const choices = stringChoices(options);
                checks.push(...(choices.checks ?? []));
                suggestions ??= choices.suggestions;
                break;
            }
            case "length":
                checks.push(
                    ...bounds(length(input("value")), constraint.minimumLength, constraint.maximumLength)
                );
                break;
            case "regex": {
                const { pattern, partialMatch } = constraint;
                const check = foundryPatternCheck(partialMatch ? pattern : "^(?:" + pattern + ")$");
                if (check) checks.push(check);
                break;
            }
        }
    }
    return { ...(checks.length && { checks }), ...(suggestions && { suggestions }) };
}

// A provider can enforce a wider regex dialect. Keep unsupported syntax
// remote so it cannot invalidate unrelated fields in an imported ontology.
export function foundryPatternCheck(pattern: string) {
    try {
        const check = patternCheck(pattern);
        compileCheck(check);
        return check;
    } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        return undefined;
    }
}
