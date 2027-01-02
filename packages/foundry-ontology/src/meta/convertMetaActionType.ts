import { fromBlueprintIconName } from "@party-stack/icons-blueprint";
import { stringChoices } from "@party-stack/ontology-spec";
import { Temporal } from "temporal-polyfill";
import { toOntologyActionTypeName } from "../utils/actionTypeName.js";
import { foundryPatternCheck } from "./convertMetaTypeDef.js";
import {
    convertOmsActionParameterDefaults,
    convertOmsActionParameterStringConstraint,
    convertOmsActionParameterStringSuggestions,
} from "./convertOmsActionParameterMetadata.js";
import { foundryAttachmentMeta } from "./foundryAttachmentMetadata.js";
import { readFoundrySubmissionCriteria } from "./submissionCriteria.js";
import type { ActionTypeOmsMetadata } from "./loadActionTypeOmsMetadata.js";
import type {
    ActionLogicRule,
    ActionParameterValidation,
    ActionParameterType,
    ActionTypeFullMetadata,
    LogicRuleArgument,
    OntologyDataType,
    StructFieldArgument,
} from "@osdk/foundry.ontologies";
import type {
    ActionTypeDef,
    Expression,
    PropertyAssignment,
    StringTypeDef,
    StringSuggestion,
    TypeDef,
} from "@party-stack/ontology-spec";
import type { ActionType as MetaActionType } from "@party-stack/ontology-spec/meta";

const FOUNDRY_UUID_PARAMETER_PREFIX = "__uuid_";
const FOUNDRY_NOW_PARAMETER_NAME = "__now";
const FOUNDRY_LIST_ITEM_BINDING = "item";

function maybeOptional(type: TypeDef, required: boolean): TypeDef {
    return required ? type : { kind: "optional", value: { type } };
}

function stringType(constraint?: StringTypeDef, suggestions?: StringSuggestion[]): TypeDef {
    return {
        kind: "string",
        value: {
            ...constraint,
            ...(suggestions && { suggestions }),
        },
    };
}

function applyStringConstraintFallback(type: TypeDef, constraint: StringTypeDef | undefined): TypeDef {
    if (!constraint) return type;
    switch (type.kind) {
        case "string":
            return type.value.checks?.length
                ? type
                : {
                      ...type,
                      value: {
                          ...type.value,
                          ...constraint,
                      },
                  };
        case "optional":
            return {
                ...type,
                value: {
                    ...type.value,
                    type: applyStringConstraintFallback(type.value.type, constraint),
                },
            };
        case "list":
            return {
                ...type,
                value: {
                    ...type.value,
                    elementType: applyStringConstraintFallback(type.value.elementType, constraint),
                },
            };
        default:
            return type;
    }
}

function applyStringSuggestionsFallback(type: TypeDef, suggestions: StringSuggestion[] | undefined): TypeDef {
    if (!suggestions) return type;
    switch (type.kind) {
        case "string":
            return type.value.suggestions
                ? type
                : {
                      ...type,
                      value: {
                          ...type.value,
                          suggestions,
                      },
                  };
        case "optional":
            return {
                ...type,
                value: {
                    ...type.value,
                    type: applyStringSuggestionsFallback(type.value.type, suggestions),
                },
            };
        case "list":
            return {
                ...type,
                value: {
                    ...type.value,
                    elementType: applyStringSuggestionsFallback(type.value.elementType, suggestions),
                },
            };
        default:
            return type;
    }
}

function applyOmsStructFieldValidation(
    type: TypeDef,
    omsMetadata: ActionTypeOmsMetadata | undefined,
    parameterName: string
): TypeDef {
    if (!omsMetadata) return type;
    switch (type.kind) {
        case "optional":
            return {
                ...type,
                value: {
                    ...type.value,
                    type: applyOmsStructFieldValidation(type.value.type, omsMetadata, parameterName),
                },
            };
        case "list":
            return {
                ...type,
                value: {
                    ...type.value,
                    elementType: applyOmsStructFieldValidation(
                        type.value.elementType,
                        omsMetadata,
                        parameterName
                    ),
                },
            };
        case "struct":
            return {
                ...type,
                value: {
                    ...type.value,
                    fields: type.value.fields.map((field) => ({
                        ...field,
                        type: applyStringSuggestionsFallback(
                            applyStringConstraintFallback(
                                field.type,
                                convertOmsActionParameterStringConstraint(
                                    omsMetadata,
                                    parameterName,
                                    field.name
                                )
                            ),
                            convertOmsActionParameterStringSuggestions(omsMetadata, parameterName, field.name)
                        ),
                    })),
                },
            };
        default:
            return type;
    }
}

function booleanType(): TypeDef {
    return { kind: "boolean", value: {} };
}

function integerType(): TypeDef {
    return { kind: "integer", value: {} };
}

function floatType(): TypeDef {
    return { kind: "float", value: {} };
}

function doubleType(): TypeDef {
    return { kind: "double", value: {} };
}

function dateType(): TypeDef {
    return { kind: "date", value: {} };
}

function timestampType(): TypeDef {
    return { kind: "timestamp", value: {} };
}

function geopointType(): TypeDef {
    return { kind: "geopoint", value: {} };
}

function attachmentType(type: "attachment" | "media"): TypeDef {
    return {
        kind: "attachment",
        value: { meta: foundryAttachmentMeta(type) },
    };
}

function createUniqueIdentifierParameterName(linkId: string): string {
    return `${FOUNDRY_UUID_PARAMETER_PREFIX}${encodeURIComponent(linkId)}`;
}

function getUniqueIdentifierLinkIdFromParameterName(parameterName: string): string | undefined {
    if (!parameterName.startsWith(FOUNDRY_UUID_PARAMETER_PREFIX)) {
        return undefined;
    }
    return decodeURIComponent(parameterName.slice(FOUNDRY_UUID_PARAMETER_PREFIX.length));
}

function convertActionParameterType(
    type: ActionParameterType,
    required = true,
    validation?: ActionParameterValidation
): TypeDef {
    const allowedValues = validation?.defaultValidation.allowedValues;
    if (allowedValues?.type === "valueType") {
        return maybeOptional(
            {
                kind: "reference",
                value: { name: allowedValues.apiName },
            },
            required
        );
    }

    const baseType: TypeDef = (() => {
        switch (type.type) {
            case "string":
                // TODO: Convert Foundry "user input" parameters to a principal
                // reference once Ontologies V2 exposes that setting in action
                // metadata. It currently returns an unconstrained string.
                // https://valinor-enterprises.slack.com/archives/C08549X3VDM/p1787718253341589
                return stringType(
                    convertActionParameterStringConstraint(validation),
                    convertActionParameterStringSuggestions(validation)
                );
            case "boolean":
                return booleanType();
            case "integer":
            case "long":
                return integerType();
            case "double":
                return doubleType();
            case "decimal":
                // Preserve the exact value until Party Stack has a decimal
                // type with explicit precision and scale.
                return stringType();
            case "date":
                return dateType();
            case "timestamp":
                return timestampType();
            case "attachment":
                return attachmentType("attachment");
            case "mediaReference":
                return attachmentType("media");
            case "geohash":
                return geopointType();
            case "geoshape":
            case "marking":
                return stringType();
            case "vector":
                return {
                    kind: "list",
                    value: { elementType: doubleType() },
                };
            case "array":
                return {
                    kind: "list",
                    value: { elementType: convertActionParameterType(type.subType) },
                };
            case "struct":
                return {
                    kind: "struct",
                    value: {
                        fields: type.fields.map((field, index) => ({
                            name: field.name ?? `field${index + 1}`,
                            displayName: field.name ?? `Field ${index + 1}`,
                            type: convertOntologyDataType(field.fieldType, field.required),
                        })),
                    },
                };
            case "object":
                return {
                    kind: "objectReference",
                    value: { objectType: type.objectTypeApiName },
                };
            case "objectType":
            case "interfaceObject":
            case "objectSet":
            case "interfaceObjectSet":
            case "scenarioReference":
            case "timeSeriesReference":
            case "geotimeSeriesReference":
                return stringType();
            default: {
                const unsupported: never = type;
                return unsupported;
            }
        }
    })();

    return maybeOptional(baseType, required);
}

function convertActionParameterStringConstraint(
    validation?: ActionParameterValidation
): StringTypeDef | undefined {
    const allowedValues = validation?.defaultValidation.allowedValues;
    if (allowedValues?.type === "oneOf" && !allowedValues.otherValuesAllowed) {
        const options = allowedValues.options.flatMap((option) => {
            const value: unknown = option.value;
            return typeof value === "string" ? [{ value, label: option.displayName }] : [];
        });
        return options.length > 0 ? stringChoices(options) : undefined;
    }
    if (allowedValues?.type === "text" && allowedValues.regex) {
        const check = foundryPatternCheck(allowedValues.regex);
        return check ? { checks: [check] } : undefined;
    }
    return undefined;
}

function convertActionParameterStringSuggestions(
    validation?: ActionParameterValidation
): StringSuggestion[] | undefined {
    const allowedValues = validation?.defaultValidation.allowedValues;
    if (allowedValues?.type !== "oneOf" || !allowedValues.otherValuesAllowed) {
        return undefined;
    }
    const suggestions = allowedValues.options.flatMap((option) => {
        const value: unknown = option.value;
        return typeof value === "string"
            ? [
                  {
                      value,
                      label: option.displayName,
                  },
              ]
            : [];
    });
    return suggestions.length > 0 ? suggestions : undefined;
}

function convertOntologyDataType(type: OntologyDataType, required = true): TypeDef {
    const baseType: TypeDef = (() => {
        switch (type.type) {
            case "string":
                return stringType();
            case "boolean":
                return booleanType();
            case "byte":
            case "short":
            case "integer":
            case "long":
                return integerType();
            case "float":
                return floatType();
            case "double":
            case "decimal":
                return doubleType();
            case "date":
                return dateType();
            case "timestamp":
                return timestampType();
            case "binary":
                return attachmentType("attachment");
            case "mediaReference":
                return attachmentType("media");
            case "array":
            case "set":
                return {
                    kind: "list",
                    value: { elementType: convertOntologyDataType(type.itemType) },
                };
            case "struct":
                return {
                    kind: "struct",
                    value: {
                        fields: type.fields.map((field, index) => ({
                            name: field.name ?? `field${index + 1}`,
                            displayName: field.name ?? `Field ${index + 1}`,
                            type: convertOntologyDataType(field.fieldType, field.required),
                        })),
                    },
                };
            case "object":
                return {
                    kind: "objectReference",
                    value: { objectType: type.objectTypeApiName },
                };
            default:
                return stringType();
        }
    })();

    return maybeOptional(baseType, required);
}

function collectRuleArguments(rule: ActionLogicRule): Array<LogicRuleArgument | StructFieldArgument> {
    switch (rule.type) {
        case "createObject":
        case "modifyObject":
            return [
                ...Object.values(rule.propertyArguments),
                ...Object.values(rule.structPropertyArguments).flatMap((fields) => Object.values(fields)),
            ];
        default:
            return [];
    }
}

function collectMutationTargetParameterNames(rules: ActionLogicRule[]): Set<string> {
    const parameterNames = new Set<string>();
    for (const rule of rules) {
        switch (rule.type) {
            case "modifyObject":
                parameterNames.add(rule.objectToModify);
                break;
            case "deleteObject":
                parameterNames.add(rule.objectToDelete);
                break;
        }
    }
    return parameterNames;
}

/** Modify and delete rules target one object, or each object of an object-list parameter. */
function requireObjectReferenceMutationTarget(type: TypeDef, isMutationTarget: boolean): TypeDef {
    if (!isMutationTarget || type.kind !== "optional") return type;
    const target = type.value.type;
    return target.kind === "objectReference" ||
        (target.kind === "list" && target.value.elementType.kind === "objectReference")
        ? target
        : type;
}

function createSyntheticParameters(actionType: ActionTypeFullMetadata): {
    parameters: MetaActionType["parameters"];
    uniqueIdentifierParametersByLinkId: Map<string, string>;
    nowParameterName?: string;
} {
    const uniqueIdentifierParametersByLinkId = new Map<string, string>();
    let nowParameterName: string | undefined;

    for (const rule of actionType.fullLogicRules) {
        for (const argument of collectRuleArguments(rule)) {
            if (argument.type === "uniqueIdentifier" && argument.linkId) {
                if (!uniqueIdentifierParametersByLinkId.has(argument.linkId)) {
                    uniqueIdentifierParametersByLinkId.set(
                        argument.linkId,
                        createUniqueIdentifierParameterName(argument.linkId)
                    );
                }
            }
            if (argument.type === "currentTime" && !nowParameterName) {
                nowParameterName = FOUNDRY_NOW_PARAMETER_NAME;
            }
        }
    }

    const parameters: MetaActionType["parameters"] = Array.from(
        uniqueIdentifierParametersByLinkId.values()
    ).map((name, index): MetaActionType["parameters"][number] => ({
        name,
        id: name,
        displayName: `Generated UUID ${index + 1}`,
        type: { kind: "string", value: {} },
        defaultValue: {
            kind: "uuid",
            value: {},
        },
    }));

    if (nowParameterName) {
        parameters.push({
            name: nowParameterName,
            id: nowParameterName,
            displayName: "Current time",
            type: { kind: "timestamp", value: {} },
            defaultValue: {
                kind: "now",
                value: {},
            },
        });
    }

    return { parameters, uniqueIdentifierParametersByLinkId, nowParameterName };
}

export function getFoundryActionOverrideParameterMapping(actionType: ActionTypeDef): {
    uuidByParameterName: Map<string, string>;
    nowParameterName?: string;
} {
    const uuidByParameterName = new Map<string, string>();
    let nowParameterName: string | undefined;

    for (const parameter of actionType.parameters) {
        if (parameter.defaultValue?.kind !== "uuid" && parameter.defaultValue?.kind !== "now") {
            continue;
        }
        switch (parameter.defaultValue.kind) {
            case "uuid": {
                const linkId = getUniqueIdentifierLinkIdFromParameterName(parameter.name);
                if (linkId) {
                    uuidByParameterName.set(parameter.name, linkId);
                }
                break;
            }
            case "now":
                nowParameterName ??= parameter.name;
                break;
        }
    }

    return { uuidByParameterName, nowParameterName };
}

function inputReference(name: string): Expression {
    return {
        kind: "inputReference",
        value: { name },
    };
}

function getAtExpression(source: Expression, path: string[]): Expression {
    return {
        kind: "getAt",
        value: { source, path },
    };
}

function objectField(parameterName: string, path: string[]): Expression {
    return getAtExpression(
        {
            kind: "lookup",
            value: {
                reference: inputReference(parameterName),
            },
        },
        path
    );
}

// TODO: This uses regex heuristics to infer the type of static literal values without
// knowing the target property type. We should eventually resolve the target property's
// TypeDef from the object type definition so we decode accurately instead of guessing
// from the string format.
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const GEO_POINT_RE = /^(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)$/;

function decodeLiteralValue(value: unknown): unknown {
    if (typeof value !== "string") {
        return value;
    }

    if (ISO_TIMESTAMP_RE.test(value)) {
        try {
            return Temporal.Instant.from(value);
        } catch {
            return value;
        }
    }

    if (ISO_DATE_RE.test(value)) {
        try {
            return Temporal.PlainDate.from(value);
        } catch {
            return value;
        }
    }

    const geoMatch = GEO_POINT_RE.exec(value);
    if (geoMatch) {
        return { lat: Number(geoMatch[1]), lon: Number(geoMatch[2]) };
    }

    return value;
}

/** A property of an object parameter. Foundry lets a rule read a property of a list-of-objects
 * parameter as the list of that property's values; that is a MAP of a LOOKUP over the list. */
function objectParameterPropertyValue(
    parameterId: string,
    property: string,
    parameters: ActionTypeFullMetadata["actionType"]["parameters"]
): Expression {
    const dataType = parameters[parameterId]?.dataType;
    if (dataType?.type !== "array") return objectField(parameterId, [property]);
    if (dataType.subType.type !== "object")
        throw new Error(
            `Foundry action argument reads property "${property}" of parameter "${parameterId}", ` +
                "which is not an object or a list of objects."
        );
    return {
        kind: "map",
        value: {
            source: inputReference(parameterId),
            binding: FOUNDRY_LIST_ITEM_BINDING,
            body: getAtExpression(
                {
                    kind: "lookup",
                    value: {
                        reference: { kind: "localReference", value: { name: FOUNDRY_LIST_ITEM_BINDING } },
                    },
                },
                [property]
            ),
        },
    };
}

function convertLogicRuleArgument(
    argument: LogicRuleArgument | StructFieldArgument,
    parameters: ActionTypeFullMetadata["actionType"]["parameters"],
    syntheticParameters: {
        uniqueIdentifierParametersByLinkId: Map<string, string>;
        nowParameterName?: string;
    }
): Expression {
    switch (argument.type) {
        case "parameterId":
            return inputReference(argument.parameterId);
        case "objectParameterPropertyValue":
            return objectParameterPropertyValue(
                argument.parameterId,
                argument.propertyTypeApiName,
                parameters
            );
        case "structParameterFieldValue":
            return getAtExpression(inputReference(argument.parameterId), [
                argument.structParameterFieldApiName,
            ]);
        case "structListParameterFieldValue":
            throw new Error("Foundry list-of-struct field arguments must be converted as a list mapping.");
        case "uniqueIdentifier": {
            const parameterName = argument.linkId
                ? syntheticParameters.uniqueIdentifierParametersByLinkId.get(argument.linkId)
                : undefined;
            return parameterName
                ? inputReference(parameterName)
                : {
                      kind: "uuid",
                      value: {},
                  };
        }
        case "currentTime":
            return syntheticParameters.nowParameterName
                ? inputReference(syntheticParameters.nowParameterName)
                : {
                      kind: "now",
                      value: {},
                  };
        case "staticValue":
            return {
                kind: "literal",
                value: { value: decodeLiteralValue(argument.value) },
            };
        case "currentUser":
            return {
                kind: "user",
                value: {},
            };
        default:
            throw new Error(`Unsupported Foundry action argument "${argument.type}".`);
    }
}

function convertAssignments(
    rule: Extract<ActionLogicRule, { type: "createObject" | "modifyObject" }>,
    parameters: ActionTypeFullMetadata["actionType"]["parameters"],
    syntheticParameters: {
        uniqueIdentifierParametersByLinkId: Map<string, string>;
        nowParameterName?: string;
    }
): PropertyAssignment[] {
    return [
        ...Object.entries(rule.propertyArguments).map(([property, argument]) => ({
            property: [property],
            value: convertLogicRuleArgument(argument, parameters, syntheticParameters),
        })),
        ...Object.entries(rule.structPropertyArguments).flatMap(([property, fields]) =>
            convertStructPropertyAssignments(property, fields, parameters, syntheticParameters)
        ),
    ];
}

function unsupportedListStructAssignment(property: string, reason: string): never {
    throw new Error(
        `Unsupported Foundry list-of-struct assignment for property "${property}": ${reason}. ` +
            "Party Stack only supports mappings driven by one list-of-struct parameter."
    );
}

function convertStructPropertyAssignments(
    property: string,
    fields: Record<string, StructFieldArgument>,
    parameters: ActionTypeFullMetadata["actionType"]["parameters"],
    syntheticParameters: {
        uniqueIdentifierParametersByLinkId: Map<string, string>;
        nowParameterName?: string;
    }
): PropertyAssignment[] {
    const entries = Object.entries(fields);
    const listEntries = entries.filter(
        (entry): entry is [string, Extract<StructFieldArgument, { type: "structListParameterFieldValue" }>] =>
            entry[1].type === "structListParameterFieldValue"
    );

    if (listEntries.length === 0) {
        return entries.map(([field, argument]) => ({
            property: [property, field],
            value: convertLogicRuleArgument(argument, parameters, syntheticParameters),
        }));
    }

    if (listEntries.length !== entries.length) {
        return unsupportedListStructAssignment(
            property,
            "list fields are mixed with non-list struct field arguments"
        );
    }

    const parameterIds = new Set(listEntries.map(([, argument]) => argument.parameterId));
    if (parameterIds.size !== 1) {
        return unsupportedListStructAssignment(property, "fields are mapped from multiple list parameters");
    }

    const parameterId = listEntries[0]![1].parameterId;
    const parameter = parameters[parameterId];
    if (parameter?.dataType.type !== "array" || parameter.dataType.subType.type !== "struct") {
        return unsupportedListStructAssignment(
            property,
            `source parameter "${parameterId}" is not a list of structs`
        );
    }

    return [
        {
            property: [property],
            value: {
                kind: "map",
                value: {
                    source: inputReference(parameterId),
                    binding: FOUNDRY_LIST_ITEM_BINDING,
                    body: {
                        kind: "struct",
                        value: {
                            fields: entries.map(([field, argument]) => ({
                                name: field,
                                value:
                                    argument.type === "structListParameterFieldValue"
                                        ? getAtExpression(
                                              {
                                                  kind: "localReference",
                                                  value: {
                                                      name: FOUNDRY_LIST_ITEM_BINDING,
                                                  },
                                              },
                                              [argument.structParameterFieldApiName]
                                          )
                                        : convertLogicRuleArgument(argument, parameters, syntheticParameters),
                            })),
                        },
                    },
                },
            },
        },
    ];
}

function convertLogicStep(
    rule: ActionLogicRule,
    parameters: ActionTypeFullMetadata["actionType"]["parameters"],
    syntheticParameters: {
        uniqueIdentifierParametersByLinkId: Map<string, string>;
        nowParameterName?: string;
    }
): NonNullable<ActionTypeDef["prediction"]>["edits"][number] | null {
    switch (rule.type) {
        case "createObject":
            return {
                kind: "createObject",
                value: {
                    objectType: rule.objectTypeApiName,
                    values: convertAssignments(rule, parameters, syntheticParameters),
                },
            };
        case "modifyObject":
            return {
                kind: "updateObject",
                value: {
                    object: {
                        name: rule.objectToModify,
                    },
                    values: convertAssignments(rule, parameters, syntheticParameters),
                },
            };
        case "deleteObject":
            return {
                kind: "deleteObject",
                value: {
                    object: {
                        name: rule.objectToDelete,
                    },
                },
            };
        default:
            return null;
    }
}

export function convertFoundryMetaActionType(
    actionType: ActionTypeFullMetadata,
    omsMetadata?: ActionTypeOmsMetadata,
    includeChecks = false
): MetaActionType {
    // The public API keys parameters by their current name. Enrich them only
    // from metadata describing this same action and parameter. A missing ID is
    // safer than translating a queued call through an unrelated parameter.
    const metadata = omsMetadata?.actionType.metadata;
    if (
        metadata &&
        ((metadata.rid && metadata.rid !== actionType.actionType.rid) ||
            (metadata.apiName && metadata.apiName !== actionType.actionType.apiName))
    )
        throw new Error("Conflicting action identity in supplemental metadata.");
    const syntheticParameters = createSyntheticParameters(actionType);
    const parameterIds = new Set(syntheticParameters.parameters.map((p) => p.id));
    const mutationTargetParameterNames = collectMutationTargetParameterNames(actionType.fullLogicRules);
    const fullLogicRules = actionType.fullLogicRules
        .map((rule) => convertLogicStep(rule, actionType.actionType.parameters, syntheticParameters))
        .filter((rule): rule is NonNullable<typeof rule> => rule !== null);
    const parameters = Object.entries(actionType.actionType.parameters).map(
        ([name, parameter]): MetaActionType["parameters"][number] => {
            const type = requireObjectReferenceMutationTarget(
                convertActionParameterType(parameter.dataType, parameter.required, parameter.validation),
                mutationTargetParameterNames.has(name)
            );
            const identity =
                metadata?.rid && Object.hasOwn(metadata.parameters ?? {}, name)
                    ? metadata.parameters[name]
                    : undefined;
            const id = identity?.rid ?? name;
            if ((identity && (identity.id !== name || !identity.rid)) || parameterIds.has(id))
                throw new Error("Conflicting parameter identity in supplemental metadata.");
            parameterIds.add(id);
            return {
                id,
                name,
                displayName: parameter.displayName ?? name,
                type: applyStringSuggestionsFallback(
                    applyStringConstraintFallback(
                        applyOmsStructFieldValidation(type, omsMetadata, name),
                        convertOmsActionParameterStringConstraint(omsMetadata, name)
                    ),
                    convertOmsActionParameterStringSuggestions(omsMetadata, name)
                ),
                description: parameter.description,
            };
        }
    );
    const defaultsByParameter = convertOmsActionParameterDefaults(omsMetadata, parameters);
    const foundryIcon = omsMetadata?.actionType.metadata?.displayMetadata?.icon;

    const action: MetaActionType = {
        id: actionType.actionType.rid,
        name: toOntologyActionTypeName(actionType.actionType.apiName),
        displayName: actionType.actionType.displayName ?? actionType.actionType.apiName,
        description: actionType.actionType.description,
        icon:
            foundryIcon?.type === "blueprint"
                ? fromBlueprintIconName(foundryIcon.blueprint.locator)
                : undefined,
        color: foundryIcon?.type === "blueprint" ? foundryIcon.blueprint.color : undefined,
        deprecated:
            actionType.actionType.status === "DEPRECATED" ? { message: "Deprecated in Foundry." } : undefined,
        parameters: [
            ...parameters.map((parameter) => ({
                ...parameter,
                defaultValue: defaultsByParameter.get(parameter.name),
            })),
            ...syntheticParameters.parameters,
        ],
        ...(fullLogicRules.length && { prediction: { kind: "atomic", edits: fullLogicRules } }),
    };
    if (includeChecks && omsMetadata) {
        const checks = readFoundrySubmissionCriteria(action, omsMetadata.actionType);
        if (checks.length) return { ...action, checks };
    }
    return action;
}
