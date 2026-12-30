import { Expression as IRExpression, QuerySelection as IRQuerySelection } from "../ir/generated/builders.js";
import type { OntologyIR as PolicySchema, PolicyDef as Policy } from "../ir/generated/types.js";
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
export const literal = (value: unknown): Expression => IRExpression.literal({ value });
export const input = (name: string): Expression => IRExpression.inputReference({ name });
/** The authenticated user, typed by the ontology and never supplied as a query input. */
export const user = (): Expression => IRExpression.user();
export const context = (name: string, ...path: string[]): Expression => {
    const source = IRExpression.contextReference({ name });
    return path.length ? IRExpression.getAt({ source, path }) : source;
};
/** Follow a declared link from an ancestor query row. */
export const related = (source: Expression, link: string): QuerySource => ({ related: { source, link } });
/** Reference the value of a local binding in an expression. */
export const local = (name: string): Expression => IRExpression.localReference({ name });
export const field = (name: string, ...path: string[]): Expression =>
    IRExpression.getAt({ source: local(name), path });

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
            | "elementAt"
            | "like"
            | "ilike"
            | "add"
            | "subtract"
            | "multiply"
            | "divide"
    ) =>
    (left: Expression, right: Expression): Expression =>
        IRExpression[kind]({ left, right });
export const eq = binary("eq");
export const ne = binary("ne");
export const lt = binary("lt");
export const lte = binary("lte");
export const gt = binary("gt");
export const gte = binary("gte");
export const inArray = binary("in");
export const contains = binary("contains");
/** Zero-based list lookup. A missing index or item returns undefined. */
export const elementAt = binary("elementAt");
export const like = binary("like");
export const ilike = binary("ilike");
export const add = binary("add");
export const subtract = binary("subtract");
export const multiply = binary("multiply");
export const divide = binary("divide");
export const and = (...expressions: Expression[]): Expression => IRExpression.and({ expressions });
export const or = (...expressions: Expression[]): Expression => IRExpression.or({ expressions });
export const concat = (...expressions: Expression[]): Expression => IRExpression.concat({ expressions });
export const coalesce = (...expressions: Expression[]): Expression => IRExpression.coalesce({ expressions });
export const not = (expression: Expression): Expression => IRExpression.not({ expression });
/** Elements in a list, or UTF-16 code units in a string; a missing value has length 0. */
export const cast = (expression: Expression, target: import("./conversions.js").CastTarget): Expression =>
    IRExpression.cast({ expression, target });
export const length = (expression: Expression): Expression => IRExpression.length({ expression });
export const caseExpression = (options: CaseExpression): Expression => IRExpression.case(options);
export const lookup = (reference: Expression): Expression => IRExpression.lookup({ reference });
/** Existence needs a source and predicate, without a result projection. `flip` is a plan hint:
 * true reads the related rows first, false the enclosing rows. It never changes the result. */
export const exists = (query: Query | ObjectSubset, options: { readonly flip?: boolean } = {}): Expression =>
    IRExpression.exists({
        query: { ...query, select: "select" in query ? query.select : [] },
        ...(options.flip === undefined ? {} : { flip: options.flip }),
    });

/** Aggregates are valid in a grouped query's select and orderBy. `where` limits the rows each reads. */
export const count = (
    expression?: Expression,
    options: { readonly distinct?: boolean; readonly where?: Expression } = {}
): Expression =>
    IRExpression.count({
        ...(expression ? { expression } : {}),
        ...(options.distinct ? { distinct: true } : {}),
        ...(options.where ? { where: options.where } : {}),
    });
const aggregate =
    (kind: "sum" | "avg" | "min" | "max") =>
    (expression: Expression, options: { readonly where?: Expression } = {}): Expression =>
        IRExpression[kind]({ expression, ...(options.where ? { where: options.where } : {}) });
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
    IRExpression.percentile({ expression, fraction, ...(options.where ? { where: options.where } : {}) });
/** The start of the bucket containing a timestamp. Units up to an hour are fixed durations from
 * `origin` (the Unix epoch by default); days and longer follow the calendar in `timeZone` (UTC). */
export const timeBucket = (
    expression: Expression,
    options: Omit<TimeBucketExpression, "expression">
): Expression => IRExpression.timeBucket({ expression, ...options });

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

export const selectField = (
    name: string,
    expression: Expression,
    options?: { ensureContent?: boolean }
): QuerySelection => IRQuerySelection.field({ name, expression, ...options });
export const sub = (name: string, query: Query, cardinality: "one" | "many" = "many"): QuerySelection =>
    IRQuerySelection.sub({ name, query, cardinality });
export const selectCase = (options: SelectCaseSelection): QuerySelection =>
    IRQuerySelection.selectCase(options);

export { validateQueryDocument, selectedProperty } from "./validate.js";
export type { QueryValidationOptions } from "./validate.js";
export { equalValues, compareValues, evaluateOperator, matchPattern, booleanValue } from "./operators.js";
export { escapeLike, likePrefix, likeTokens, type LikeToken } from "./like.js";

export { validatePolicy } from "./policy.js";

export { resolveQuerySource, resolveQuerySources, type QuerySourceMapping } from "./sources.js";

export { castScalar, supportsCast, type CastTarget } from "./conversions.js";

export { planTemporalQuery, type TemporalQueryPlan } from "./temporal.js";

/** A host must authorize access to the instance before using this policy. In the
 * absence of a finer policy, grant exactly the published members to that caller. */
export function grants(api: PolicySchema): Policy {
    return {
        objects: {
            select: api.objectTypes.map((type, index) => {
                const binding = "row" + index;
                return sub(binding, {
                    from: { source: { objectType: type.name }, binding },
                    select: type.properties.map((p) => selectField(p.name, field(binding, p.name))),
                });
            }),
        },
        actions: api.actionTypes.map((a) => ({ actionType: a.name, check: literal(true) })),
        functions: api.functions.map((f) => ({ function: f.name, check: literal(true) })),
    };
}
