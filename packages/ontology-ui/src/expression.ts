import { evaluateOperator } from "@party-stack/ontology-spec/query/ir";
import { certain } from "@party-stack/ontology-spec/utils";
import type { Expression } from "@party-stack/ontology-spec";

/**
 * What a view expression reads. Inputs are the screen's params and state; locals are its data
 * results and the row bindings of enclosing lists.
 */
export interface ViewScope {
    readonly inputs: Readonly<Record<string, unknown>>;
    readonly locals: Readonly<Record<string, unknown>>;
    readonly context?: Readonly<Record<string, unknown>>;
    /** The scenario's clock. Deterministic hosts supply a fixed one. */
    readonly now: () => unknown;
}

export class ViewExpressionError extends Error {
    override readonly name = "ViewExpressionError";
}

const getPath = (value: unknown, path: readonly string[]): unknown => {
    let current = value;
    for (const key of path) {
        if (current === null || current === undefined || typeof current !== "object") return undefined;
        current = (current as Record<string, unknown>)[key];
    }
    return current;
};

const operators = new Set([
    "eq",
    "ne",
    "lt",
    "lte",
    "gt",
    "gte",
    "in",
    "contains",
    "like",
    "ilike",
    "add",
    "subtract",
    "multiply",
    "divide",
]);

/**
 * Evaluates an expression in a view. Views get the row-level subset of the IR: references, struct,
 * map, case and the scalar operators. Reads of other objects (`lookup`, `related`, `exists`) and
 * aggregates belong in the screen's queries, where the host can see and plan them.
 *
 * Operators follow the query semantics in `@party-stack/ontology-spec` (`evaluateOperator`), with one
 * view convenience: arithmetic and comparisons on a missing value yield a missing value instead
 * of failing, since rows are often still loading.
 */
export function evaluate(expression: Expression, scope: ViewScope): unknown {
    switch (expression.kind) {
        case "literal":
            return expression.value.value;
        case "inputReference":
            return scope.inputs[expression.value.name];
        case "localReference":
            return scope.locals[expression.value.name];
        case "contextReference":
            return scope.context?.[expression.value.name];
        case "getAt":
            return getPath(evaluate(expression.value.source, scope), expression.value.path);
        case "struct":
            return Object.fromEntries(
                expression.value.fields.map((field) => [field.name, evaluate(field.value, scope)])
            );
        case "map": {
            const list = evaluate(expression.value.source, scope);
            if (list === null || list === undefined) return list;
            if (!Array.isArray(list)) throw new ViewExpressionError("map reads a list.");
            const { binding, body } = expression.value;
            return list.map((element) =>
                evaluate(body, { ...scope, locals: { ...scope.locals, [binding]: element } })
            );
        }
        case "now":
            return scope.now();
        case "case": {
            for (const branch of expression.value.branches)
                if (evaluate(branch.condition, scope) === true) return evaluate(branch.result, scope);
            return evaluate(expression.value.else, scope);
        }
        case "and":
        case "or":
        case "concat":
        case "coalesce": {
            const values = expression.value.expressions.map((e) => evaluate(e, scope));
            if (expression.kind === "concat")
                return values
                    .map((value) => (value === null || value === undefined ? "" : String(value as string)))
                    .join("");
            return value(evaluateOperator(expression.kind, values.map(certain)));
        }
        case "not":
            return !evaluate(expression.value.expression, scope);
        case "length":
            return value(evaluateOperator("length", [certain(evaluate(expression.value.expression, scope))]));
        default:
            if (operators.has(expression.kind)) {
                const { left, right } = expression.value as { left: Expression; right: Expression };
                const a = evaluate(left, scope);
                const b = evaluate(right, scope);
                const arithmetic = ["add", "subtract", "multiply", "divide"].includes(expression.kind);
                if (
                    (arithmetic || ["lt", "lte", "gt", "gte"].includes(expression.kind)) &&
                    (a == null || b == null)
                )
                    return arithmetic ? undefined : false;
                return value(evaluateOperator(expression.kind, [certain(a), certain(b)]));
            }
            throw new ViewExpressionError(
                `${expression.kind} is not available in views; read it in the screen's data instead.`
            );
    }
}

const value = (result: { certain: true; value: unknown } | { certain: false }) => {
    if (!result.certain) throw new ViewExpressionError("An expression's value is uncertain.");
    return result.value;
};
