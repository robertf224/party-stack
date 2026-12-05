import { o } from "../ir/generated/builders.js";
import type {
    Expression,
    Query,
    QueryDocument,
    QueryOrder,
    QuerySelection,
    TimeBucketExpression,
} from "../ir/generated/types.js";
import type { OntologyDefinition } from "../model.js";
import type { date, timestamp } from "../utils/values.js";

/**
 * Where an expression may appear. `row` expressions read one input row: filters, keys, the order
 * of an ungrouped query, and aggregate arguments. `group` expressions read a group: its keys and
 * aggregates. A literal has neither scope (`never`), so it fits anywhere.
 */
export type ExprScope = "row" | "group";

/** A query expression whose value has type `T`. Its IR is `ir`; the type parameters are phantom. */
export interface Expr<T, S extends ExprScope = never> {
    readonly ir: Expression;
    readonly "~type": T;
    readonly "~scope": S;
}

class TypedExpr<T, S extends ExprScope> implements Expr<T, S> {
    declare readonly "~type": T;
    declare readonly "~scope": S;
    constructor(readonly ir: Expression) {}
}
const expr = <T, S extends ExprScope>(ir: Expression): Expr<T, S> => new TypedExpr<T, S>(ir);

/** An expression, or a plain value used as a literal. */
export type Operand<T, S extends ExprScope = never> = Expr<T, S> | T;
const lower = (value: unknown): Expression =>
    value instanceof TypedExpr ? value.ir : o.Expression.literal({ value });

type Nullish = null | undefined;
type Field<Obj, K extends keyof Obj> = object extends Pick<Obj, K> ? Obj[K] | undefined : Obj[K];
/** One row's properties, as expressions. */
export type Row<Obj, S extends ExprScope = "row"> = {
    readonly [K in keyof Obj & string]-?: Expr<Field<Obj, K>, S>;
};
/** A group's keys, as expressions. */
export type GroupKeys<Keys> = { readonly [K in keyof Keys & string]: Expr<Keys[K], "group"> };

const getAt = (binding: string, path: string[]): Expression =>
    o.Expression.getAt({ source: o.Expression.localReference({ name: binding }), path });
const rowOf = <Obj, S extends ExprScope>(binding: string): Row<Obj, S> =>
    new Proxy({} as Row<Obj, S>, {
        get: (_, key) => (typeof key === "string" ? expr(getAt(binding, [key])) : undefined),
    });

// Expressions.

const binary =
    (kind: "eq" | "ne" | "lt" | "lte" | "gt" | "gte") =>
    <T, S extends ExprScope = never>(
        left: Expr<T, S>,
        right: Operand<NoInfer<T> | Nullish, S>
    ): Expr<boolean, S> =>
        expr(o.Expression[kind]({ left: left.ir, right: lower(right) }));
const arithmetic =
    (kind: "add" | "subtract" | "multiply" | "divide") =>
    <S extends ExprScope = never>(
        left: Operand<number | Nullish, S>,
        right: Operand<number | Nullish, S>
    ): Expr<number | undefined, S> =>
        expr(o.Expression[kind]({ left: lower(left), right: lower(right) }));

/** Equality. A missing value is not equal to `null`: compare with `undefined` for presence. */
export const eq = binary("eq");
export const ne = binary("ne");
export const lt = binary("lt");
export const lte = binary("lte");
export const gt = binary("gt");
export const gte = binary("gte");
export const add = arithmetic("add");
export const subtract = arithmetic("subtract");
export const multiply = arithmetic("multiply");
export const divide = arithmetic("divide");
export const and = <S extends ExprScope = never>(
    ...expressions: Operand<boolean | Nullish, S>[]
): Expr<boolean, S> => expr(o.Expression.and({ expressions: expressions.map(lower) }));
export const or = <S extends ExprScope = never>(
    ...expressions: Operand<boolean | Nullish, S>[]
): Expr<boolean, S> => expr(o.Expression.or({ expressions: expressions.map(lower) }));
export const not = <S extends ExprScope = never>(
    expression: Operand<boolean | Nullish, S>
): Expr<boolean, S> => expr(o.Expression.not({ expression: lower(expression) }));
/** Whether `value` is one of `values`. */
export const inArray = <T, S extends ExprScope = never>(
    value: Expr<T, S>,
    values: Operand<readonly NoInfer<NonNullable<T>>[], S>
): Expr<boolean, S> => expr(o.Expression.in({ left: value.ir, right: lower(values) }));
/** Whether a list contains an item. */
export const contains = <T, S extends ExprScope = never>(
    list: Expr<readonly T[] | Nullish, S>,
    item: Operand<NoInfer<T>, S>
): Expr<boolean, S> => expr(o.Expression.contains({ left: list.ir, right: lower(item) }));
export const like = <S extends ExprScope = never>(
    value: Expr<string | Nullish, S>,
    pattern: Operand<string, S>
): Expr<boolean, S> => expr(o.Expression.like({ left: value.ir, right: lower(pattern) }));
export const ilike = <S extends ExprScope = never>(
    value: Expr<string | Nullish, S>,
    pattern: Operand<string, S>
): Expr<boolean, S> => expr(o.Expression.ilike({ left: value.ir, right: lower(pattern) }));
export const concat = <S extends ExprScope = never>(
    ...values: Operand<string | Nullish, S>[]
): Expr<string, S> => expr(o.Expression.concat({ expressions: values.map(lower) }));
/** The first present value. */
export const coalesce = <T, S extends ExprScope = never>(
    value: Expr<T, S>,
    ...fallbacks: Operand<NoInfer<T>, S>[]
): Expr<T, S> => expr(o.Expression.coalesce({ expressions: [value.ir, ...fallbacks.map(lower)] }));
/** Elements in a list or code units in a string. */
export const length = <S extends ExprScope = never>(
    value: Expr<string | readonly unknown[] | Nullish, S>
): Expr<number | undefined, S> => expr(o.Expression.length({ expression: value.ir }));
/** A literal value, for when a plain value would be ambiguous. */
export const literal = <const T>(value: T): Expr<T> => expr(o.Expression.literal({ value }));

/** The start of the bucket containing a timestamp or date; see the IR's `timeBucket`. */
export const timeBucket = <T extends timestamp | date | Nullish, S extends ExprScope = never>(
    value: Expr<T, S>,
    options: Omit<TimeBucketExpression, "expression">
): Expr<T, S> => expr(o.Expression.timeBucket({ expression: value.ir, ...options }));

// Aggregates: they read rows and produce a group's value.

type Where = { readonly where?: Expr<boolean, "row"> };
const filter = (options: Where | undefined) => (options?.where ? { where: options.where.ir } : {});
type CountOptions = Where & { readonly distinct?: boolean };
/** Rows (`count()`, `count({ where })`), or a value's non-null values (`count(value, { distinct })`). */
export function count(options?: Where): Expr<number, "group">;
export function count(value: Expr<unknown, "row">, options?: CountOptions): Expr<number, "group">;
export function count(value?: Expr<unknown, "row"> | Where, options?: CountOptions): Expr<number, "group"> {
    if (!(value instanceof TypedExpr))
        return expr(o.Expression.count({ ...filter(value as Where | undefined) }));
    return expr(
        o.Expression.count({
            expression: value.ir,
            ...(options?.distinct ? { distinct: true } : {}),
            ...filter(options),
        })
    );
}
const numeric =
    (kind: "sum" | "avg") =>
    (value: Expr<number | Nullish, "row">, options?: Where): Expr<number | undefined, "group"> =>
        expr(o.Expression[kind]({ expression: value.ir, ...filter(options) }));
const ordered =
    (kind: "min" | "max") =>
    <T>(value: Expr<T, "row">, options?: Where): Expr<NonNullable<T> | undefined, "group"> =>
        expr(o.Expression[kind]({ expression: value.ir, ...filter(options) }));
export const sum = numeric("sum");
export const avg = numeric("avg");
export const min = ordered("min");
export const max = ordered("max");
/** The continuous percentile: `fraction` 0.95 is p95. */
export const percentile = (
    value: Expr<number | Nullish, "row">,
    fraction: number,
    options?: Where
): Expr<number | undefined, "group"> =>
    expr(o.Expression.percentile({ expression: value.ir, fraction, ...filter(options) }));

// Queries.

/** Rows of a query: any number, at most one, or exactly one (aggregates without keys). */
export type Cardinality = "many" | "one" | "exactlyOne";
type Selection<S extends ExprScope> = Record<string, Expr<unknown, S> | TypedQuery<unknown>>;
type ResultOf<Sel> = {
    -readonly [K in keyof Sel]: Sel[K] extends Expr<infer T, ExprScope>
        ? T
        : Sel[K] extends TypedQuery<infer R>
          ? R
          : never;
};
type Rows<R, C extends Cardinality, Approximate extends boolean> = Approximate extends true
    ? C extends "many"
        ? { rows: R[]; approximate: boolean; truncated: boolean }
        : { row: C extends "one" ? R | undefined : R; approximate: boolean; truncated: boolean }
    : C extends "many"
      ? R[]
      : C extends "one"
        ? R | undefined
        : R;

type Callback<Result> = (first: never, second: never) => Result;
interface State {
    readonly objectType: string;
    readonly where: readonly Callback<Expr<boolean, "row">>[];
    readonly orderBy: readonly {
        readonly by: Callback<Expr<unknown, ExprScope>>;
        readonly direction?: "asc" | "desc";
        readonly nulls?: "first" | "last";
    }[];
    readonly limit?: number;
    readonly offset?: number;
    readonly groupBy?: Callback<Record<string, Expr<unknown, "row">>>;
    readonly approximate?: boolean;
}

/** Bindings are named by depth (`r0`, `g0`, `r1`…), so equal queries compile to equal IR. */
const compile = (state: State, select: Callback<Selection<ExprScope>>, depth: number): Query => {
    const binding = `r${depth}`;
    const groupBinding = `g${depth}`;
    const row = rowOf<unknown, "row">(binding) as never;
    const args = (state.groupBy ? [rowOf(groupBinding), row] : [row, undefined]) as [never, never];
    const where = state.where.map((predicate) => predicate(row, undefined as never).ir);
    const keys = state.groupBy ? Object.entries(state.groupBy(row, undefined as never)) : undefined;
    const page = {
        ...(state.limit !== undefined ? { limit: state.limit } : {}),
        ...(state.offset !== undefined ? { offset: state.offset } : {}),
    };
    return {
        from: { source: { objectType: state.objectType }, binding },
        ...(where.length
            ? { where: where.length === 1 ? where[0]! : o.Expression.and({ expressions: where }) }
            : {}),
        ...(keys
            ? {
                  groupBy: {
                      binding: groupBinding,
                      keys: keys.map(([name, key]) => ({ name, expression: key.ir })),
                  },
              }
            : {}),
        ...(state.approximate ? { accuracy: "approximate" as const } : {}),
        ...(state.orderBy.length
            ? {
                  orderBy: state.orderBy.map((order): QueryOrder => ({
                      expression: order.by(...args).ir,
                      ...(order.direction ? { direction: order.direction } : {}),
                      ...(order.nulls ? { nulls: order.nulls } : {}),
                  })),
              }
            : {}),
        ...(Object.keys(page).length ? { page } : {}),
        select: selections(select(...args), depth + 1),
    };
};
const selections = (selection: Selection<ExprScope>, depth: number): QuerySelection[] =>
    Object.entries(selection).map(([name, value]) => {
        if (value instanceof TypedExpr) return o.QuerySelection.field({ name, expression: value.ir });
        const query = value as unknown as Builder;
        return o.QuerySelection.sub({
            name,
            query: compile(query.state, query.selection!, depth),
            cardinality: query.cardinality === "many" ? "many" : "one",
        });
    });

/** A query with a result type: a field of `document`, or of another query's `select`. */
export interface TypedQuery<R> {
    readonly "~result": R;
    /** The query's IR, with bindings named for the top level. */
    readonly ir: Query;
}

/** A query over one object type's rows, before its result is selected. */
export interface From<Obj> {
    where(predicate: (row: Row<Obj>) => Expr<boolean, "row">): From<Obj>;
    orderBy(
        by: (row: Row<Obj>) => Expr<unknown, "row">,
        direction?: "asc" | "desc",
        nulls?: "first" | "last"
    ): From<Obj>;
    limit(limit: number): From<Obj>;
    offset(offset: number): From<Obj>;
    /** Rows, projected. Select a nested `from(...)` to read related rows. */
    select<const Sel extends Selection<"row">>(
        select: (row: Row<Obj>) => Sel
    ): Selected<ResultOf<Sel>, "many">;
    /** Groups of rows that share these keys. */
    groupBy<const Keys extends Record<string, Expr<unknown, "row">>>(
        keys: (row: Row<Obj>) => Keys
    ): Grouped<Obj, { [K in keyof Keys]: Keys[K]["~type"] }, false>;
    /** Aggregates over every matching row: one row, even when none match. */
    aggregate<const Sel extends Selection<"group">>(
        select: (row: Row<Obj>) => Sel
    ): Selected<ResultOf<Sel>, "exactlyOne">;
}

/** A grouped query, before its result is selected. */
export interface Grouped<Obj, Keys, Approximate extends boolean> {
    orderBy(
        by: (group: GroupKeys<Keys>, row: Row<Obj>) => Expr<unknown, "group">,
        direction?: "asc" | "desc",
        nulls?: "first" | "last"
    ): Grouped<Obj, Keys, Approximate>;
    limit(limit: number): Grouped<Obj, Keys, Approximate>;
    offset(offset: number): Grouped<Obj, Keys, Approximate>;
    /** Allow estimates and dropped groups; the result says whether either happened. */
    approximate(): Grouped<Obj, Keys, true>;
    /** One row per group. A row's properties are readable only inside aggregates. */
    select<const Sel extends Selection<"group">>(
        select: (group: GroupKeys<Keys>, row: Row<Obj>) => Sel
    ): Selected<ResultOf<Sel>, "many", Approximate>;
}

/** A query whose result is selected. */
export interface Selected<R, C extends Cardinality, Approximate extends boolean = false> extends TypedQuery<
    Rows<R, C, Approximate>
> {
    /** At most one row: the first. */
    first(): Selected<R, C extends "many" ? "one" : C, Approximate>;
}

class Builder {
    declare readonly "~result": unknown;
    constructor(
        readonly state: State,
        readonly selection?: Callback<Selection<ExprScope>>,
        readonly cardinality: Cardinality = "many"
    ) {}
    private with(change: Partial<State>): Builder {
        return new Builder({ ...this.state, ...change }, this.selection, this.cardinality);
    }
    where(predicate: State["where"][number]) {
        return this.with({ where: [...this.state.where, predicate] });
    }
    orderBy(by: State["orderBy"][number]["by"], direction?: "asc" | "desc", nulls?: "first" | "last") {
        return this.with({
            orderBy: [
                ...this.state.orderBy,
                { by, ...(direction ? { direction } : {}), ...(nulls ? { nulls } : {}) },
            ],
        });
    }
    limit(limit: number) {
        return this.with({ limit });
    }
    offset(offset: number) {
        return this.with({ offset });
    }
    groupBy(keys: NonNullable<State["groupBy"]>) {
        return this.with({ groupBy: keys });
    }
    approximate() {
        return this.with({ approximate: true });
    }
    select(selection: Callback<Selection<ExprScope>>) {
        return new Builder(this.state, selection, "many");
    }
    aggregate(selection: (row: never) => Selection<"group">) {
        return new Builder(
            { ...this.state, groupBy: () => ({}) },
            (_group, row) => selection(row),
            "exactlyOne"
        );
    }
    first() {
        return new Builder(
            { ...this.state, limit: 1 },
            this.selection,
            this.cardinality === "many" ? "one" : this.cardinality
        );
    }
    get ir(): Query {
        return compile(this.state, this.selection ?? (() => ({})), 0);
    }
}

/** A query document with a result type. `LiveOntology.query` resolves to `R`. */
export interface TypedQueryDocument<R> {
    readonly "~result": R;
    readonly ir: QueryDocument;
}
class TypedDocument<R> implements TypedQueryDocument<R> {
    declare readonly "~result": R;
    constructor(readonly ir: QueryDocument) {}
}
/** Whether a value is a typed document rather than a plain `QueryDocument` (which has `select`). */
export const isTypedQueryDocument = (value: unknown): value is TypedQueryDocument<unknown> =>
    value instanceof TypedDocument ||
    (typeof value === "object" && value !== null && "ir" in value && !("select" in value));

const expressions = {
    eq,
    ne,
    lt,
    lte,
    gt,
    gte,
    add,
    subtract,
    multiply,
    divide,
    and,
    or,
    not,
    inArray,
    contains,
    like,
    ilike,
    concat,
    coalesce,
    length,
    literal,
    timeBucket,
    count,
    sum,
    avg,
    min,
    max,
    percentile,
};

/** The typed builder for one ontology: rows are typed by `Ontology`'s object types. */
export interface QueryBuilder<Ontology extends OntologyDefinition> extends Readonly<typeof expressions> {
    from<const Name extends keyof Ontology["objectTypes"] & string>(
        objectType: Name
    ): From<Ontology["objectTypes"][Name]>;
    /** Named queries, run together. */
    document<const Queries extends Record<string, TypedQuery<unknown>>>(
        queries: Queries
    ): TypedQueryDocument<{ -readonly [K in keyof Queries]: Queries[K]["~result"] }>;
}

/**
 * A typed query builder. It produces the same IR as the low-level builders, so documents stay
 * inspectable and portable:
 *
 * ```ts
 * const q = queryBuilder<TrackerOntology>();
 * const stats = await ontology.query(
 *     q.document({
 *         byStatus: q
 *             .from("Task")
 *             .groupBy((task) => ({ status: task.status }))
 *             .orderBy(() => q.count(), "desc")
 *             .select((group) => ({ status: group.status, count: q.count() })),
 *     })
 * );
 * // stats: { byStatus: { status: string | undefined; count: number }[] }
 * ```
 */
export function queryBuilder<Ontology extends OntologyDefinition>(): QueryBuilder<Ontology> {
    return {
        ...expressions,
        from: (objectType) => new Builder({ objectType, where: [], orderBy: [] }) as never,
        document: (queries) =>
            new TypedDocument({ select: selections(queries as Selection<ExprScope>, 0) }) as never,
    };
}
