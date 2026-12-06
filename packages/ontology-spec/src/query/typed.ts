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
export declare const exprInputType: unique symbol;
export declare const queryResult: unique symbol;
export declare const queryInputType: unique symbol;
export declare const rowOf: unique symbol;

/**
 * A query expression whose value has type `T`. `I` is the inputs it reads, as a union of
 * `{ name: value }` objects, so a query knows which inputs it needs and of what types.
 */
export interface Expr<T, S extends ExprScope = never, I = never> {
    readonly [exprIr]: Expression;
    readonly [exprType]?: [T];
    readonly [exprScope]?: [S];
    readonly [exprInputType]?: [I];
}
/** The inputs an expression reads; none for a plain value. */
type InputsOf<V> = V extends { readonly [exprIr]: Expression; readonly [exprInputType]?: [infer I] }
    ? I
    : never;
/** An expression's scope; none for a plain value. */
type ScopeOf<V> = V extends {
    readonly [exprIr]: Expression;
    readonly [exprScope]?: [infer S extends ExprScope];
}
    ? S
    : never;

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
const expr = <T, S extends ExprScope, I>(ir: Expression, ...parts: unknown[]): Expr<T, S, I> =>
    new TypedExpr(ir, inputsOf(...parts)) as never;

/** An expression, or a plain value used as a literal. */
export type Operand<T, S extends ExprScope = never, I = never> = Expr<T, S, I> | T;
/** An operand of any scope, reading any inputs. Results combine its scope and inputs. */
type AnyOperand<T> = Operand<T, ExprScope, unknown>;
const lower = (value: unknown): Expression =>
    isExpr(value) ? value[exprIr] : o.Expression.literal({ value });
const irOf = (value: Expr<unknown, ExprScope, unknown>): Expression => value[exprIr];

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
    <T, S extends ExprScope = never, I = never, const R extends AnyOperand<NoInfer<T> | Nullish> = never>(
        left: Expr<T, S, I>,
        right: R
    ): Expr<boolean, S | ScopeOf<R>, I | InputsOf<R>> =>
        expr(o.Expression[kind]({ left: irOf(left), right: lower(right) }), left, right);
const arithmetic =
    (kind: "add" | "subtract" | "multiply" | "divide") =>
    <const L extends AnyOperand<number | Nullish>, const R extends AnyOperand<number | Nullish>>(
        left: L,
        right: R
    ): Expr<number | undefined, ScopeOf<L> | ScopeOf<R>, InputsOf<L> | InputsOf<R>> =>
        expr(o.Expression[kind]({ left: lower(left), right: lower(right) }), left, right);
const variadic =
    (kind: "and" | "or") =>
    <const E extends readonly AnyOperand<boolean | Nullish>[]>(
        ...expressions: E
    ): Expr<boolean, ScopeOf<E[number]>, InputsOf<E[number]>> =>
        expr(o.Expression[kind]({ expressions: expressions.map(lower) }), ...expressions);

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
export const and = variadic("and");
export const or = variadic("or");
export const not = <const E extends AnyOperand<boolean | Nullish>>(
    expression: E
): Expr<boolean, ScopeOf<E>, InputsOf<E>> =>
    expr(o.Expression.not({ expression: lower(expression) }), expression);
/** Whether `value` is one of `values`. */
export const inArray = <
    T,
    S extends ExprScope = never,
    I = never,
    const R extends AnyOperand<readonly NoInfer<NonNullable<T>>[]> = never,
>(
    value: Expr<T, S, I>,
    values: R
): Expr<boolean, S | ScopeOf<R>, I | InputsOf<R>> =>
    expr(o.Expression.in({ left: irOf(value), right: lower(values) }), value, values);
/** Whether a list contains an item. */
export const contains = <
    T,
    S extends ExprScope = never,
    I = never,
    const R extends AnyOperand<NoInfer<T>> = never,
>(
    list: Expr<readonly T[] | Nullish, S, I>,
    item: R
): Expr<boolean, S | ScopeOf<R>, I | InputsOf<R>> =>
    expr(o.Expression.contains({ left: irOf(list), right: lower(item) }), list, item);
const pattern =
    (kind: "like" | "ilike") =>
    <S extends ExprScope = never, I = never, const R extends AnyOperand<string> = never>(
        value: Expr<string | Nullish, S, I>,
        pattern: R
    ): Expr<boolean, S | ScopeOf<R>, I | InputsOf<R>> =>
        expr(o.Expression[kind]({ left: irOf(value), right: lower(pattern) }), value, pattern);
export const like = pattern("like");
export const ilike = pattern("ilike");
export const concat = <const E extends readonly AnyOperand<string | Nullish>[]>(
    ...values: E
): Expr<string, ScopeOf<E[number]>, InputsOf<E[number]>> =>
    expr(o.Expression.concat({ expressions: values.map(lower) }), ...values);
/** The first present value. */
export const coalesce = <
    T,
    S extends ExprScope = never,
    I = never,
    const E extends readonly AnyOperand<NoInfer<T>>[] = [],
>(
    value: Expr<T, S, I>,
    ...fallbacks: E
): Expr<T, S | ScopeOf<E[number]>, I | InputsOf<E[number]>> =>
    expr(o.Expression.coalesce({ expressions: [irOf(value), ...fallbacks.map(lower)] }), value, ...fallbacks);
/** Elements in a list or code units in a string. */
export const length = <S extends ExprScope = never, I = never>(
    value: Expr<string | readonly unknown[] | Nullish, S, I>
): Expr<number | undefined, S, I> => expr(o.Expression.length({ expression: irOf(value) }), value);
/** A literal value, for when a plain value would be ambiguous. */
export const literal = <const T>(value: T): Expr<T> => expr(o.Expression.literal({ value }));
/**
 * A value supplied when the query runs: `ontology.query(query, { inputs: { projectId } })`. The
 * query stays the same document for every value, so it can be cached, pooled and compared. Its
 * type requires the value. Declared with `query<O>().inputs({...})`.
 */
const input = <const Name extends string, const Type extends ConstTypeDef>(
    name: Name,
    type: Type
): Expr<InferType<MutableDeep<Type>>, never, { readonly [K in Name]: InferType<MutableDeep<Type>> }> =>
    new TypedExpr(
        o.Expression.inputReference({ name }),
        new Map([[name, { name, displayName: name, type: type as FieldDef["type"] }]])
    ) as never;

type InputValue<Type> = InferType<MutableDeep<Type>>;
/** Declared inputs as references, readable in any query built from their `from`. */
type InputRefs<Types> = {
    readonly [K in keyof Types & string]: Expr<
        InputValue<Types[K]>,
        never,
        { readonly [Name in K]: InputValue<Types[K]> }
    >;
};
/** Declared inputs' values: a query requires them all, whether or not it reads them. */
type DeclaredInputs<Types> = { readonly [K in keyof Types & string]: InputValue<Types[K]> };

/** The start of the bucket containing a timestamp or date; see the IR's `timeBucket`. */
export const timeBucket = <T extends timestamp | date | Nullish, S extends ExprScope = never, I = never>(
    value: Expr<T, S, I>,
    options: Omit<TimeBucketExpression, "expression">
): Expr<T, S, I> => expr(o.Expression.timeBucket({ expression: irOf(value), ...options }), value);

type ElementOf<L> =
    L extends Expr<infer List, ExprScope, unknown>
        ? NonNullable<List> extends readonly (infer E)[]
            ? E
            : never
        : never;
type MissingOf<L> = L extends Expr<infer List, ExprScope, unknown> ? Extract<List, Nullish> : never;
/**
 * Each element of a list, transformed. The key names the element, as `from` names a row:
 * `map({ label: issue.labels }, ({ label }) => concat("#", label))`.
 */
export const map = <
    const Source extends Record<string, Expr<readonly unknown[] | Nullish, ExprScope, unknown>>,
    T,
    S extends ExprScope = never,
    I = never,
>(
    source: Source,
    body: (refs: { readonly [K in keyof Source]: Ref<ElementOf<Source[K]>, ScopeOf<Source[K]>> }) => Expr<
        T,
        S,
        I
    >
): Expr<
    T[] | MissingOf<Source[keyof Source]>,
    S | ScopeOf<Source[keyof Source]>,
    I | InputsOf<Source[keyof Source]>
> => {
    const [binding, list] = single(source, "map");
    const value = body({ [binding]: refOf(local(binding)) } as never);
    return expr(o.Expression.map({ source: irOf(list), binding, body: irOf(value) }), list, value);
};

// Aggregates: they read rows and produce a group's value.

/** A filter on the rows one aggregate reads: SQL's `FILTER (WHERE …)`. */
type RowFilter = Expr<boolean, "row", unknown>;
type Where<W extends RowFilter> = { readonly where?: W };
const filter = (options: Where<RowFilter> | undefined) =>
    options?.where ? { where: irOf(options.where) } : {};
/** Rows (`count()`, `count({ where })`), or a value's non-null values (`count(value, { distinct })`). */
export function count<const W extends RowFilter = never>(
    options?: Where<W>
): Expr<number, "group", InputsOf<W>>;
export function count<V extends Expr<unknown, "row", unknown>, const W extends RowFilter = never>(
    value: V,
    options?: Where<W> & { readonly distinct?: boolean }
): Expr<number, "group", InputsOf<V> | InputsOf<W>>;
export function count(
    value?: Expr<unknown, "row", unknown> | Where<RowFilter>,
    options?: Where<RowFilter> & { readonly distinct?: boolean }
): Expr<number, "group", unknown> {
    if (!isExpr(value)) {
        const rows = value as Where<RowFilter> | undefined;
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
    <V extends Expr<number | Nullish, "row", unknown>, const W extends RowFilter = never>(
        value: V,
        options?: Where<W>
    ): Expr<number | undefined, "group", InputsOf<V> | InputsOf<W>> =>
        expr(o.Expression[kind]({ expression: irOf(value), ...filter(options) }), value, options?.where);
const ordered =
    (kind: "min" | "max") =>
    <T, I = never, const W extends RowFilter = never>(
        value: Expr<T, "row", I>,
        options?: Where<W>
    ): Expr<NonNullable<T> | undefined, "group", I | InputsOf<W>> =>
        expr(o.Expression[kind]({ expression: irOf(value), ...filter(options) }), value, options?.where);
export const sum = numeric("sum");
export const avg = numeric("avg");
export const min = ordered("min");
export const max = ordered("max");
/** The continuous percentile: `fraction` 0.95 is p95. */
export const percentile = <
    V extends Expr<number | Nullish, "row", unknown>,
    const W extends RowFilter = never,
>(
    value: V,
    fraction: number,
    options?: Where<W>
): Expr<number | undefined, "group", InputsOf<V> | InputsOf<W>> =>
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
/**
 * A query whose result has type `R` and that reads the inputs `I`. Run it with
 * `ontology.query`, or select it in another query.
 */
export interface TypedQuery<R, I = never> {
    readonly [queryResult]?: [R];
    readonly [queryInputType]?: [I];
}
/** Any typed query, whatever its result and inputs. */
export type AnyTypedQuery = TypedQuery<unknown, unknown>;
type SelectionValue<S extends ExprScope> =
    | Expr<unknown, S, unknown>
    | AnyTypedQuery
    | { readonly [key: string]: Expr<unknown, S, unknown> | { readonly [key: string]: unknown } };
type Selection<S extends ExprScope> = Record<string, SelectionValue<S>>;
type ResultOf<Sel> = {
    -readonly [K in keyof Sel]: Sel[K] extends Expr<infer T, ExprScope, unknown>
        ? T
        : Sel[K] extends TypedQuery<infer R, unknown>
          ? R
          : ResultOf<Sel[K]>;
};
/** The inputs a selection reads, from its expressions and its nested queries. */
type SelectionInputs<Sel> = {
    [K in keyof Sel]-?: Sel[K] extends Expr<unknown, ExprScope, unknown>
        ? InputsOf<Sel[K]>
        : Sel[K] extends TypedQuery<unknown, infer I>
          ? I
          : SelectionInputs<Sel[K]>;
}[keyof Sel];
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
    : Q extends TypedQuery<infer R, unknown>
      ? R
      : { -readonly [K in keyof Q]: QueryResult<Q[K]> };
type InputUnion<Q> = Q extends (...args: never[]) => infer Returned
    ? InputUnion<Returned>
    : Q extends TypedQuery<unknown, infer I>
      ? I
      : { [K in keyof Q]-?: InputUnion<Q[K]> }[keyof Q];
type Intersection<U> = (U extends unknown ? (value: U) => void : never) extends (value: infer I) => void
    ? I
    : never;
/**
 * The inputs a query, or a record of queries, needs when it runs: `{ projectId: string }`.
 * `never` when it reads none.
 */
export type QueryInputs<Q> = [InputUnion<Q>] extends [never]
    ? never
    : { -readonly [K in keyof Intersection<InputUnion<Q>>]: Intersection<InputUnion<Q>>[K] };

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
    readonly inputs: Readonly<Record<string, ConstTypeDef>>;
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
    for (const [name, type] of Object.entries(state.inputs)) use(input(name, type));
    const rows = { [alias]: refOf(local(alias)) } as never;
    const refs = (group ? { [alias]: refOf(local(alias)), [group]: refOf(local(group)) } : rows) as never;
    const where = state.where.map((predicate) => irOf(use(predicate(rows))));
    const keys =
        state.groupBy &&
        Object.entries(state.groupBy.keys(rows)).map(([name, key]) => ({
            name,
            expression: irOf(use(key)),
        }));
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

/** A query over one object type's rows, before its result is selected. `I` is the inputs it needs. */
export interface From<O extends OntologyDefinition, A extends string, N extends string, I = never> {
    where<const P extends Expr<boolean | Nullish, "row", unknown>>(
        predicate: (refs: RowRefs<O, A, N>) => P
    ): From<O, A, N, I | InputsOf<P>>;
    orderBy<const B extends Expr<unknown, "row", unknown>>(
        by: (refs: RowRefs<O, A, N>) => B,
        direction?: "asc" | "desc",
        nulls?: "first" | "last"
    ): From<O, A, N, I | InputsOf<B>>;
    limit(limit: number): From<O, A, N, I>;
    offset(offset: number): From<O, A, N, I>;
    /** Rows, projected. Select a nested query to read related rows, or an object for a struct. */
    select<const Sel extends Selection<"row">>(
        select: (refs: RowRefs<O, A, N>) => Sel
    ): Selected<ResultOf<Sel>, "many", false, I | SelectionInputs<Sel>>;
    /** Groups of rows that share these keys. `select` and `orderBy` read them as `group`, or as `as`. */
    groupBy<
        const Keys extends Record<string, Expr<unknown, "row", unknown>>,
        const G extends string = "group",
    >(
        keys: (refs: RowRefs<O, A, N>) => Keys,
        options?: { readonly as?: G }
    ): Grouped<
        O,
        A,
        N,
        { [K in keyof Keys]: Keys[K] extends Expr<infer T, "row", unknown> ? T : never },
        G,
        false,
        I | InputsOf<Keys[keyof Keys]>
    >;
    /** Aggregates over every matching row: one row, even when none match. */
    aggregate<const Sel extends Selection<"group">>(
        select: (refs: RowRefs<O, A, N>) => Sel
    ): Selected<ResultOf<Sel>, "exactlyOne", false, I | SelectionInputs<Sel>>;
}

/** A grouped query, before its result is selected. Rows are readable only inside aggregates. */
export interface Grouped<
    O extends OntologyDefinition,
    A extends string,
    N extends string,
    Keys,
    G extends string,
    Approximate extends boolean,
    I = never,
> {
    orderBy<const B extends Expr<unknown, "group", unknown>>(
        by: (refs: GroupRefs<O, A, N, G, Keys>) => B,
        direction?: "asc" | "desc",
        nulls?: "first" | "last"
    ): Grouped<O, A, N, Keys, G, Approximate, I | InputsOf<B>>;
    limit(limit: number): Grouped<O, A, N, Keys, G, Approximate, I>;
    offset(offset: number): Grouped<O, A, N, Keys, G, Approximate, I>;
    /** Allow estimates and dropped groups; the result says whether either happened. */
    approximate(): Grouped<O, A, N, Keys, G, true, I>;
    /** One row per group. */
    select<const Sel extends Selection<"group">>(
        select: (refs: GroupRefs<O, A, N, G, Keys>) => Sel
    ): Selected<ResultOf<Sel>, "many", Approximate, I | SelectionInputs<Sel>>;
}

/** A query whose result is selected. */
export interface Selected<
    R,
    C extends Cardinality,
    Approximate extends boolean = false,
    I = never,
> extends TypedQuery<Rows<R, C, Approximate>, I> {
    /** At most one row: the first. */
    first(): Selected<R, C extends "many" ? "one" : C, Approximate, I>;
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
export const isTypedQuery = (value: unknown): value is AnyTypedQuery | Record<string, AnyTypedQuery> =>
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
    query: AnyTypedQuery | Readonly<Record<string, AnyTypedQuery>>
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

/** The keys a type spells out, without its index signature: the generated context is `{ userId: string } & Record<string, unknown>`. */
type KnownKeys<T> = keyof { [K in keyof T as string extends K ? never : number extends K ? never : K]: T[K] };
/** The session's context, as references. It is constant within a query, so it fits any scope. */
export type ContextRefs<O extends OntologyDefinition> = {
    readonly [K in KnownKeys<NonNullable<O["context"]>> & string]-?: Ref<
        Field<NonNullable<O["context"]>, K>,
        never
    >;
};

/** Starts queries over one ontology's object types. Queries from its `from` require `I`. */
export interface QueryStart<O extends OntologyDefinition, I = never> {
    /**
     * The context the server binds to the session, such as the signed-in user:
     * `where(({ issue }) => eq(issue.assignee, context.userId))`. Unlike an input, the caller
     * doesn't supply it, so queries don't require it.
     */
    readonly context: ContextRefs<O>;
    /**
     * Rows of one object type, or rows reached by a link. The key names the row in every callback
     * and in the IR: `from({ issue: "Issue" }).where(({ issue }) => eq(issue.status, "Open"))`.
     */
    readonly from: <
        const Sources extends Record<string, (keyof O["objectTypes"] & string) | Related<string>>,
    >(
        sources: Sources
    ) => From<O, keyof Sources & string, SourceName<O, Sources[keyof Sources]>, I>;
}

/** Queries whose inputs are declared up front, as the document declares them. */
export interface QueryStartWithInputs<O extends OntologyDefinition, Types> extends QueryStart<
    O,
    DeclaredInputs<Types>
> {
    /** The declared inputs, to read anywhere in a query: `eq(issue.projectId, inputs.projectId)`. */
    readonly inputs: InputRefs<Types>;
}

/** The start of typed queries: without inputs, or with `inputs` declared for every query from it. */
export interface Queries<O extends OntologyDefinition> extends QueryStart<O> {
    /**
     * Declares inputs: values supplied when a query runs. Every query from the returned `from`
     * requires them all, whether or not it reads them, and its document lists them:
     *
     * ```ts
     * const { from, inputs } = query<TrackerOntology>().inputs({ projectId: o.string({}) });
     * const tasks = from({ task: "Task" })
     *     .where(({ task }) => eq(task.projectId, inputs.projectId))
     *     .select(({ task }) => ({ id: task.id }));
     * await ontology.query(tasks, { inputs: { projectId } });
     * ```
     */
    inputs<const Types extends Record<string, ConstTypeDef>>(types: Types): QueryStartWithInputs<O, Types>;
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
export function query<O extends OntologyDefinition>(): Queries<O> {
    const context = new Proxy({} as ContextRefs<O>, {
        get: (_, key) =>
            typeof key === "string" ? refOf(o.Expression.contextReference({ name: key })) : undefined,
    });
    const from =
        (inputs: State["inputs"]): QueryStart<O, unknown>["from"] =>
        (sources) => {
            const [alias, source] = single(sources as Record<string, string | Related<string>>, "from");
            return new Builder({
                alias,
                source: typeof source === "string" ? { objectType: source } : { related: source.related },
                where: [],
                orderBy: [],
                inputs,
            }) as never;
        };
    return {
        context,
        from: from({}) as never,
        inputs: (types) => ({
            context,
            from: from(types) as never,
            inputs: Object.fromEntries(
                Object.entries(types).map(([name, type]) => [name, input(name, type)])
            ) as never,
        }),
    };
}
