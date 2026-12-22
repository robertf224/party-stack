import { o } from "../ir/generated/builders.js";
import type {
    CaseExpression,
    Expression,
    Query,
    Subset,
    QuerySource,
    QuerySelection,
    QueryFieldSelection,
    SelectCaseSelection,
    TimeBucketExpression,
} from "../ir/generated/types.js";

export type {
    Query,
    QueryDocument,
    QuerySelection,
    QuerySource,
    QueryFrom,
    QueryOrder,
    QueryPage,
    QueryCursor,
    Subset,
    BinaryExpression,
    VariadicExpression,
    CaseExpression,
    CaseBranch,
    SelectCaseSelection,
    SelectCaseBranch,
    ExistsExpression,
    QueryGroupBy,
    QueryFieldSelection,
    CountExpression,
    AggregateExpression,
    PercentileExpression,
    TimeBucketExpression,
} from "../ir/generated/types.js";
export { aggregateExpressionKinds, timeBucketUnits } from "../ir/query-schema.js";

/** A standalone subset needs an explicit object type, without ancestor bindings. */
export type ObjectQuerySource = QuerySource & { objectType: string; related?: never };

/** Source-bound subset; shares Query syntax without a result projection. */
export interface ObjectSubset extends Subset {
    readonly from: { readonly source: ObjectQuerySource; readonly binding: string };
}

/** Pure low-level construction. Schema-aware proxy builders produce these same nodes. */
export const literal = (value: unknown): Expression => o.Expression.literal({ value });
export const input = (name: string): Expression => o.Expression.inputReference({ name });
export const context = (name: string, ...path: string[]): Expression => {
    const source = o.Expression.contextReference({ name });
    return path.length ? o.Expression.getAt({ source, path }) : source;
};
/** Follow a declared link from an ancestor query row. */
export const related = (source: Expression, link: string): QuerySource => ({ related: { source, link } });
/** Reference the value of a local binding in an expression. */
export const local = (name: string): Expression => o.Expression.localReference({ name });
export const field = (name: string, ...path: string[]): Expression =>
    o.Expression.getAt({ source: local(name), path });

const binary =
    (
        kind:
            | "eq"
            | "ne"
            | "lt"
            | "lte"
            | "gt"
            | "gte"
            | "in"
            | "contains"
            | "like"
            | "ilike"
            | "add"
            | "subtract"
            | "multiply"
            | "divide"
    ) =>
    (left: Expression, right: Expression): Expression =>
        o.Expression[kind]({ left, right });
export const eq = binary("eq");
export const ne = binary("ne");
export const lt = binary("lt");
export const lte = binary("lte");
export const gt = binary("gt");
export const gte = binary("gte");
export const inArray = binary("in");
export const contains = binary("contains");
export const like = binary("like");
export const ilike = binary("ilike");
export const add = binary("add");
export const subtract = binary("subtract");
export const multiply = binary("multiply");
export const divide = binary("divide");
export const and = (...expressions: Expression[]): Expression => o.Expression.and({ expressions });
export const or = (...expressions: Expression[]): Expression => o.Expression.or({ expressions });
export const concat = (...expressions: Expression[]): Expression => o.Expression.concat({ expressions });
export const coalesce = (...expressions: Expression[]): Expression => o.Expression.coalesce({ expressions });
export const not = (expression: Expression): Expression => o.Expression.not({ expression });
/** Elements in a list, or UTF-16 code units in a string; a missing value has length 0. */
export const cast = (expression: Expression, target: import("./conversions.js").CastTarget): Expression =>
    o.Expression.cast({ expression, target });
export const length = (expression: Expression): Expression => o.Expression.length({ expression });
export const caseExpression = (options: CaseExpression): Expression => o.Expression.case(options);
export const lookup = (reference: Expression): Expression => o.Expression.lookup({ reference });
/** Existence needs a source and predicate, without a result projection. `flip` is a plan hint:
 * true reads the related rows first, false the enclosing rows. It never changes the result. */
export const exists = (query: Query | ObjectSubset, options: { readonly flip?: boolean } = {}): Expression =>
    o.Expression.exists({
        query: { ...query, select: "select" in query ? query.select : [] },
        ...(options.flip === undefined ? {} : { flip: options.flip }),
    });

/** Aggregates are valid in a grouped query's select and orderBy. `where` limits the rows each reads. */
export const count = (
    expression?: Expression,
    options: { readonly distinct?: boolean; readonly where?: Expression } = {}
): Expression =>
    o.Expression.count({
        ...(expression ? { expression } : {}),
        ...(options.distinct ? { distinct: true } : {}),
        ...(options.where ? { where: options.where } : {}),
    });
const aggregate =
    (kind: "sum" | "avg" | "min" | "max") =>
    (expression: Expression, options: { readonly where?: Expression } = {}): Expression =>
        o.Expression[kind]({ expression, ...(options.where ? { where: options.where } : {}) });
export const sum = aggregate("sum");
export const avg = aggregate("avg");
export const min = aggregate("min");
export const max = aggregate("max");
/** The continuous percentile: `fraction` 0.95 is p95. */
export const percentile = (
    expression: Expression,
    fraction: number,
    options: { readonly where?: Expression } = {}
): Expression =>
    o.Expression.percentile({ expression, fraction, ...(options.where ? { where: options.where } : {}) });
/** The start of the bucket containing a timestamp. Units up to an hour are fixed durations from
 * `origin` (the Unix epoch by default); days and longer follow the calendar in `timeZone` (UTC). */
export const timeBucket = (
    expression: Expression,
    options: Omit<TimeBucketExpression, "expression">
): Expression => o.Expression.timeBucket({ expression, ...options });

/** One object type's rows, filtered, grouped by keys and reduced by aggregate measures. This is
 * the unit an aggregating backend answers. Expressions read the row binding; other operands are
 * literals. */
export interface AggregateSubset {
    readonly from: { readonly source: ObjectQuerySource; readonly binding: string };
    readonly where?: Expression;
    readonly keys: readonly QueryFieldSelection[];
    /** Each expression is an aggregate (count, sum, avg, min, max or percentile). */
    readonly measures: readonly QueryFieldSelection[];
    readonly accuracy: "exact" | "approximate";
}
/** Rows hold each key and measure by name. */
export interface AggregateSnapshot {
    readonly rows: readonly Record<string, unknown>[];
    /** Some measure or group is an estimate. Never true under exact accuracy. */
    readonly approximate: boolean;
    /** Some groups were left out. Never true under exact accuracy. */
    readonly truncated: boolean;
}

export const selectField = (name: string, expression: Expression): QuerySelection =>
    o.QuerySelection.field({ name, expression });
export const sub = (name: string, query: Query, cardinality: "one" | "many" = "many"): QuerySelection =>
    o.QuerySelection.sub({ name, query, cardinality });
export const selectCase = (options: SelectCaseSelection): QuerySelection =>
    o.QuerySelection.selectCase(options);

export { validateQueryDocument, selectedProperty } from "./validate.js";
export type { QueryValidationOptions } from "./validate.js";
export { equalValues, compareValues, evaluateOperator, matchPattern, booleanValue } from "./operators.js";
export { escapeLike, likePrefix, likeTokens, type LikeToken } from "./like.js";

export { validatePolicy } from "./policy.js";

export { resolveQuerySource, resolveQuerySources, type QuerySourceMapping } from "./sources.js";

export { castScalar, supportsCast, type CastTarget } from "./conversions.js";
