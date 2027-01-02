import * as q from "@party-stack/ontology-spec/query/ir";
import { toOntologyActionTypeName } from "../utils/actionTypeName.js";
import type { ActionType, Condition, ConditionModification, ConditionValue } from "@osdk/client.unstable";
import type { ActionParameterDef, ActionTypeDef, Expression, TypeDef } from "@party-stack/ontology-spec";

type Scalar = "integer" | "double" | "boolean" | "string";
type Kind = Scalar | `${Scalar}List`;
type Parameter = Extract<ConditionValue, { type: "parameterId" | "parameterLength" }>;
type Portable = Condition & ConditionModification;
type Inputs = ReadonlyMap<string, Kind>;
const unsupported = (): never => {
    // Error messages can cross a metadata projection. Never include a rule,
    // operand, or parameter value from the native definition.
    throw new TypeError("Unsupported Foundry submission condition.");
};

function kindOf(type: TypeDef): Kind | undefined {
    const item = type.kind === "list" ? type.value.elementType : type;
    switch (item.kind) {
        case "string":
        case "integer":
        case "double":
        case "boolean":
            return type.kind === "list" ? `${item.kind}List` : item.kind;
    }
}

export function assertFoundryActionIdentity(action: ActionTypeDef, { metadata }: ActionType): void {
    if (
        !metadata.rid ||
        !metadata.apiName ||
        toOntologyActionTypeName(metadata.apiName) !== action.name ||
        (action.id != null && action.id !== action.name && action.id !== metadata.rid)
    )
        throw new TypeError("Submission criteria do not belong to this action.");
}

/** Only consider parameters whose actual OMS type and presence we can prove.
 * Public action metadata alone may conflate long/integer and decimal/string.
 * OMS conditions reference API names, whereas stable IR identities can be RIDs. */
export function portableParameters(action: ActionTypeDef, loaded: ActionType): ActionParameterDef[] {
    assertFoundryActionIdentity(action, loaded);
    const { metadata, actionTypeLogic } = loaded;
    const validations = actionTypeLogic.validation.parameterValidations;
    return action.parameters.filter(({ name, id, type, defaultValue }) => {
        if (
            defaultValue !== undefined ||
            !Object.hasOwn(metadata.parameters ?? {}, name) ||
            !Object.hasOwn(validations ?? {}, name)
        )
            return false;
        const p = metadata.parameters[name];
        const block = validations[name];
        const kind = kindOf(type);
        if (
            !kind ||
            !p?.rid ||
            p.id !== name ||
            (id != null && id !== name && id !== p.rid) ||
            p.type?.type !== kind ||
            block?.conditionalOverrides?.length !== 0
        )
            return false;
        const display = block.defaultValidation?.display;
        const validation = block.defaultValidation?.validation;
        const required = validation?.required;
        if (
            display?.visibility?.type !== "editable" ||
            display.prefill != null ||
            (required?.type !== "required" &&
                !(
                    type.kind === "list" &&
                    required?.type === "listLengthValidation" &&
                    (required.listLengthValidation.minLength ?? 0) > 0
                ))
        )
            return false;
        // A string-shaped user or marking still has provider-specific semantics.
        switch (validation.allowedValues?.type) {
            case "oneOf":
                return true;
            case "range":
                return (
                    kind === "integer" || kind === "integerList" || kind === "double" || kind === "doubleList"
                );
            case "text":
                return kind === "string" || kind === "stringList";
            case "boolean":
                return kind === "boolean" || kind === "booleanList";
            default:
                return false;
        }
    });
}

function inputs(parameters: readonly ActionParameterDef[]): Inputs {
    const result = new Map<string, Kind>();
    const names = new Set<string>();
    for (const { name, type, defaultValue } of parameters) {
        if (!name || names.has(name)) unsupported();
        names.add(name);
        const kind = kindOf(type);
        if (kind && defaultValue === undefined) result.set(name, kind);
    }
    return result;
}

const comparison = {
    eq: "EQUALS",
    ne: "NOT_EQUALS",
    lt: "LESS_THAN",
    lte: "LESS_THAN_EQUALS",
    gt: "GREATER_THAN",
    gte: "GREATER_THAN_EQUALS",
    in: "INTERSECTS",
    contains: "INTERSECTS",
} as const;
type Operator = keyof typeof comparison;
const isList = (kind: Kind): kind is `${Scalar}List` => kind.endsWith("List");
function paired(op: Operator, kind: Kind): Kind {
    switch (op) {
        case "contains":
            return isList(kind) ? (kind.slice(0, -4) as Scalar) : unsupported();
        case "in":
            return isList(kind) ? unsupported() : `${kind}List`;
        case "eq":
        case "ne":
            return isList(kind) ? unsupported() : kind;
        default:
            return kind === "integer" || kind === "double" ? kind : unsupported();
    }
}

function reference(e: Expression, types: Inputs): { kind: Kind; value: Parameter } {
    const source = e.kind === "length" ? e.value.expression : e;
    if (source.kind !== "inputReference") return unsupported();
    const parameterId = source.value.name;
    const kind = types.get(parameterId);
    if (!kind) return unsupported();
    const parameter = { type: "parameterId", parameterId } as const;
    if (e.kind !== "length") return { kind, value: parameter };
    if (!isList(kind)) return unsupported();
    return { kind: "integer", value: { type: "parameterLength", parameterLength: parameter } };
}

const integer = (x: unknown): x is number =>
    typeof x === "number" && Number.isInteger(x) && x >= -2147483648 && x <= 2147483647;
const double = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const text = (x: unknown): x is string => typeof x === "string";
const boolean = (x: unknown): x is boolean => typeof x === "boolean";

function literal(type: Kind, v: unknown): Extract<ConditionValue, { type: "staticValue" }>["staticValue"] {
    if (Array.isArray(v) && v.length) {
        const values: unknown[] = Array.from(v);
        if (type === "integerList" && values.every(integer))
            return { type, integerList: { integers: values } };
        if (type === "doubleList" && values.every(double)) return { type, doubleList: { doubles: values } };
        if (type === "stringList" && values.every(text)) return { type, stringList: { strings: values } };
        if (type === "booleanList" && values.every(boolean))
            return { type, booleanList: { booleans: values } };
    }
    if (type === "integer" && integer(v)) return { type, integer: v };
    if (type === "double" && double(v)) return { type, double: v };
    if (type === "string" && text(v)) return { type, string: v };
    if (type === "boolean" && boolean(v)) return { type, boolean: v };
    return unsupported();
}

function readLiteral(v: Extract<ConditionValue, { type: "staticValue" }>["staticValue"]) {
    switch (v.type) {
        case "stringList":
            return v.stringList.strings;
        case "integerList":
            return v.integerList.integers;
        case "doubleList":
            return v.doubleList.doubles;
        case "booleanList":
            return v.booleanList.booleans;
        case "string":
            return v.string;
        case "integer":
            return v.integer;
        case "boolean":
            return v.boolean;
        case "double":
            return v.double;
        default:
            return unsupported();
    }
}

function readValue(v: ConditionValue, types: Inputs, expected?: Kind): Expression {
    if (v.type === "staticValue") {
        const s = v.staticValue;
        if (!expected || s.type !== expected) return unsupported();
        // Run the same bounds and finite-number checks as the write side.
        const value = readLiteral(s);
        literal(expected, value);
        return q.literal(Array.isArray(value) ? [...value] : value);
    }
    const expression =
        v.type === "parameterId"
            ? q.input(v.parameterId)
            : v.type === "parameterLength" && v.parameterLength.type === "parameterId"
              ? q.length(q.input(v.parameterLength.parameterId))
              : unsupported();
    if (expected && reference(expression, types).kind !== expected) return unsupported();
    return expression;
}

/** Lower an entire predicate. A single unsupported term rejects the whole tree. */
export function toFoundryCondition(test: Expression, parameters: readonly ActionParameterDef[]): Portable {
    const types = inputs(parameters);
    let remaining = 10_000;
    function compile(e: Expression, depth: number): Portable {
        if (--remaining < 0 || depth > 64) return unsupported();
        const child = (node: Expression) => compile(node, depth + 1);
        switch (e.kind) {
            case "literal":
                if (e.value.value === true) return { type: "true", true: {} };
                if (e.value.value === false)
                    return { type: "not", not: { condition: child(q.literal(true)) } };
                return unsupported();
            case "and":
            case "or": {
                const children = e.value.expressions;
                if (!children.length || children.length > remaining) return unsupported();
                const conditions = children.map(child);
                return e.kind === "and"
                    ? { type: "and", and: { conditions } }
                    : { type: "or", or: { conditions } };
            }
            case "not":
                return { type: "not", not: { condition: child(e.value.expression) } };
            case "inputReference":
                return child(q.eq(e, q.literal(true)));
            case "eq":
            case "ne":
            case "lt":
            case "lte":
            case "gt":
            case "gte":
            case "in":
            case "contains": {
                const { kind, value: left } = reference(e.value.left, types);
                const expected = paired(e.kind, kind);
                const operand = e.value.right;
                if (operand.kind === "literal") {
                    const right = {
                        type: "staticValue" as const,
                        staticValue: literal(expected, operand.value.value),
                    };
                    return { type: "comparison", comparison: { left, operator: comparison[e.kind], right } };
                }
                const right = reference(operand, types);
                if (right.kind !== expected) return unsupported();
                return {
                    type: "comparison",
                    comparison: { left, operator: comparison[e.kind], right: right.value },
                };
            }
            default:
                return unsupported();
        }
    }
    return compile(test, 0);
}

export function fromFoundryCondition(
    condition: Condition,
    parameters: readonly ActionParameterDef[]
): Expression {
    const types = inputs(parameters);
    let remaining = 10_000;
    function read(c: Condition, depth: number): Expression {
        if (--remaining < 0 || depth > 64) return unsupported();
        const child = (node: Condition) => read(node, depth + 1);
        switch (c.type) {
            case "true":
                return q.literal(true);
            case "and":
            case "or": {
                const children = (c.type === "and" ? c.and : c.or).conditions;
                if (!children.length || children.length > remaining) return unsupported();
                return c.type === "and" ? q.and(...children.map(child)) : q.or(...children.map(child));
            }
            case "not":
                return q.not(child(c.not.condition));
            case "comparison": {
                const left = readValue(c.comparison.left, types);
                const { kind } = reference(left, types);
                const op =
                    c.comparison.operator === "INTERSECTS"
                        ? isList(kind)
                            ? "contains"
                            : "in"
                        : (Object.keys(comparison) as Operator[]).find(
                              (k) => comparison[k] === c.comparison.operator
                          );
                if (!op) return unsupported();
                const right = readValue(c.comparison.right, types, paired(op, kind));
                return { kind: op, value: { left, right } };
            }
            default:
                return unsupported();
        }
    }
    return read(condition, 0);
}
