import { validateChecks } from "../checks.js";
import { validatePolicy } from "../query/policy.js";
import { analyzeQueryDocument, type ActionInputs } from "../query/validate.js";
import { validEgressSlot } from "../utils/handleTypes.js";
import { valueChecks } from "./choices.js";
import { nestedEncryptedIssues } from "./encrypted.js";
import { ImageMediaTypeOptions } from "./generated/constants.js";
import { actionParameterId, linkTypeId } from "./ids.js";
import type { ValidationIssue } from "../utils/validation.js";
import type { Result } from "../utils/values.js";
import type {
    ActionParameterDef,
    ActionTypeDef,
    Expression,
    ObjectEdit,
    ObjectTypeDef,
    OntologyIR,
    PropertyAssignment,
    PropertyDef,
    FunctionDef,
    TypeDef,
    InputReferenceExpression,
} from "./generated/types.js";

export type ValidationResult = Result<void, ValidationIssue[]>;

// TODO: Replace this attachment-specific range validation with real numeric constraints in the meta ontology.
function validateNonNegativeRange(
    range: { min?: number; max?: number } | undefined,
    path: (string | number)[]
): ValidationIssue[] {
    if (!range) return [];
    const errors: ValidationIssue[] = [];
    for (const bound of ["min", "max"] as const) {
        const value = range[bound];
        if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
            errors.push({
                message: `Range ${bound} must be a finite, non-negative number.`,
                path: [...path, bound],
            });
        }
    }
    if (range.min !== undefined && range.max !== undefined && range.min > range.max) {
        errors.push({
            message: "Range min must be less than or equal to max.",
            path,
        });
    }
    return errors;
}

function validateAttachmentConstraints(type: Extract<TypeDef, { kind: "attachment" }>): ValidationIssue[] {
    const constraint = type.value.constraint;
    if (!constraint) return [];

    const errors = validateNonNegativeRange(constraint.size, ["constraint", "size"]);
    const content = constraint.content;
    if (content?.kind !== "image") return errors;

    for (const [index, mediaType] of (content.value.mediaTypes ?? []).entries()) {
        if (!ImageMediaTypeOptions.some((option) => option.value === mediaType)) {
            errors.push({
                message: `Unsupported image media type: "${mediaType}".`,
                path: ["constraint", "content", "value", "mediaTypes", index],
            });
        }
    }
    errors.push(
        ...validateNonNegativeRange(content.value.dimensions?.width, [
            "constraint",
            "content",
            "value",
            "dimensions",
            "width",
        ]),
        ...validateNonNegativeRange(content.value.dimensions?.height, [
            "constraint",
            "content",
            "value",
            "dimensions",
            "height",
        ])
    );
    return errors;
}

type TypeNames = { names: Set<string>; ir: OntologyIR };
function validateTypeDef(
    type: TypeDef,
    path: (string | number)[],
    valueTypeNames: TypeNames,
    objectTypeNames: Set<string>
): ValidationIssue[] {
    if (type.kind === "string" && "constraint" in type.value)
        return [
            { message: "Migrate the retired string constraint to checks.", path: [...path, "constraint"] },
        ];
    const issues = validateChecks(
        valueTypeNames.ir,
        [{ name: "value", displayName: "Value", type }],
        valueChecks(type),
        path
    );
    if (issues.length) return issues;
    switch (type.kind) {
        case "string":
        case "boolean":
        case "integer":
        case "float":
        case "double":
        case "date":
        case "timestamp":
        case "geopoint":
        case "subscription":
        case "unknown":
            return [];

        case "attachment":
            return validateAttachmentConstraints(type).map((error) => ({
                ...error,
                path: [...path, ...(error.path ?? [])],
            }));

        case "egressReference":
            return validEgressSlot(type.value.egress)
                ? []
                : [{ message: "Expected an egress binding name.", path: [...path, "egress"] }];
        case "ontologyReference":
            return type.value.ontology === undefined ||
                (type.value.ontology && type.value.ontology.trim() === type.value.ontology)
                ? []
                : [{ message: "Expected a stable target ontology ID.", path: [...path, "ontology"] }];
        case "objectReference":
            return objectTypeNames.has(type.value.objectType)
                ? []
                : [
                      {
                          message: `Unknown object type reference: "${type.value.objectType}".`,
                          path: [...path, "objectType"],
                      },
                  ];

        case "stream":
            return [{ message: "A stream must be the outermost return type of a function.", path }];
        case "list":
            return validateTypeDef(
                type.value.elementType,
                [...path, "elementType"],
                valueTypeNames,
                objectTypeNames
            );

        case "map": {
            const errors: ValidationIssue[] = [];
            if (type.value.keyType.kind !== "string") {
                errors.push({
                    message: "Map key types must be string.",
                    path: [...path, "keyType"],
                });
            }
            return [
                ...errors,
                ...validateTypeDef(type.value.keyType, [...path, "keyType"], valueTypeNames, objectTypeNames),
                ...validateTypeDef(
                    type.value.valueType,
                    [...path, "valueType"],
                    valueTypeNames,
                    objectTypeNames
                ),
            ];
        }

        case "struct":
            return validateStructFields(
                type.value.fields,
                [...path, "fields"],
                valueTypeNames,
                objectTypeNames
            );

        case "union":
            return validateUnionVariants(
                type.value.variants,
                [...path, "variants"],
                valueTypeNames,
                objectTypeNames
            );

        case "encrypted":
        case "optional":
            return validateTypeDef(type.value.type, [...path, "type"], valueTypeNames, objectTypeNames);

        case "result":
            return [
                ...validateTypeDef(type.value.okType, [...path, "okType"], valueTypeNames, objectTypeNames),
                ...validateTypeDef(type.value.errType, [...path, "errType"], valueTypeNames, objectTypeNames),
            ];

        case "reference":
            return valueTypeNames.names.has(type.value.name)
                ? []
                : [
                      {
                          message: `Unknown value type reference: "${type.value.name}".`,
                          path: [...path, "name"],
                      },
                  ];
    }
}

function validateStructFields(
    fields: Array<{ name: string; displayName: string; type: TypeDef }>,
    path: (string | number)[],
    valueTypeNames: TypeNames,
    objectTypeNames: Set<string>
): ValidationIssue[] {
    const fieldNames = new Set<string>();
    const errors: ValidationIssue[] = [];

    for (let i = 0; i < fields.length; i++) {
        const field = fields[i]!;
        const fieldPath = [...path, i];

        if (fieldNames.has(field.name)) {
            errors.push({ message: `Duplicate field name: "${field.name}".`, path: [...fieldPath, "name"] });
        }
        fieldNames.add(field.name);

        errors.push(...validateTypeDef(field.type, [...fieldPath, "type"], valueTypeNames, objectTypeNames));
    }

    return errors;
}

function validateUnionVariants(
    variants: Array<{ name: string; type: TypeDef }>,
    path: (string | number)[],
    valueTypeNames: TypeNames,
    objectTypeNames: Set<string>
): ValidationIssue[] {
    const seen = new Set<string>();
    const errors: ValidationIssue[] = [];

    for (let i = 0; i < variants.length; i++) {
        const variant = variants[i]!;
        const variantPath = [...path, i];

        if (seen.has(variant.name)) {
            errors.push({
                message: `Duplicate variant name: "${variant.name}".`,
                path: [...variantPath, "name"],
            });
        }
        seen.add(variant.name);

        errors.push(
            ...validateTypeDef(variant.type, [...variantPath, "type"], valueTypeNames, objectTypeNames)
        );
    }

    return errors;
}

function validateProperties(
    properties: PropertyDef[],
    path: (string | number)[],
    valueTypeNames: TypeNames,
    objectTypeNames: Set<string>
): ValidationIssue[] {
    const names = new Set<string>();
    const errors: ValidationIssue[] = [];

    for (let i = 0; i < properties.length; i++) {
        const prop = properties[i]!;
        const propPath = [...path, i];

        if (names.has(prop.name)) {
            errors.push({
                message: `Duplicate property name: "${prop.name}".`,
                path: [...propPath, "name"],
            });
        }
        names.add(prop.name);

        errors.push(...validateTypeDef(prop.type, [...propPath, "type"], valueTypeNames, objectTypeNames));
    }

    return errors;
}

function resolveType(
    type: TypeDef,
    valueTypes: ReadonlyMap<string, TypeDef>,
    seen = new Set<string>()
): TypeDef | undefined {
    if (type.kind !== "reference") {
        return type;
    }

    const name = type.value.name;
    if (seen.has(name)) {
        return undefined;
    }

    const resolved = valueTypes.get(name);
    if (!resolved) {
        return undefined;
    }

    return resolveType(resolved, valueTypes, new Set([...seen, name]));
}

/** Follow only statically named fields. A capability selector obeys
 * the same optional and named type rules as a program field access. */
export function resolveFieldType(
    type: TypeDef,
    path: readonly string[],
    valueTypes: ReadonlyMap<string, TypeDef>
): TypeDef | undefined {
    const resolvedType = resolveType(type, valueTypes);
    if (!resolvedType) {
        return undefined;
    }

    if (path.length === 0) {
        return resolvedType;
    }

    const [segment, ...rest] = path;

    switch (resolvedType.kind) {
        case "optional":
            return resolveFieldType(resolvedType.value.type, path, valueTypes);
        case "struct": {
            const field = resolvedType.value.fields.find((candidate) => candidate.name === segment);
            return field ? resolveFieldType(field.type, rest, valueTypes) : undefined;
        }
        default:
            return undefined;
    }
}

/** What every action expression in one Ontology is checked against, built once per validation:
 * building it per expression made validating a large Ontology quadratic. */
interface ActionScope {
    readonly valueTypes: ReadonlyMap<string, TypeDef>;
    readonly objectTypes: ReadonlyMap<string, ObjectTypeDef>;
    readonly valueTypeNames: TypeNames;
    readonly objectTypeNames: Set<string>;
    readonly contextType: TypeDef | undefined;
    /** The definitions expressions read, in the shape query analysis takes. */
    readonly ir: OntologyIR;
}

/** Actions and queries share one expression checker. Only execution-context
 * capabilities differ; provider compilation has its own target limitations. */
function analyzeActionExpression(
    expression: Expression,
    inputs: ActionInputs,
    scope: ActionScope,
    assignment = false
) {
    const analysis = analyzeQueryDocument(
        scope.ir,
        {
            select: [{ kind: "field", value: { name: "expression", expression } }],
        },
        {
            execution: "action",
            assignment,
            untypedContext: !scope.contextType,
            // The analyzed object types are `[...objectTypes.values()]`, so the map finds the same ones.
            objectTypes: scope.objectTypes,
        },
        inputs
    );
    return { type: analysis.expressionTypes.get(expression), issues: analysis.issues };
}
function unwrapOptionalType(type: TypeDef, valueTypes: ReadonlyMap<string, TypeDef>): TypeDef | undefined {
    const resolved = resolveType(type, valueTypes);
    return resolved?.kind === "optional" ? unwrapOptionalType(resolved.value.type, valueTypes) : resolved;
}

/** Whether a value of `source` type can fill a `target` parameter or property without conversion. */
function areValueTypesCompatible(
    target: TypeDef,
    source: TypeDef,
    valueTypes: ReadonlyMap<string, TypeDef>,
    objectTypes: ReadonlyMap<string, ObjectTypeDef>,
    references = new Set<string>()
): boolean {
    const targetType = unwrapOptionalType(target, valueTypes);
    const sourceType = unwrapOptionalType(source, valueTypes);
    if (!targetType || !sourceType) return false;
    if (targetType.kind === "unknown" || sourceType.kind === "unknown") return true;
    // Portable object references are primary-key values, so a reference and a stored
    // foreign-key field interchange without coercion. Two named references still have
    // to identify the same object type.
    const primaryKeyType = (reference: Extract<TypeDef, { kind: "objectReference" }>) => {
        const object = objectTypes.get(reference.value.objectType);
        return object?.properties.find((property) => property.name === object.primaryKey)?.type;
    };
    if ((targetType.kind === "objectReference") !== (sourceType.kind === "objectReference")) {
        const reference = (targetType.kind === "objectReference" ? targetType : sourceType) as Extract<
            TypeDef,
            { kind: "objectReference" }
        >;
        const name = reference.value.objectType;
        const key = references.has(name) ? undefined : primaryKeyType(reference);
        if (!key) return false;
        const nested = new Set([...references, name]);
        return targetType.kind === "objectReference"
            ? areValueTypesCompatible(key, sourceType, valueTypes, objectTypes, nested)
            : areValueTypesCompatible(targetType, key, valueTypes, objectTypes, nested);
    }
    if (
        ["integer", "float", "double"].includes(targetType.kind) &&
        ["integer", "float", "double"].includes(sourceType.kind)
    )
        return true;
    if (targetType.kind !== sourceType.kind) return false;
    if (targetType.kind === "egressReference" && sourceType.kind === "egressReference")
        return targetType.value.egress === sourceType.value.egress;
    if (targetType.kind === "ontologyReference" && sourceType.kind === "ontologyReference")
        return (
            targetType.value.ontology === undefined || targetType.value.ontology === sourceType.value.ontology
        );
    if (targetType.kind === "objectReference" && sourceType.kind === "objectReference") {
        return targetType.value.objectType === sourceType.value.objectType;
    }
    if (targetType.kind === "list" && sourceType.kind === "list") {
        return areValueTypesCompatible(
            targetType.value.elementType,
            sourceType.value.elementType,
            valueTypes,
            objectTypes,
            references
        );
    }
    return true;
}

function validateActionObjectReference(
    reference: InputReferenceExpression,
    parameters: ReadonlyMap<string, ActionParameterDef>,
    path: (string | number)[],
    valueTypes: ReadonlyMap<string, TypeDef>,
    objectTypes: ReadonlyMap<string, ObjectTypeDef>
): { errors: ValidationIssue[]; objectType?: ObjectTypeDef } {
    const parameterName = reference.name;
    const parameter = parameters.get(parameterName);
    if (!parameter) {
        return {
            errors: [
                {
                    message: `Unknown action parameter: "${parameterName}".`,
                    path: [...path, "name"],
                },
            ],
        };
    }

    const declared = resolveType(parameter.type, valueTypes);
    // A list of references applies the step to each object, like Foundry's object-list parameters.
    const resolved =
        declared?.kind === "list" ? resolveType(declared.value.elementType, valueTypes) : declared;
    if (!resolved || resolved.kind !== "objectReference") {
        return {
            errors: [
                {
                    message: `Action target parameter "${parameterName}" must be an object reference or a list of object references.`,
                    path: [...path, "name"],
                },
            ],
        };
    }

    const targetObjectType = objectTypes.get(resolved.value.objectType);
    return targetObjectType
        ? { errors: [], objectType: targetObjectType }
        : {
              errors: [
                  {
                      message: `Unknown object type reference: "${resolved.value.objectType}".`,
                      path: [...path, "name"],
                  },
              ],
          };
}

function validateActionPropertyAssignment(
    assignment: PropertyAssignment,
    target: ObjectTypeDef,
    inputs: ActionInputs,
    path: (string | number)[],
    scope: ActionScope
): ValidationIssue[] {
    const { valueTypes, objectTypes } = scope;
    if (assignment.property.length === 0) {
        return [
            { message: "Action property assignments must specify a property.", path: [...path, "property"] },
        ];
    }

    const [propertyName, ...rest] = assignment.property;
    const property = target.properties.find((candidate) => candidate.name === propertyName);
    if (!property) {
        return [
            {
                message: `Unknown property "${propertyName}" on object type "${target.name}".`,
                path: [...path, "property"],
            },
        ];
    }

    const resolved = resolveFieldType(property.type, rest, valueTypes);
    const analysis = analyzeActionExpression(assignment.value, inputs, scope, true);
    const errors: ValidationIssue[] = analysis.issues.map((issue) => ({
        ...issue,
        path: [...path, "value", ...(issue.path?.slice(4) ?? [])],
    }));
    if (!resolved)
        return [
            ...errors,
            {
                message: `Invalid property "${assignment.property.join(".")}" on object type "${target.name}".`,
                path: [...path, "property"],
            },
        ];
    if (analysis.type && !areValueTypesCompatible(resolved, analysis.type, valueTypes, objectTypes))
        errors.push({
            message: `Value written to "${target.name}.${assignment.property.join(".")}" is ${describeType(analysis.type)}, but the property is ${describeType(resolved)}.`,
            path: [...path, "value"],
            code: INCOMPATIBLE_ASSIGNMENT,
        });
    return errors;
}

/** A type in words, for messages a person passes on to whoever can fix the definition. */
function describeType(type: TypeDef): string {
    const noun = (type: TypeDef): string => {
        switch (type.kind) {
            case "optional":
            case "encrypted":
                return noun(type.value.type);
            case "list":
                return `list of ${noun(type.value.elementType)} values`;
            case "reference":
                return type.value.name;
            case "egressReference":
                return `${type.value.egress} egress reference`;
            case "ontologyReference":
                return `${type.value.ontology ?? "dynamic"} ontology reference`;
            case "objectReference":
                return `${type.value.objectType} reference`;
            default:
                return type.kind;
        }
    };
    const words = noun(type);
    return `${/^[aeiou]/i.test(words) ? "an" : "a"} ${words}`;
}

/** A transaction embedded in a program sees the same schema and expression
 * rules as an action. Its fields may include earlier, checked step results. */
export function validateTransaction(ir: OntologyIR, action: ActionTypeDef) {
    const valueTypes = new Map(ir.types.map((t) => [t.name, t.type]));
    const objectTypes = new Map(ir.objectTypes.map((t) => [t.name, t]));
    return validateAction(action, [], {
        ir,
        valueTypes,
        objectTypes,
        valueTypeNames: { names: new Set(valueTypes.keys()), ir },
        objectTypeNames: new Set(objectTypes.keys()),
        contextType: ir.context?.type,
    });
}

function validateAction(
    action: ActionTypeDef,
    path: (string | number)[],
    scope: ActionScope
): ValidationIssue[] {
    const { valueTypes, objectTypes } = scope;
    const errors: ValidationIssue[] = [];
    const parameters = new Map(action.parameters.map((parameter) => [parameter.name, parameter]));
    // Rebuilding the input map for each assignment is quadratic for wide actions.
    // Each expression still has its own lexical scopes, diagnostics and node budget.
    const fields = [...parameters.values()];
    errors.push(...validateChecks(scope.ir, fields, action.checks, path));
    const inputs: ActionInputs = {
        fields,
        inputTypes: new Map(fields.map((field) => [field.name, field.type])),
        valueTypes,
        expanded: new Map(),
    };
    const parameterIds = new Map<string, string>();
    const seenParameters = new Set<string>();

    for (let index = 0; index < action.parameters.length; index++) {
        const parameter = action.parameters[index]!;
        const parameterPath = [...path, "parameters", index];

        const id = actionParameterId(parameter);
        if (!id || (parameterIds.has(id) && parameterIds.get(id) !== parameter.name)) {
            errors.push({
                message: `Invalid or duplicate action parameter id: "${id}".`,
                path: [...parameterPath, "id"],
            });
        }
        parameterIds.set(id, parameter.name);
        if (seenParameters.has(parameter.name)) {
            errors.push({
                message: `Duplicate action parameter name: "${parameter.name}".`,
                path: [...parameterPath, "name"],
            });
        }
        seenParameters.add(parameter.name);

        errors.push(
            ...validateTypeDef(
                parameter.type,
                [...parameterPath, "type"],
                scope.valueTypeNames,
                scope.objectTypeNames
            )
        );

        if (parameter.defaultValue) {
            const analysis = analyzeActionExpression(parameter.defaultValue, inputs, scope);
            errors.push(
                ...analysis.issues.map((issue) => ({
                    ...issue,
                    path: [...parameterPath, "defaultValue", ...(issue.path?.slice(4) ?? [])],
                }))
            );
            const sourceType = analysis.type;
            if (sourceType && !areValueTypesCompatible(parameter.type, sourceType, valueTypes, objectTypes)) {
                errors.push({
                    message: `Default value for "${parameter.name}" is ${describeType(sourceType)}, but the parameter is ${describeType(parameter.type)}.`,
                    path: [...parameterPath, "defaultValue"],
                    code: INCOMPATIBLE_DEFAULT,
                });
            }
        }
    }

    function validateEdits(edits: readonly ObjectEdit[], at: (string | number)[], depth = 0) {
        if (depth > 64) {
            errors.push({ message: "Action exceeds its conditional depth budget.", path: at });
            return;
        }
        for (const [index, step] of edits.entries()) {
            const stepPath = [...at, index];
            switch (step.kind) {
                case "if": {
                    const { condition, then: yes, else: no } = step.value;
                    const conditionPath = [...stepPath, "value", "condition"];
                    const analysis = analyzeActionExpression(condition, inputs, scope);
                    errors.push(
                        ...analysis.issues.map((issue) => ({
                            ...issue,
                            path: [...conditionPath, ...(issue.path?.slice(4) ?? [])],
                        }))
                    );
                    if (
                        !analysis.issues.length &&
                        (!analysis.type || resolveType(analysis.type, valueTypes)?.kind !== "boolean")
                    )
                        errors.push({ message: "Expected a boolean condition.", path: conditionPath });
                    if (!Array.isArray(yes) || !Array.isArray(no) || !(yes.length || no.length)) {
                        errors.push({
                            message: "Expected conditional branches with at least one edit.",
                            path: stepPath,
                        });
                        continue;
                    }
                    validateEdits(yes, [...stepPath, "value", "then"], depth + 1);
                    validateEdits(no, [...stepPath, "value", "else"], depth + 1);
                    break;
                }
                case "createObject": {
                    const objectType = objectTypes.get(step.value.objectType);
                    if (!objectType) {
                        errors.push({
                            message: `Unknown object type "${step.value.objectType}" in action "${action.name}".`,
                            path: [...stepPath, "value", "objectType"],
                        });
                        continue;
                    }
                    for (let valueIndex = 0; valueIndex < step.value.values.length; valueIndex++) {
                        errors.push(
                            ...validateActionPropertyAssignment(
                                step.value.values[valueIndex]!,
                                objectType,
                                inputs,
                                [...stepPath, "value", "values", valueIndex],
                                scope
                            )
                        );
                    }
                    break;
                }
                case "updateObject": {
                    const target = validateActionObjectReference(
                        step.value.object,
                        parameters,
                        [...stepPath, "value", "object"],
                        valueTypes,
                        objectTypes
                    );
                    errors.push(...target.errors);
                    if (!target.objectType) {
                        continue;
                    }
                    for (let valueIndex = 0; valueIndex < step.value.values.length; valueIndex++) {
                        errors.push(
                            ...validateActionPropertyAssignment(
                                step.value.values[valueIndex]!,
                                target.objectType,
                                inputs,
                                [...stepPath, "value", "values", valueIndex],
                                scope
                            )
                        );
                    }
                    break;
                }
                case "deleteObject":
                    errors.push(
                        ...validateActionObjectReference(
                            step.value.object,
                            parameters,
                            [...stepPath, "value", "object"],
                            valueTypes,
                            objectTypes
                        ).errors
                    );
                    break;
                default:
                    errors.push({ message: "Unknown atomic edit.", path: stepPath });
            }
        }
    }
    if (Object.hasOwn(action, "logic"))
        errors.push({ message: "Use program or prediction for action edits.", path: [...path, "logic"] });
    for (const role of ["program", "prediction"] as const) {
        const body = action[role];
        if (body === undefined) continue;
        if (
            body?.kind !== "atomic" ||
            !Array.isArray(body.edits) ||
            (role === "program" && !body.edits.length)
        ) {
            errors.push({ message: "Expected a nonempty atomic program.", path: [...path, role] });
            continue;
        }
        validateEdits(body.edits, [...path, role, "edits"]);
    }
    return errors;
}

function validateFunction(
    fn: FunctionDef,
    path: (string | number)[],
    valueTypeNames: TypeNames,
    objectTypeNames: Set<string>
): ValidationIssue[] {
    const errors: ValidationIssue[] = [];
    const seenParameters = new Set<string>();

    for (let index = 0; index < fn.parameters.length; index++) {
        const parameter = fn.parameters[index]!;
        const parameterPath = [...path, "parameters", index];

        if (seenParameters.has(parameter.name)) {
            errors.push({
                message: `Duplicate function parameter name: "${parameter.name}".`,
                path: [...parameterPath, "name"],
            });
        }
        seenParameters.add(parameter.name);

        errors.push(
            ...validateTypeDef(parameter.type, [...parameterPath, "type"], valueTypeNames, objectTypeNames)
        );
    }

    const result = fn.returnType;
    errors.push(
        ...(result.kind === "stream"
            ? validateTypeDef(
                  result.value.elementType,
                  [...path, "returnType", "elementType"],
                  valueTypeNames,
                  objectTypeNames
              )
            : validateTypeDef(result, [...path, "returnType"], valueTypeNames, objectTypeNames))
    );

    return errors;
}

/** Issue code for an action parameter default whose expression type does not fit the parameter. */
export const INCOMPATIBLE_DEFAULT = "IncompatibleDefault";
/** Issue code for action logic that writes a value whose type does not fit the property. */
export const INCOMPATIBLE_ASSIGNMENT = "IncompatibleAssignment";

export function validate(ontology: OntologyIR): ValidationResult {
    const errors: ValidationIssue[] = nestedEncryptedIssues(ontology);

    if (ontology.id !== undefined && (!ontology.id || ontology.id.trim() !== ontology.id)) {
        errors.push({
            message: "Ontology ID must be non-empty with no surrounding whitespace.",
            path: ["id"],
        });
    }

    // Collect value type names for ref resolution
    const valueTypeNames = { names: new Set<string>(), ir: ontology };
    for (let i = 0; i < ontology.types.length; i++) {
        const vt = ontology.types[i]!;
        if (vt.nominal && !ontology.id)
            errors.push({
                message: "A nominal type requires an ontology ID.",
                path: ["types", i, "nominal"],
            });
        if (valueTypeNames.names.has(vt.name)) {
            errors.push({
                message: `Duplicate value type name: "${vt.name}".`,
                path: ["types", i, "name"],
            });
        }
        valueTypeNames.names.add(vt.name);
    }

    const objectTypeNames = new Set<string>();
    for (let i = 0; i < ontology.objectTypes.length; i++) {
        const ot = ontology.objectTypes[i]!;
        if (objectTypeNames.has(ot.name)) {
            errors.push({
                message: `Duplicate object type name: "${ot.name}".`,
                path: ["objectTypes", i, "name"],
            });
        }
        objectTypeNames.add(ot.name);
    }

    const valueTypes = new Map(ontology.types.map((type) => [type.name, type.type]));
    const objectTypes = new Map(ontology.objectTypes.map((objectType) => [objectType.name, objectType]));
    // The first object type of each name, as a link's source.
    const sourceTypes = new Map<string, ObjectTypeDef>();
    for (const objectType of ontology.objectTypes)
        if (!sourceTypes.has(objectType.name)) sourceTypes.set(objectType.name, objectType);
    const actionScope: ActionScope = {
        valueTypes,
        objectTypes,
        valueTypeNames,
        objectTypeNames,
        contextType: ontology.context?.type,
        ir: {
            types: [...valueTypes].map(([name, type]) => ({ name, type })),
            objectTypes: [...objectTypes.values()],
            linkTypes: [...ontology.linkTypes],
            actionTypes: [],
            functions: [],
            user: ontology.user,
            context: ontology.context?.type ? { type: ontology.context.type } : undefined,
        },
    };

    if (ontology.user) {
        errors.push(...validateTypeDef(ontology.user, ["user"], valueTypeNames, objectTypeNames));
        const user = resolveType(ontology.user, valueTypes);
        const target = user?.kind === "optional" ? resolveType(user.value.type, valueTypes) : user;
        if (target && !["string", "integer", "objectReference"].includes(target.kind))
            errors.push({ message: "Expected a user identifier or an object reference.", path: ["user"] });
        if (target?.kind === "objectReference") {
            const object = objectTypes.get(target.value.objectType);
            const key = object?.properties.find((p) => p.name === object.primaryKey);
            const scalar = key && resolveType(key.type, valueTypes);
            if (scalar && scalar.kind !== "string" && scalar.kind !== "integer")
                errors.push({
                    message: "A user object requires a string or integer primary key.",
                    path: ["user"],
                });
        }
    }
    if (ontology.context?.type) {
        const contextType = resolveType(ontology.context.type, valueTypes);
        if (ontology.user && contextType?.kind !== "struct")
            errors.push({
                message: "Session inputs alongside user must be a record.",
                path: ["context", "type"],
            });
        if (contextType?.kind === "struct" && contextType.value.fields.some((field) => field.name === "user"))
            errors.push({
                message: "Declare user on the ontology, outside context.",
                path: ["context", "type", "user"],
            });
        errors.push(
            ...validateTypeDef(ontology.context?.type, ["context", "type"], valueTypeNames, objectTypeNames)
        );
    }

    // Validate value type definitions once both namespaces are known.
    for (let i = 0; i < ontology.types.length; i++) {
        const vt = ontology.types[i]!;
        errors.push(...validateTypeDef(vt.type, ["types", i, "type"], valueTypeNames, objectTypeNames));
    }

    // Validate object types
    for (let i = 0; i < ontology.objectTypes.length; i++) {
        const ot = ontology.objectTypes[i]!;
        const otPath = ["objectTypes", i] as (string | number)[];

        for (const [op, action] of Object.entries(ot.lifecycle ?? {})) {
            if (
                !["create", "update", "delete"].includes(op) ||
                !ontology.actionTypes.some((a) => a.name === action)
            )
                errors.push({
                    message: "Unknown lifecycle action for " + ot.name + "." + op + ".",
                    path: [...otPath, "lifecycle", op],
                });
        }
        // Validate properties
        errors.push(
            ...validateProperties(ot.properties, [...otPath, "properties"], valueTypeNames, objectTypeNames)
        );

        // Validate primary key references a valid property
        const propertyNames = new Set(ot.properties.map((p) => p.name));
        if (!propertyNames.has(ot.primaryKey)) {
            errors.push({
                message: `Primary key "${ot.primaryKey}" does not reference a valid property.`,
                path: [...otPath, "primaryKey"],
            });
        }
        if (ot.title && !propertyNames.has(ot.title)) {
            errors.push({
                message: `Title "${ot.title}" does not reference a valid property.`,
                path: [...otPath, "title"],
            });
        }
    }

    // Validate link types
    const linkIds = new Set<string>();
    const linkNames = new Set<string>();
    for (let i = 0; i < ontology.linkTypes.length; i++) {
        const lt = ontology.linkTypes[i]!;
        const ltPath = ["linkTypes", i] as (string | number)[];

        const id = linkTypeId(lt);
        if (linkIds.has(id)) {
            errors.push({
                message: `Duplicate link type id: "${id}".`,
                path: [...ltPath, "id"],
            });
        }
        linkIds.add(id);

        // Relationship names from a source object are keyed by target.name.
        const linkName = `${lt.source.objectType}:${lt.target.name}`;
        if (linkNames.has(linkName)) {
            errors.push({
                message: `Duplicate link type target name: "${lt.target.name}" on "${lt.source.objectType}".`,
                path: [...ltPath, "target", "name"],
            });
        }
        linkNames.add(linkName);

        if (!objectTypeNames.has(lt.source.objectType)) {
            errors.push({
                message: `Source object type "${lt.source.objectType}" does not exist.`,
                path: [...ltPath, "source", "objectType"],
            });
        }

        if (!objectTypeNames.has(lt.target.objectType)) {
            errors.push({
                message: `Target object type "${lt.target.objectType}" does not exist.`,
                path: [...ltPath, "target", "objectType"],
            });
        }

        const foreignKeyRoot = lt.foreignKey.split(".")[0]!;
        const sourceType = sourceTypes.get(lt.source.objectType);
        const sourceHasFk =
            sourceType?.properties.some((property) => property.name === foreignKeyRoot) ?? false;
        if (sourceType && !sourceHasFk) {
            errors.push({
                message: `Foreign key "${lt.foreignKey}" does not exist on source object type "${lt.source.objectType}" for link "${linkTypeId(lt)}".`,
                path: [...ltPath, "foreignKey"],
            });
        }
    }

    const actionNames = new Set<string>();
    for (let i = 0; i < ontology.actionTypes.length; i++) {
        const action = ontology.actionTypes[i]!;
        const actionPath = ["actionTypes", i] as (string | number)[];

        if (actionNames.has(action.name)) {
            errors.push({
                message: `Duplicate action type name: "${action.name}".`,
                path: [...actionPath, "name"],
            });
        }
        actionNames.add(action.name);
        if (action.returnType)
            errors.push(
                ...validateTypeDef(
                    action.returnType,
                    [...actionPath, "returnType"],
                    valueTypeNames,
                    objectTypeNames
                )
            );

        errors.push(...validateAction(action, actionPath, actionScope));
    }

    const functionNames = new Set<string>();
    for (let i = 0; i < ontology.functions.length; i++) {
        const fn = ontology.functions[i]!;
        const functionPath = ["functions", i] as (string | number)[];

        if (functionNames.has(fn.name)) {
            errors.push({
                message: `Duplicate function name: "${fn.name}".`,
                path: [...functionPath, "name"],
            });
        }
        functionNames.add(fn.name);

        errors.push(...validateFunction(fn, functionPath, valueTypeNames, objectTypeNames));
    }

    errors.push(...validatePolicy(ontology));
    return errors.length === 0 ? { kind: "ok", value: undefined } : { kind: "err", value: errors };
}
