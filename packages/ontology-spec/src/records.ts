import { cloneDefinition } from "./ir/clone.js";
import { Expression as IRExpression } from "./ir/generated/builders.js";
import { booleanValue, evaluateOperator } from "./query/operators.js";
import { analyzeQueryDocument } from "./query/validate.js";
import { getAtPath } from "./utils/paths.js";
import { certain } from "./utils/uncertain.js";
import type { Expression, FieldDef, OntologyIR } from "./ir/index.js";

export type RecordExpression = Extract<Expression, { kind: "struct" }>;
type Values = Record<string, unknown>;
type Compute = (input: Values) => unknown;

/** Read a property or parameter, using the same expression syntax as an action. */
export function inputPath(name: string, ...path: string[]): Expression {
    const source = IRExpression.inputReference({ name });
    return path.length ? IRExpression.getAt({ source, path }) : source;
}

/** A closed projection. Omitted fields disappear, renamed fields read their old path,
 * and new fields can use any supported deterministic expression. */
export const recordExpression = (values: Record<string, Expression>): RecordExpression =>
    IRExpression.struct({ fields: Object.entries(values).map(([name, value]) => ({ name, value })) });

export function directInputPath(expression: Expression): string[] | undefined {
    const path: string[] = [];
    while (expression.kind === "getAt") {
        path.unshift(...expression.value.path);
        expression = expression.value.source;
    }
    return expression.kind === "inputReference" ? [expression.value.name, ...path] : undefined;
}

/** Use the ordinary query checker for names, paths, operands and expression budgets. */
export function analyzeRecord(
    ontology: OntologyIR,
    inputs: readonly FieldDef[],
    expression: RecordExpression
) {
    const analysis = analyzeQueryDocument(
        ontology,
        { select: [{ kind: "field", value: { name: "record", expression } }] },
        { inputs }
    );
    return {
        issues: analysis.issues,
        types: new Map(
            expression.value.fields.map((field) => [field.name, analysis.expressionTypes.get(field.value)])
        ),
    };
}

/** The deterministic, row-local part of the expression language. Compile once per
 * plan, rejecting even unreachable volatile branches before opening a transaction.
 * Scalar operations and short-circuiting have the same semantics as in queries. */
export function compileRecord(expression: RecordExpression) {
    const inputs = new Set<string>();
    let remaining = 10_000;
    function compile(e: Expression, depth: number): Compute {
        if (--remaining < 0 || depth > 64) throw new Error("Record expression exceeds its budget.");
        const child = (node: Expression) => compile(node, depth + 1);
        switch (e.kind) {
            case "literal": {
                const value = cloneDefinition(e.value.value);
                return () => cloneDefinition(value);
            }
            case "inputReference": {
                const { name } = e.value;
                inputs.add(name);
                return (input) => (Object.hasOwn(input, name) ? input[name] : undefined);
            }
            case "getAt": {
                const read = child(e.value.source);
                const path = [...e.value.path];
                return (input) => getAtPath(read(input), path);
            }
            case "struct": {
                const names = new Set<string>();
                const fields = e.value.fields.map(({ name, value }) => {
                    if (!name || names.has(name))
                        throw new Error(`Invalid or duplicate record field "${name}".`);
                    names.add(name);
                    return { name, read: child(value) };
                });
                return (input) => {
                    const result: Values = Object.create(null);
                    for (const { name, read } of fields) {
                        const value = read(input);
                        if (value !== undefined) result[name] = value;
                    }
                    return result;
                };
            }
            case "case": {
                const branches = e.value.branches.map(({ condition, result }) => ({
                    when: child(condition),
                    then: child(result),
                }));
                const otherwise = child(e.value.else);
                return (input) => {
                    for (const branch of branches)
                        if (booleanValue(branch.when(input))) return branch.then(input);
                    return otherwise(input);
                };
            }
            case "lookup":
            case "user":
            case "contextReference":
            case "localReference":
            case "related":
            case "map":
            case "subscribe":
            case "createOntology":
            case "deriveEgress":
            case "uuid":
            case "now":
            case "exists":
            case "count":
            case "sum":
            case "avg":
            case "min":
            case "max":
            case "percentile":
            case "timeBucket":
                throw new Error(`Unsupported record expression: ${e.kind}.`);
            default: {
                const { kind, value } = e;
                const args = (
                    "expression" in value
                        ? [value.expression]
                        : "expressions" in value
                          ? value.expressions
                          : [value.left, value.right]
                ).map(child);
                return (input) => {
                    const values = [];
                    for (const arg of args) {
                        const v = arg(input);
                        if (kind === "coalesce" && v != null) return v;
                        if ((kind === "and" || kind === "or") && booleanValue(v) === (kind === "or"))
                            return v;
                        values.push(certain(v));
                    }
                    const result = evaluateOperator(e, values);
                    if (!result.certain) throw new Error("A record expression must return a concrete value.");
                    return result.value;
                };
            }
        }
    }
    if (expression.kind !== "struct") throw new TypeError("Expected a record projection.");
    return Object.assign(compile(expression, 0) as (input: Values) => Values, {
        inputs: inputs as ReadonlySet<string>,
    });
}
