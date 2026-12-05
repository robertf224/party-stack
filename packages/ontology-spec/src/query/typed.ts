import { o } from "../ir/generated/builders.js";
import type { ConstTypeDef, InferType, MutableDeep } from "../infer.js";
import type {
    Expression,
    FieldDef,
    Query,
    QueryDocument,
    QueryOrder,
    QuerySelection,
    QuerySource,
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

/** Where a typed expression keeps its IR. A symbol, so it never hides a property of that name. */
export const exprIr: unique symbol = Symbol("party-stack.query.ir");
const exprInputs: unique symbol = Symbol("party-stack.query.inputs");
/** Phantom keys: they exist only in types. */
export declare const exprType: unique symbol;
export declare const exprScope: unique symbol;
export declare const queryResult: unique symbol;
export declare const rowOf: unique symbol;

/** A query expression whose value has type `T`. */
export interface Expr<T, S extends ExprScope = never> {
    readonly [exprIr]: Expression;
    readonly [exprType]?: [T];
    readonly [exprScope]?: [S];
}

type Inputs = ReadonlyMap<string, FieldDef>;
class TypedExpr {
    readonly [exprIr]: Expression;
    readonly [exprInputs]: Inputs;
    constructor(ir: Expression, inputs: Inputs) {
        this[exprIr] = ir;
        this[exprInputs] = inputs;
    }
}
const isExpr = (value: unknown): value is TypedExpr => value instanceof TypedExpr;
const mergeInput = (inputs: Map<string, FieldDef>, name: string, definition: FieldDef) => {
    const existing = inputs.get(name);
    if (existing && JSON.stringify(existing) !== JSON.stringify(definition))
        throw new Error(`Input ${JSON.stringify(name)} is declared with two different types.`);
    inputs.set(name, definition);
};
/** Inputs declared by any of these parts, by name. */
const inputsOf = (...parts: unknown[]): Map<string, FieldDef> => {
    const merged = new Map<string, FieldDef>();
    for (const part of parts)
        for (const [name, definition] of isExpr(part) ? part[exprInputs] : [])
            mergeInput(merged, name, definition);
    return merged;
};
/** An expression built from parts: it carries every input they declare. */
const expr = <T, S extends ExprScope>(ir: Expression, ...parts: unknown[]): Expr<T, S> =>
    new TypedExpr(ir, inputsOf(...parts)) as never;

/** An expression, or a plain value used as a literal. */
export type Operand<T, S extends ExprScope = never> = Expr<T, S> | T;
const lower = (value: unknown): Expression =>
    isExpr(value) ? value[exprIr] : o.Expression.literal({ value });
const irOf = (value: Expr<unknown, ExprScope>): Expression => value[exprIr];

// References: a row, a group's keys, a list element, or one of their struct fields.

type Nullish = null | undefined;
type Leaf = string | number | boolean | bigint | timestamp | date | readonly unknown[];
type Field<Obj, K extends keyof Obj> = object extends Pick<Obj, K> ? Obj[K] | undefined : Obj[K];
/** A struct field of `T`, missing when `T` is. */
type FieldOf<T, K extends keyof NonNullable<T>> = Field<NonNullable<T>, K> | Extract<T, Nullish>;
type Fields<T, S extends ExprScope> = [NonNullable<T>] extends [never]
    ? unknown
    : [NonNullable<T>] extends [Leaf]
      ? unknown
      : NonNullable<T> extends object
        ? { readonly [K in keyof NonNullable<T> & string]-?: Ref<FieldOf<T, K>, S> }
        : unknown;
/** A value, readable as an expression, whose struct fields are references too: `facility.address.city`. */
export type Ref<T, S extends ExprScope = "row"> = Expr<T, S> & Fields<T, S>;
/** One object type's row. It also records the type, so `related` can follow its links. */
export type RowRef<O extends OntologyDefinition, N extends string, S extends ExprScope = "row"> = Ref<
    O["objectTypes"][N],
    S
> & { readonly [rowOf]?: { readonly ontology: O; readonly objectType: N } };

/**
 * A reference: any property read returns a reference one level deeper. Symbols reach the
 * expression underneath, so object properties never clash with it.
 */
const refOf = (ir: Expression): never =>
    new Proxy(new TypedExpr(ir, new Map()), {
        get: (target, key) =>
            typeof key === "string"
                ? refOf(
                      ir.kind === "getAt"
                          ? o.Expression.getAt({ ...ir.value, path: [...ir.value.path, key] })
                          : o.Expression.getAt({ source: ir, path: [key] })
                  )
                : Reflect.get(target, key),
    }) as never;
const local = (name: string) => o.Expression.localReference({ name });
const single = <V>(record: Record<string, V>, where: string): [string, V] => {
    const entries = Object.entries(record);
    if (entries.length !== 1) throw new Error(`${where} takes one named source, like { issue: "Issue" }.`);
    return entries[0]!;
};

// Expressions.

const binary =
    (kind: "eq" | "ne" | "lt" | "lte" | "gt" | "gte") =>
    <T, S extends ExprScope = never>(
        left: Expr<T, S>,
        right: Operand<NoInfer<T> | Nullish, S>
    ): Expr<boolean, S> =>
        expr(o.Expression[kind]({ left: irOf(left), right: lower(right) }), left, right);
const arithmetic =
    (kind: "add" | "subtract" | "multiply" | "divide") =>
    <S extends ExprScope = never>(
        left: Operand<number | Nullish, S>,
        right: Operand<number | Nullish, S>
    ): Expr<number | undefined, S> =>
        expr(o.Expression[kind]({ left: lower(left), right: lower(right) }), left, right);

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
): Expr<boolean, S> => expr(o.Expression.and({ expressions: expressions.map(lower) }), ...expressions);
export const or = <S extends ExprScope = never>(
    ...expressions: Operand<boolean | Nullish, S>[]
): Expr<boolean, S> => expr(o.Expression.or({ expressions: expressions.map(lower) }), ...expressions);
export const not = <S extends ExprScope = never>(
    expression: Operand<boolean | Nullish, S>
): Expr<boolean, S> => expr(o.Expression.not({ expression: lower(expression) }), expression);
/** Whether `value` is one of `values`. */
export const inArray = <T, S extends ExprScope = never>(
    value: Expr<T, S>,
    values: Operand<readonly NoInfer<NonNullable<T>>[], S>
): Expr<boolean, S> => expr(o.Expression.in({ left: irOf(value), right: lower(values) }), value, values);
/** Whether a list contains an item. */
export const contains = <T, S extends ExprScope = never>(
    list: Expr<readonly T[] | Nullish, S>,
    item: Operand<NoInfer<T>, S>
): Expr<boolean, S> => expr(o.Expression.contains({ left: irOf(list), right: lower(item) }), list, item);
export const like = <S extends ExprScope = never>(
    value: Expr<string | Nullish, S>,
    pattern: Operand<string, S>
): Expr<boolean, S> => expr(o.Expression.like({ left: irOf(value), right: lower(pattern) }), value, pattern);
export const ilike = <S extends ExprScope = never>(
    value: Expr<string | Nullish, S>,
    pattern: Operand<string, S>
): Expr<boolean, S> => expr(o.Expression.ilike({ left: irOf(value), right: lower(pattern) }), value, pattern);
export const concat = <S extends ExprScope = never>(
    ...values: Operand<string | Nullish, S>[]
): Expr<string, S> => expr(o.Expression.concat({ expressions: values.map(lower) }), ...values);
/** The first present value. */
export const coalesce = <T, S extends ExprScope = never>(
    value: Expr<T, S>,
    ...fallbacks: Operand<NoInfer<T>, S>[]
): Expr<T, S> =>
    expr(o.Expression.coalesce({ expressions: [irOf(value), ...fallbacks.map(lower)] }), value, ...fallbacks);
/** Elements in a list or code units in a string. */
export const length = <S extends ExprScope = never>(
    value: Expr<string | readonly unknown[] | Nullish, S>
): Expr<number | undefined, S> => expr(o.Expression.length({ expression: irOf(value) }), value);
/** A literal value, for when a plain value would be ambiguous. */
export const literal = <const T>(value: T): Expr<T> => expr(o.Expression.literal({ value }));
/**
 * A value supplied when the query runs: `ontology.query(query, { inputs: { projectId } })`. The
 * query stays the same document for every value, so it can be cached, pooled and compared.
 */
export const input = <const Type extends ConstTypeDef>(
    name: string,
    type: Type
): Expr<InferType<MutableDeep<Type>>> =>
    new TypedExpr(
        o.Expression.inputReference({ name }),
        new Map([[name, { name, displayName: name, type: type as FieldDef["type"] }]])
    ) as never;

/** The start of the bucket containing a timestamp or date; see the IR's `timeBucket`. */
export const timeBucket = <T extends timestamp | date | Nullish, S extends ExprScope = never>(
    value: Expr<T, S>,
    options: Omit<TimeBucketExpression, "expression">
): Expr<T, S> => expr(o.Expression.timeBucket({ expression: irOf(value), ...options }), value);

type ElementOf<L> =
    L extends Expr<infer List, ExprScope>
        ? NonNullable<List> extends readonly (infer E)[]
            ? E
            : never
        : never;
type ScopeOf<L> = L extends Expr<unknown, infer S> ? S : never;
type MissingOf<L> = L extends Expr<infer List, ExprScope> ? Extract<List, Nullish> : never;
/**
 * Each element of a list, transformed. The key names the element, as `from` names a row:
 * `map({ label: issue.labels }, ({ label }) => concat("#", label))`.
 */
export const map = <
    const Source extends Record<string, Expr<readonly unknown[] | Nullish, ExprScope>>,
    T,
    S extends ExprScope = never,
>(
    source: Source,
    body: (refs: { readonly [K in keyof Source]: Ref<ElementOf<Source[K]>, ScopeOf<Source[K]>> }) => Expr<
        T,
        S
    >
): Expr<T[] | MissingOf<Source[keyof Source]>, S | ScopeOf<Source[keyof Source]>> => {
    const [binding, list] = single(source, "map");
    const value = body({ [binding]: refOf(local(binding)) } as never);
    return expr(o.Expression.map({ source: irOf(list), binding, body: irOf(value) }), list, value);
};

// Aggregates: they read rows and produce a group's value.

type Where = { readonly where?: Expr<boolean, "row"> };
const filter = (options: Where | undefined) => (options?.where ? { where: irOf(options.where) } : {});
type CountOptions = Where & { readonly distinct?: boolean };
/** Rows (`count()`, `count({ where })`), or a value's non-null values (`count(value, { distinct })`). */
export function count(options?: Where): Expr<number, "group">;
export function count(value: Expr<unknown, "row">, options?: CountOptions): Expr<number, "group">;
export function count(value?: Expr<unknown, "row"> | Where, options?: CountOptions): Expr<number, "group"> {
    if (!isExpr(value)) {
        const rows = value as Where | undefined;
        return expr(o.Expression.count({ ...filter(rows) }), rows?.where);
    }
    return expr(
        o.Expression.count({
            expression: value[exprIr],
            ...(options?.distinct ? { distinct: true } : {}),
            ...filter(options),
        }),
        value,
        options?.where
    );
}
const numeric =
    (kind: "sum" | "avg") =>
    (value: Expr<number | Nullish, "row">, options?: Where): Expr<number | undefined, "group"> =>
        expr(o.Expression[kind]({ expression: irOf(value), ...filter(options) }), value, options?.where);
const ordered =
    (kind: "min" | "max") =>
    <T>(value: Expr<T, "row">, options?: Where): Expr<NonNullable<T> | undefined, "group"> =>
        expr(o.Expression[kind]({ expression: irOf(value), ...filter(options) }), value, options?.where);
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
    expr(
        o.Expression.percentile({ expression: irOf(value), fraction, ...filter(options) }),
        value,
        options?.where
    );

// Sources.

/** Rows reached from a row by following one of its type's links. Use it as a `from` source. */
export interface Related<N extends string> {
    readonly related: QuerySource["related"] & {};
    readonly "~objectType"?: N;
}
type LinksOf<R> = R extends {
    readonly [rowOf]?: { readonly ontology: infer O; readonly objectType: infer N };
}
    ? O extends { links?: infer L }
        ? N extends keyof NonNullable<L>
            ? NonNullable<L>[N]
            : never
        : never
    : never;
/**
 * The rows `row` links to by `link`: `from({ project: related(issue, "project") })`. Use
 * `first()` for a link that reaches at most one row.
 */
export const related = <R extends { readonly [rowOf]?: unknown }, const L extends keyof LinksOf<R> & string>(
    row: R,
    link: L
): Related<LinksOf<R>[L] extends { objectType: infer N extends string } ? N : never> => {
    if (!isExpr(row) || row[exprIr].kind !== "localReference")
        throw new Error('related() follows a link from a query\'s row, like related(issue, "project").');
    return { related: { source: row[exprIr], link } };
};

// Queries.

/** Rows of a query: any number, at most one, or exactly one (aggregates without keys). */
export type Cardinality = "many" | "one" | "exactlyOne";
/** A query whose result has type `R`. Run it with `ontology.query`, or select it in another query. */
export interface TypedQuery<R> {
    readonly [queryResult]?: [R];
}
type SelectionValue<S extends ExprScope> =
    | Expr<unknown, S>
    | TypedQuery<unknown>
    | { readonly [key: string]: Expr<unknown, S> | { readonly [key: string]: unknown } };
type Selection<S extends ExprScope> = Record<string, SelectionValue<S>>;
type ResultOf<Sel> = {
    -readonly [K in keyof Sel]: Sel[K] extends Expr<infer T, ExprScope>
        ? T
        : Sel[K] extends TypedQuery<infer R>
          ? R
          : ResultOf<Sel[K]>;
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

/** The result of a query, of a record of queries run together, or of a function returning either. */
export type QueryResult<Q> = Q extends (...args: never[]) => infer Returned
    ? QueryResult<Returned>
    : Q extends TypedQuery<infer R>
      ? R
      : { -readonly [K in keyof Q]: QueryResult<Q[K]> };

type Callback<Result> = (refs: never) => Result;
interface State {
    readonly alias: string;
    readonly source: QuerySource;
    readonly where: readonly Callback<Expr<boolean, "row">>[];
    readonly orderBy: readonly {
        readonly by: Callback<Expr<unknown, ExprScope>>;
        readonly direction?: "asc" | "desc";
        readonly nulls?: "first" | "last";
    }[];
    readonly limit?: number;
    readonly offset?: number;
    readonly groupBy?: { readonly keys: Callback<Record<string, Expr<unknown, "row">>>; readonly as: string };
    readonly approximate?: boolean;
}
interface Compiled {
    readonly query: Query;
    readonly inputs: Map<string, FieldDef>;
}

const compile = (
    state: State,
    select: Callback<Selection<ExprScope>>,
    scope: ReadonlySet<string>
): Compiled => {
    const { alias } = state;
    const group = state.groupBy?.as;
    if (group === alias) throw new Error(`The group and its rows are both named ${JSON.stringify(alias)}.`);
    for (const name of group ? [alias, group] : [alias])
        if (scope.has(name))
            throw new Error(`The name ${JSON.stringify(name)} is already used by an enclosing query.`);
    const inputs = new Map<string, FieldDef>();
    const use = <V>(value: V): V => {
        for (const [name, definition] of inputsOf(value)) mergeInput(inputs, name, definition);
        return value;
    };
    const rows = { [alias]: refOf(local(alias)) } as never;
    const refs = (group ? { [alias]: refOf(local(alias)), [group]: refOf(local(group)) } : rows) as never;
    const where = state.where.map((predicate) => irOf(use(predicate(rows))));
    const keys =
        state.groupBy &&
        Object.entries(state.groupBy.keys(rows)).map(([name, key]) => ({ name, expression: irOf(use(key)) }));
    const orderBy = state.orderBy.map((order): QueryOrder => ({
        expression: irOf(use(order.by(refs))),
        ...(order.direction ? { direction: order.direction } : {}),
        ...(order.nulls ? { nulls: order.nulls } : {}),
    }));
    const page = {
        ...(state.limit !== undefined ? { limit: state.limit } : {}),
        ...(state.offset !== undefined ? { offset: state.offset } : {}),
    };
    const select$ = selections(select(refs), new Set([...scope, alias, ...(group ? [group] : [])]), inputs);
    return {
        query: {
            from: { source: state.source, binding: alias },
            ...(where.length
                ? { where: where.length === 1 ? where[0]! : o.Expression.and({ expressions: where }) }
                : {}),
            ...(keys && group ? { groupBy: { binding: group, keys } } : {}),
            ...(state.approximate ? { accuracy: "approximate" as const } : {}),
            ...(orderBy.length ? { orderBy } : {}),
            ...(Object.keys(page).length ? { page } : {}),
            select: select$,
        },
        inputs,
    };
};
/** A plain object in a selection is a struct of its values. */
const struct = (value: Record<string, unknown>, inputs: Map<string, FieldDef>): Expression =>
    o.Expression.struct({
        fields: Object.entries(value).map(([name, field]) => {
            if (field instanceof Builder)
                throw new Error("A struct field cannot be a query; select the query itself.");
            if (!isExpr(field)) return { name, value: struct(field as Record<string, unknown>, inputs) };
            for (const [input, definition] of field[exprInputs]) mergeInput(inputs, input, definition);
            return { name, value: field[exprIr] };
        }),
    });
const selections = (
    selection: Record<string, unknown>,
    scope: ReadonlySet<string>,
    inputs: Map<string, FieldDef>
): QuerySelection[] =>
    Object.entries(selection).map(([name, value]) => {
        if (value instanceof Builder) {
            const compiled = value.compile(scope);
            for (const [input, definition] of compiled.inputs) mergeInput(inputs, input, definition);
            return o.QuerySelection.sub({
                name,
                query: compiled.query,
                cardinality: value.cardinality === "many" ? "many" : "one",
            });
        }
        if (!isExpr(value))
            return o.QuerySelection.field({
                name,
                expression: struct(value as Record<string, unknown>, inputs),
            });
        for (const [input, definition] of value[exprInputs]) mergeInput(inputs, input, definition);
        return o.QuerySelection.field({ name, expression: value[exprIr] });
    });

/** A query's row reference, named by its alias. */
type RowRefs<O extends OntologyDefinition, A extends string, N extends string> = {
    readonly [K in A]: RowRef<O, N>;
};
type GroupRefs<
    O extends OntologyDefinition,
    A extends string,
    N extends string,
    G extends string,
    Keys,
> = RowRefs<O, A, N> & {
    readonly [K in G]: { readonly [Key in keyof Keys & string]: Ref<Keys[Key], "group"> };
};

/** A query over one object type's rows, before its result is selected. */
export interface From<O extends OntologyDefinition, A extends string, N extends string> {
    where(predicate: (refs: RowRefs<O, A, N>) => Expr<boolean | Nullish, "row">): From<O, A, N>;
    orderBy(
        by: (refs: RowRefs<O, A, N>) => Expr<unknown, "row">,
        direction?: "asc" | "desc",
        nulls?: "first" | "last"
    ): From<O, A, N>;
    limit(limit: number): From<O, A, N>;
    offset(offset: number): From<O, A, N>;
    /** Rows, projected. Select a nested query to read related rows, or an object for a struct. */
    select<const Sel extends Selection<"row">>(
        select: (refs: RowRefs<O, A, N>) => Sel
    ): Selected<ResultOf<Sel>, "many">;
    /** Groups of rows that share these keys. `select` and `orderBy` read them as `group`, or as `as`. */
    groupBy<const Keys extends Record<string, Expr<unknown, "row">>, const G extends string = "group">(
        keys: (refs: RowRefs<O, A, N>) => Keys,
        options?: { readonly as?: G }
    ): Grouped<O, A, N, { [K in keyof Keys]: Keys[K] extends Expr<infer T, "row"> ? T : never }, G, false>;
    /** Aggregates over every matching row: one row, even when none match. */
    aggregate<const Sel extends Selection<"group">>(
        select: (refs: RowRefs<O, A, N>) => Sel
    ): Selected<ResultOf<Sel>, "exactlyOne">;
}

/** A grouped query, before its result is selected. Rows are readable only inside aggregates. */
export interface Grouped<
    O extends OntologyDefinition,
    A extends string,
    N extends string,
    Keys,
    G extends string,
    Approximate extends boolean,
> {
    orderBy(
        by: (refs: GroupRefs<O, A, N, G, Keys>) => Expr<unknown, "group">,
        direction?: "asc" | "desc",
        nulls?: "first" | "last"
    ): Grouped<O, A, N, Keys, G, Approximate>;
    limit(limit: number): Grouped<O, A, N, Keys, G, Approximate>;
    offset(offset: number): Grouped<O, A, N, Keys, G, Approximate>;
    /** Allow estimates and dropped groups; the result says whether either happened. */
    approximate(): Grouped<O, A, N, Keys, G, true>;
    /** One row per group. */
    select<const Sel extends Selection<"group">>(
        select: (refs: GroupRefs<O, A, N, G, Keys>) => Sel
    ): Selected<ResultOf<Sel>, "many", Approximate>;
}

/** A query whose result is selected. */
export interface Selected<R, C extends Cardinality, Approximate extends boolean = false> extends TypedQuery<
    Rows<R, C, Approximate>
> {
    /** At most one row: the first. */
    first(): Selected<R, C extends "many" ? "one" : C, Approximate>;
    /** The query's IR. */
    readonly ir: Query;
}

class Builder {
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
    groupBy(keys: NonNullable<State["groupBy"]>["keys"], options?: { readonly as?: string }) {
        return this.with({ groupBy: { keys, as: options?.as ?? "group" } });
    }
    approximate() {
        return this.with({ approximate: true });
    }
    select(selection: Callback<Selection<ExprScope>>) {
        return new Builder(this.state, selection, "many");
    }
    aggregate(selection: Callback<Selection<"group">>) {
        return new Builder(
            { ...this.state, groupBy: { keys: () => ({}), as: `${this.state.alias}Group` } },
            selection,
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
    compile(scope: ReadonlySet<string> = new Set()): Compiled {
        return compile(this.state, this.selection ?? (() => ({})), scope);
    }
    get ir(): Query {
        return this.compile().query;
    }
}

/** Whether a value is a typed query, or a record of them, rather than a plain `QueryDocument`. */
export const isTypedQuery = (
    value: unknown
): value is TypedQuery<unknown> | Record<string, TypedQuery<unknown>> =>
    value instanceof Builder ||
    (typeof value === "object" &&
        value !== null &&
        Object.values(value).length > 0 &&
        Object.values(value).every((query) => query instanceof Builder));

/** The document a single query runs as: its rows are the document's `result`. */
const resultName = "result";
/**
 * The document a typed query, or a record of them, runs as, with every input it declares.
 * `unwrap` turns the document's result into the query's.
 */
export const compileQuery = (
    query: TypedQuery<unknown> | Record<string, TypedQuery<unknown>>
): { readonly document: QueryDocument; readonly unwrap: (result: Record<string, unknown>) => unknown } => {
    const single = query instanceof Builder;
    const inputs = new Map<string, FieldDef>();
    const select = selections(
        (single ? { [resultName]: query } : query) as Record<string, unknown>,
        new Set(),
        inputs
    );
    return {
        document: { ...(inputs.size ? { inputs: [...inputs.values()] } : {}), select },
        unwrap: single ? (result) => result[resultName] : (result) => result,
    };
};

type SourceName<O extends OntologyDefinition, Src> = Src extends keyof O["objectTypes"] & string
    ? Src
    : Src extends Related<infer N>
      ? N & keyof O["objectTypes"] & string
      : never;

/** Starts queries over one ontology's object types. */
export interface QueryStart<O extends OntologyDefinition> {
    /**
     * Rows of one object type, or rows reached by a link. The key names the row in every callback
     * and in the IR: `from({ issue: "Issue" }).where(({ issue }) => eq(issue.status, "Open"))`.
     */
    from<const Sources extends Record<string, (keyof O["objectTypes"] & string) | Related<string>>>(
        sources: Sources
    ): From<O, keyof Sources & string, SourceName<O, Sources[keyof Sources]>>;
}

/**
 * Typed queries over an ontology. They compile to the same IR as the low-level builders in
 * `query/ir`, with bindings named by their aliases.
 *
 * ```ts
 * const { from } = query<TrackerOntology>();
 * const byStatus = from({ task: "Task" })
 *     .groupBy(({ task }) => ({ status: task.status }))
 *     .orderBy(() => count(), "desc")
 *     .select(({ group }) => ({ status: group.status, count: count() }));
 * const rows = await ontology.query(byStatus);
 * // rows: { status: string | undefined; count: number }[]
 * ```
 */
export function query<O extends OntologyDefinition>(): QueryStart<O> {
    return {
        from: (sources) => {
            const [alias, source] = single(sources as Record<string, string | Related<string>>, "from");
            return new Builder({
                alias,
                source: typeof source === "string" ? { objectType: source } : { related: source.related },
                where: [],
                orderBy: [],
            }) as never;
        },
    };
}
