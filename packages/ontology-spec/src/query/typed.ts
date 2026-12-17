import { o } from "../ir/generated/builders.js";
import { analyzeQueryDocument } from "./validate.js";
import type { ConstTypeDef, InferType, MutableDeep } from "../infer.js";
import type {
    Expression,
    FieldDef,
    OntologyIR,
    Query,
    QueryDocument,
    QueryOrder,
    QuerySelection,
    QuerySource,
    TimeBucketExpression,
    TypeDef,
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
/**
 * Whether `value` matches `pattern`: `%` matches any run of characters and `_` exactly one. A
 * backslash makes the character after it literal (`\%`, `\_`, `\\`); `escapeLike(text)`
 * matches `text` as typed. `ilike` compares lowercased.
 */
export const like = pattern("like");
/** `like`, comparing lowercased. */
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
type ValueOf<V> = V extends Expr<infer T, ExprScope, unknown> ? T : V;
type CaseBranch = { readonly when: AnyOperand<boolean | Nullish>; readonly then: unknown };
type CaseElse = { readonly else: unknown };
type CaseArgs = readonly CaseBranch[] | readonly [...CaseBranch[], CaseElse];
type CaseValue<A> = A extends readonly [...infer B extends readonly CaseBranch[], infer E extends CaseElse]
    ? ValueOf<B[number]["then"]> | ValueOf<E["else"]>
    : A extends readonly CaseBranch[]
      ? ValueOf<A[number]["then"]> | undefined
      : never;
type CaseOperands<P> = P extends CaseBranch ? P["when"] | P["then"] : P extends CaseElse ? P["else"] : never;
/** Splits case arguments into their branches and the trailing `{ else }`, checking the order. */
const caseArgs = <B extends { readonly when: unknown }, E extends { readonly else: unknown }>(
    args: readonly (B | E)[],
    name: string
): { readonly branches: readonly B[]; readonly otherwise?: E } => {
    const last = args.at(-1);
    const otherwise = last !== undefined && !("when" in last) ? (last as E) : undefined;
    const branches = (otherwise ? args.slice(0, -1) : args) as readonly B[];
    if (!branches.length) throw new Error(`${name} takes at least one { when, then } branch.`);
    if (branches.some((branch) => !("when" in branch)))
        throw new Error(`${name}'s { else } comes after every branch.`);
    return otherwise ? { branches, otherwise } : { branches };
};
/**
 * SQL's `CASE WHEN`: the value of the first branch whose `when` holds, or `else` (`undefined`
 * without one):
 *
 * ```ts
 * caseWhen(
 *     { when: lt(task.estimate, 3), then: "small" },
 *     { when: lt(task.estimate, 8), then: "medium" },
 *     { else: "large" },
 * ) // "small" | "medium" | "large"
 * ```
 */
export const caseWhen = <const A extends CaseArgs>(
    ...args: A
): Expr<CaseValue<A>, ScopeOf<CaseOperands<A[number]>>, InputsOf<CaseOperands<A[number]>>> => {
    const { branches, otherwise } = caseArgs<CaseBranch, CaseElse>(args, "caseWhen");
    return expr(
        o.Expression.case({
            branches: branches.map((branch) => ({
                condition: lower(branch.when),
                result: lower(branch.then),
            })),
            else: lower(otherwise?.else),
        }),
        ...branches.flatMap((branch) => [branch.when, branch.then]),
        otherwise?.else
    );
};
/** A literal value, for when a plain value would be ambiguous. */
export const literal = <const T>(value: T): Expr<T> => expr(o.Expression.literal({ value }));
/**
 * A value supplied when the query runs: `ontology.query(query, { inputs: { projectId } })`. The
 * query stays the same document for every value, so it can be cached, pooled and compared. Its
 * type requires the value. Declared with `query({ inputs })`.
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
export const timeBucket = <
    T extends timestamp | date | Nullish,
    S extends ExprScope = never,
    I = never,
    const Z extends AnyOperand<string> = never,
    const R extends AnyOperand<timestamp | date> = never,
>(
    value: Expr<T, S, I>,
    options: {
        readonly unit: TimeBucketExpression["unit"];
        readonly step?: number;
        /** Calendar units (day and longer) start at midnight here: an IANA name, such as an input. */
        readonly timeZone?: Z;
        /** Where fixed units count from. */
        readonly origin?: R;
    }
): Expr<T, S | ScopeOf<Z> | ScopeOf<R>, I | InputsOf<Z> | InputsOf<R>> =>
    expr(
        o.Expression.timeBucket({
            expression: irOf(value),
            unit: options.unit,
            ...(options.step !== undefined ? { step: options.step } : {}),
            ...(options.timeZone !== undefined ? { timeZone: lower(options.timeZone) } : {}),
            ...(options.origin !== undefined ? { origin: lower(options.origin) } : {}),
        }),
        value,
        options.timeZone,
        options.origin
    );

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

type Scalar = string | number | boolean;
/**
 * A distinct key's value in a result. An absent value and `null` are one missing value,
 * `undefined`. A key whose type isn't known, from an ontology typed only at runtime, can be any
 * scalar.
 */
type DistinctValue<T> = unknown extends T
    ? Scalar | undefined
    : Exclude<T, null> | (null extends T ? undefined : never);
/**
 * The distinct values of one key, in order: `from(...).distinct(key).limit(n)`. It resolves to an
 * array of values on its own, in a record of queries, and selected in another query. A source that
 * can't group exactly fails the read instead of returning some of them.
 */
export interface DistinctQuery<V = Scalar | undefined, I = never> extends TypedQuery<V[], I> {
    /**
     * At most `limit` distinct values, counting absent and `null` as one. Ask for one more than you
     * show to learn whether there are more.
     */
    limit(limit: number): DistinctQuery<V, I>;
    /** The query's IR: a grouped query. */
    readonly ir: Query;
}

/** A plain value in a selection: a literal. Other plain objects are structs. */
type Plain = string | number | boolean | null | timestamp | date;
const isPlain = (value: unknown): boolean => {
    if (typeof value !== "object" || value === null) return true;
    const tag = Reflect.get(value, Symbol.toStringTag) as unknown;
    return tag === "Temporal.Instant" || tag === "Temporal.PlainDate";
};
type SelectionValue<S extends ExprScope> =
    | Expr<unknown, S, unknown>
    | AnyTypedQuery
    | Plain
    | undefined
    | { readonly [key: string]: Expr<unknown, S, unknown> | Plain | { readonly [key: string]: unknown } };
interface Selection<S extends ExprScope> {
    readonly [key: string]: SelectionValue<S>;
}
type Simplify<T> = { [K in keyof T]: T[K] } & {};
/** One selected value's result. Distributes over a union, so a bad selection can't recurse into the IR. */
type ValueResult<V> =
    V extends Expr<infer T, ExprScope, unknown>
        ? T
        : V extends TypedQuery<infer R, unknown>
          ? R
          : V extends Plain | undefined
            ? V
            : ResultOf<V>;
type ValueInputs<V> =
    V extends Expr<unknown, ExprScope, unknown>
        ? InputsOf<V>
        : V extends TypedQuery<unknown, infer I>
          ? I
          : V extends Plain | undefined
            ? never
            : SelectionInputs<V>;
type ValueScope<V> =
    V extends Expr<unknown, ExprScope, unknown>
        ? ScopeOf<V>
        : V extends AnyTypedQuery | Plain | undefined
          ? never
          : SelectionScope<V>;
/** A selection's result. A selection with `selectCase` spreads is a union: one object per arm. */
type ResultOf<Sel> = Sel extends unknown ? { -readonly [K in keyof Sel]: ValueResult<Sel[K]> } : never;
/** The inputs a selection reads, from its expressions and its nested queries. */
type SelectionInputs<Sel> = Sel extends unknown
    ? { [K in keyof Sel]-?: ValueInputs<Sel[K]> }[keyof Sel]
    : never;
/** The scopes a selection's expressions need; nested queries have their own. */
type SelectionScope<Sel> = Sel extends unknown
    ? { [K in keyof Sel]-?: ValueScope<Sel[K]> }[keyof Sel]
    : never;

/** A `selectCase` at runtime: held under its own key, which no type mentions. */
class SelectCase {
    constructor(
        readonly branches: readonly (readonly [unknown, Record<string, unknown>])[],
        readonly otherwise?: Record<string, unknown>
    ) {}
}
let selectCases = 0;
type SelectBranch = { readonly when: AnyOperand<boolean | Nullish>; readonly then: Selection<ExprScope> };
type SelectElse = { readonly else: Selection<ExprScope> };
type SelectArgs = readonly SelectBranch[] | readonly [...SelectBranch[], SelectElse];
type ArmOf<P> = P extends SelectBranch ? P["then"] : P extends SelectElse ? P["else"] : never;
type KeysOf<U> = U extends unknown ? keyof U : never;
/** Each arm also lists the other arms' fields as absent, so `row.votes` reads without a check. */
type Exclusive<U, K extends PropertyKey = KeysOf<U>> = U extends unknown
    ? Simplify<U & { readonly [P in Exclude<K, keyof U>]?: undefined }>
    : never;
/** An arm's values, also reading what the conditions read, so the selection carries it. */
type Conditioned<Sel, S extends ExprScope, I> = { [K in keyof Sel]: ConditionedValue<Sel[K], S, I> };
type ConditionedValue<V, S extends ExprScope, I> = V extends Expr<unknown, ExprScope, unknown> | Plain
    ? Expr<ValueOf<V>, ScopeOf<V> | S, InputsOf<V> | I>
    : V extends TypedQuery<infer R, infer QI>
      ? TypedQuery<R, QI | I>
      : V extends undefined
        ? V
        : Conditioned<V, S, I>;
type SelectArms<A extends readonly unknown[], S extends ExprScope, I> =
    Exclusive<
        A extends readonly [...SelectBranch[], SelectElse] ? ArmOf<A[number]> : ArmOf<A[number]> | {}
    > extends infer Arm
        ? Arm extends unknown
            ? Conditioned<Arm, S, I>
            : never
        : never;
type SelectOperands<P> = P extends SelectBranch ? P["when"] : never;
/**
 * Fields included by the first branch whose `when` holds, or by `else`; spread it into a
 * selection. Branches can select nested queries, which then run only when their branch holds.
 * A plain discriminant in each branch narrows the row, like a GraphQL union's `__typename`. Each
 * spread is its own case, so a selection can spread several:
 *
 * ```ts
 * .select(({ item }) => ({
 *     id: item.id,
 *     ...selectCase(
 *         { when: eq(item.kind, "Bug"), then: { kind: "bug", severity: item.severity } },
 *         { when: eq(item.kind, "Feature"), then: { kind: "feature", votes: item.votes } },
 *     ),
 * }))
 * // { id; kind: "bug"; severity; votes?: undefined } | { id; kind: "feature"; votes; severity?: undefined } | …
 * ```
 *
 * Its type is the arms' fields, as a union, so spreads combine like any object spread. At runtime
 * it is one hidden key, as TanStack DB spreads a row.
 */
export const selectCase = <const A extends SelectArgs>(
    ...args: A
): SelectArms<A, ScopeOf<SelectOperands<A[number]>>, InputsOf<SelectOperands<A[number]>>> => {
    const { branches, otherwise } = caseArgs<SelectBranch, SelectElse>(args, "selectCase");
    return {
        [`~selectCase${++selectCases}`]: new SelectCase(
            branches.map((branch) => [branch.when, branch.then] as const),
            otherwise?.else
        ),
    } as never;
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
type ResultTypes = WeakMap<Expression, TypeDef>;
type Projector = (value: unknown, types?: ResultTypes) => unknown;
type Projectors = Map<string, { name: string; optional: boolean; project: Projector }>;

interface State {
    /** Set by `distinct`: its groups become values, at most `limit` of them. */
    readonly distinct?: { readonly limit?: number };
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
    readonly groupBy?: { readonly keys: Callback<Record<string, Expr<unknown, "row">>> };
    readonly approximate?: boolean;
    readonly inputs: Readonly<Record<string, ConstTypeDef>>;
}
interface Compiled {
    readonly projectors: Projectors;
    readonly query: Query;
    readonly inputs: Map<string, FieldDef>;
}

const compile = (
    state: State,
    select: Callback<Selection<ExprScope>>,
    scope: ReadonlySet<string>
): Compiled => {
    const { alias } = state;
    // The IR binds a group by name; typed queries read its keys by their own names instead.
    const group = state.groupBy ? `${alias}Group` : undefined;
    for (const name of group ? [alias, group] : [alias])
        if (scope.has(name))
            throw new Error(`The name ${JSON.stringify(name)} is already used by an enclosing query.`);
    const inputs = new Map<string, FieldDef>();
    const use = <V>(value: V): V => {
        for (const [name, definition] of inputsOf(value)) mergeInput(inputs, name, definition);
        return value;
    };
    const env = {
        $inputs: Object.fromEntries(
            Object.entries(state.inputs).map(([name, type]) => [name, use(input(name, type))])
        ),
        $context: contextRefs,
    };
    const rows = { ...env, [alias]: refOf(local(alias)) } as never;
    const where = state.where.map((predicate) => irOf(use(predicate(rows))));
    const keys =
        state.groupBy &&
        Object.entries(state.groupBy.keys(rows)).map(([name, key]) => ({
            name,
            expression: irOf(use(key)),
        }));
    for (const key of keys ?? [])
        if (key.name === alias)
            throw new Error(`The key ${JSON.stringify(alias)} takes the name of the rows it groups.`);
        else if (reserved.has(key.name)) throw new Error(`A key can't be named ${JSON.stringify(key.name)}.`);
    const refs = (
        group
            ? {
                  ...Object.fromEntries(
                      (keys ?? []).map(({ name }) => [
                          name,
                          refOf(o.Expression.getAt({ source: local(group), path: [name] })),
                      ])
                  ),
                  ...env,
                  [alias]: refOf(local(alias)),
              }
            : rows
    ) as never;
    const orderBy = state.orderBy.map((order): QueryOrder => ({
        expression: irOf(use(order.by(refs))),
        ...(order.direction ? { direction: order.direction } : {}),
        ...(order.nulls ? { nulls: order.nulls } : {}),
    }));
    const page = {
        ...(state.limit !== undefined ? { limit: state.limit } : {}),
        ...(state.offset !== undefined ? { offset: state.offset } : {}),
    };
    const projectors: Projectors = new Map();
    const select$ = selections(
        select(refs),
        new Set([...scope, alias, ...(group ? [group] : [])]),
        inputs,
        projectors
    );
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
        projectors,
    };
};
/** A plain object in a selection is a struct of its values. */
const struct = (value: Record<string, unknown>, inputs: Map<string, FieldDef>): Expression => {
    return o.Expression.struct({
        fields: Object.entries(value).map(([name, field]) => {
            if (field instanceof Builder)
                throw new Error("A struct field cannot be a query; select the query itself.");
            if (field instanceof SelectCase)
                throw new Error("selectCase goes in a query's selection, not in a struct.");
            if (isPlain(field)) return { name, value: o.Expression.literal({ value: field }) };
            if (!isExpr(field)) return { name, value: struct(field as Record<string, unknown>, inputs) };
            for (const [input, definition] of field[exprInputs]) mergeInput(inputs, input, definition);
            return { name, value: field[exprIr] };
        }),
    });
};
// Keep result projections local to the compiler. The wire document is an
// ordinary grouped query, including for nested and batched selections.
function projectRecord(projectors: Projectors, row: unknown, types?: ResultTypes) {
    if (!isRecord(row)) throw new TypeError("Expected a query result row.");
    const result = { ...row };
    for (const [key, { name, optional, project }] of projectors) {
        if (!Object.hasOwn(result, key)) {
            if (optional) continue;
            throw new TypeError("Missing a required query selection.");
        }
        result[name] = project(result[key], types);
        if (key !== name) delete result[key];
    }
    return result;
}

// A source groups an absent value apart from null, which are one missing value here. So a distinct
// query reads one group past its limit: `limit + 1` groups always hold `limit` values when there are
// that many.
const distinctLookahead = 1;
const isRecord = (value: unknown): value is Record<string, unknown> => {
    if (typeof value !== "object" || value === null) return false;
    const prototype = Object.getPrototypeOf(value) as unknown;
    return prototype === Object.prototype || prototype === null;
};
const isScalar = (value: unknown): value is Scalar =>
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value));
/** A distinct query's groups as values. Fails on anything else rather than reading it as a missing value. */
function projectDistinct(key: Expression, limit = Number.POSITIVE_INFINITY) {
    return (groups: unknown, types?: ResultTypes): (Scalar | undefined)[] => {
        const declared = types?.get(key);
        let type = declared;
        while (type?.kind === "optional") type = type.value.type;
        const kind = type?.kind;
        const expected =
            kind === "string" || kind === "boolean"
                ? kind
                : kind === "integer" || kind === "double" || kind === "float"
                  ? "number"
                  : undefined;
        if (!Array.isArray(groups)) throw new TypeError("Expected distinct values as a list of groups.");
        const values: (Scalar | undefined)[] = [];
        const present = new Set<Scalar>();
        let missing = false;
        for (const group of groups) {
            // A transport can drop an absent value's field, leaving an empty group.
            const value = isRecord(group) ? group.value : undefined;
            if (
                !isRecord(group) ||
                Object.keys(group).some((key) => key !== "value") ||
                !(value == null || isScalar(value))
            )
                throw new TypeError(
                    "Expected each distinct value as a group of one string, number or boolean."
                );
            // A missing required column is a malformed group. A computed expression
            // or a path through an optional struct may be absent even for a required leaf.
            if (
                expected &&
                (value == null
                    ? declared?.kind !== "optional" && key.kind === "getAt" && key.value.path.length === 1
                    : typeof value !== expected)
            )
                throw new TypeError("The distinct value does not match its declared property type.");
            if (value == null) {
                if (!missing) values.push(undefined);
                missing = true;
            } else if (present.has(value)) throw new TypeError("Expected each distinct value in one group.");
            else {
                present.add(value);
                values.push(value);
            }
        }
        return values.slice(0, limit);
    };
}

// Mutually exclusive arms can use the same name with different result shapes.
// Give projected fields in those arms private, collision-free wire names.
function selectionNames(selection: Record<string, unknown>, names = new Set<string>()) {
    for (const [name, value] of Object.entries(selection)) {
        if (value instanceof SelectCase) {
            for (const [, arm] of value.branches) selectionNames(arm, names);
            if (value.otherwise) selectionNames(value.otherwise, names);
        } else names.add(name);
    }
    return names;
}

const selections = (
    selection: Record<string, unknown>,
    scope: ReadonlySet<string>,
    inputs: Map<string, FieldDef>,
    projectors: Projectors,
    conditionalNames?: ReadonlySet<string>
): QuerySelection[] =>
    Object.entries(selection).map(([name, value]) => {
        if (value instanceof Builder) {
            const compiled = value.compile(scope);
            let transform: Projector | undefined;
            if (value.state.distinct)
                transform = projectDistinct(
                    compiled.query.groupBy!.keys[0]!.expression,
                    value.state.distinct.limit
                );
            else if (compiled.projectors.size) {
                transform = (raw, types) => {
                    const row = (item: unknown) => projectRecord(compiled.projectors, item, types);
                    const many = value.cardinality === "many";
                    const project = many
                        ? (items: unknown) => (items as unknown[]).map(row)
                        : (item: unknown) =>
                              item === undefined && value.cardinality === "one" ? undefined : row(item);
                    if (!value.state.approximate) return project(raw);
                    const field = many ? "rows" : "row";
                    const wrapper = raw as Record<string, unknown>;
                    return { ...wrapper, [field]: project(wrapper[field]) };
                };
            }
            let key = name;
            if (transform) {
                if (conditionalNames) {
                    let index = projectors.size;
                    do key = `~project${index++}`;
                    while (conditionalNames.has(key) || projectors.has(key));
                }
                // Only an unselected case arm or an empty first() can disappear in transit.
                // A list is present even when it has no values.
                const optional =
                    !!conditionalNames || (value.cardinality === "one" && !value.state.approximate);
                projectors.set(key, { name, optional, project: transform });
            }
            for (const [input, definition] of compiled.inputs) mergeInput(inputs, input, definition);
            return o.QuerySelection.sub({
                name: key,
                query: compiled.query,
                cardinality: value.cardinality === "many" ? "many" : "one",
            });
        }
        if (value instanceof SelectCase) {
            const names = conditionalNames ?? selectionNames(selection);
            return o.QuerySelection.selectCase({
                branches: value.branches.map(([condition, select]) => {
                    for (const [input, definition] of inputsOf(condition))
                        mergeInput(inputs, input, definition);
                    return {
                        condition: lower(condition),
                        select: selections(select, scope, inputs, projectors, names),
                    };
                }),
                ...(value.otherwise
                    ? { else: selections(value.otherwise, scope, inputs, projectors, names) }
                    : {}),
            });
        }
        if (isPlain(value))
            return o.QuerySelection.field({ name, expression: o.Expression.literal({ value }) });
        if (!isExpr(value))
            return o.QuerySelection.field({
                name,
                expression: struct(value as Record<string, unknown>, inputs),
            });
        for (const [input, definition] of value[exprInputs]) mergeInput(inputs, input, definition);
        return o.QuerySelection.field({ name, expression: value[exprIr] });
    });

/**
 * What every callback reads next to its rows: the declared inputs and the session's context. The
 * `$` marks them as the query's, not rows, so no row or key name clashes with them.
 */
export interface QueryEnv<O extends OntologyDefinition, Types = Readonly<Record<never, never>>> {
    /** The inputs declared with `query({ inputs })`: values supplied when the query runs. */
    readonly $inputs: InputRefs<Types>;
    /**
     * The context the server binds to the session, such as the signed-in user. Unlike an input,
     * the caller doesn't supply it, so queries don't require it.
     */
    readonly $context: ContextRefs<O>;
}
/** Names callbacks read besides rows and keys: no row or key can take them. */
type Reserved = keyof QueryEnv<OntologyDefinition>;
/** A query's row reference, named by its alias, with the inputs and context. */
type RowRefs<O extends OntologyDefinition, A extends string, N extends string, E> = {
    readonly [K in A]: RowRef<O, N>;
} & E;
/** A grouped query's rows, and its keys by name. */
type GroupRefs<O extends OntologyDefinition, A extends string, N extends string, Keys, E> = RowRefs<
    O,
    A,
    N,
    E
> & {
    readonly [Key in keyof Keys & string]: Ref<Keys[Key], "group">;
};

/**
 * A query over one object type's rows, before its result is selected. `I` is the inputs it needs
 * and `E` what its callbacks read besides the rows. Run as is, it returns whole objects; pins
 * retain them.
 */
export interface From<
    O extends OntologyDefinition,
    A extends string,
    N extends string,
    I = never,
    E = QueryEnv<O>,
> extends TypedQuery<Rows<O["objectTypes"][N], "many", false>, I> {
    /** At most one whole object: the first. */
    first(): Selected<O["objectTypes"][N], "one", false, I>;
    where<const P extends Expr<boolean | Nullish, "row", unknown>>(
        predicate: (refs: RowRefs<O, A, N, E>) => P
    ): From<O, A, N, I | InputsOf<P>, E>;
    orderBy<const B extends Expr<unknown, "row", unknown>>(
        by: (refs: RowRefs<O, A, N, E>) => B,
        direction?: "asc" | "desc",
        nulls?: "first" | "last"
    ): From<O, A, N, I | InputsOf<B>, E>;
    limit(limit: number): From<O, A, N, I, E>;
    offset(offset: number): From<O, A, N, I, E>;
    /** Rows, projected. Select a nested query to read related rows, or an object for a struct. */
    select<const Sel extends Selection<"row">>(
        select: (refs: RowRefs<O, A, N, E>) => Sel
    ): Selected<ResultOf<Sel>, "many", false, I | SelectionInputs<Sel>>;
    /**
     * Groups of rows that share these keys. `select` and `orderBy` read each key by its name, next
     * to the rows: `.groupBy(({ task }) => ({ status: task.status })).select(({ status }) => …)`.
     * A key can't take the rows' name, `$inputs` or `$context`.
     */
    groupBy<
        const Keys extends Record<string, Expr<unknown, "row", unknown>> & {
            readonly [K in A | Reserved]?: never;
        },
    >(
        keys: (refs: RowRefs<O, A, N, E>) => Keys
    ): Grouped<
        O,
        A,
        N,
        { [K in keyof Keys]: Keys[K] extends Expr<infer T, "row", unknown> ? T : never },
        false,
        I | InputsOf<Keys[keyof Keys]>,
        E
    >;
    /** Aggregates over every matching row: one row, even when none match. */
    aggregate<const Sel extends Selection<"group">>(
        select: (refs: RowRefs<O, A, N, E>) => Sel
    ): Selected<ResultOf<Sel>, "exactlyOne", false, I | SelectionInputs<Sel>>;
}

/**
 * A query over rows that are not ordered, limited or offset yet, so it can still end in distinct
 * values, which have their own order and limit.
 */
export interface UnorderedFrom<
    O extends OntologyDefinition,
    A extends string,
    N extends string,
    I = never,
    E = QueryEnv<O>,
> extends From<O, A, N, I, E> {
    where<const P extends Expr<boolean | Nullish, "row", unknown>>(
        predicate: (refs: RowRefs<O, A, N, E>) => P
    ): UnorderedFrom<O, A, N, I | InputsOf<P>, E>;
    /**
     * The distinct values of a string, number or boolean key among the matching rows, like SQL's
     * `SELECT DISTINCT`: `.distinct(({ task }) => task.status).limit(50)`. Values are ascending, with
     * the missing value last, unless the options say otherwise. It groups exactly, as `groupBy` does.
     */
    distinct<
        const K extends Expr<
            string extends keyof O["objectTypes"][N] ? unknown : Scalar | Nullish,
            "row",
            unknown
        >,
    >(
        key: (refs: RowRefs<O, A, N, E>) => K,
        options?: { readonly direction?: "asc" | "desc"; readonly nulls?: "first" | "last" }
    ): DistinctQuery<DistinctValue<ValueOf<K>>, I | InputsOf<K>>;
}

/** A grouped query, before its result is selected. Rows are readable only inside aggregates. */
export interface Grouped<
    O extends OntologyDefinition,
    A extends string,
    N extends string,
    Keys,
    Approximate extends boolean,
    I = never,
    E = QueryEnv<O>,
> {
    orderBy<const B extends Expr<unknown, "group", unknown>>(
        by: (refs: GroupRefs<O, A, N, Keys, E>) => B,
        direction?: "asc" | "desc",
        nulls?: "first" | "last"
    ): Grouped<O, A, N, Keys, Approximate, I | InputsOf<B>, E>;
    limit(limit: number): Grouped<O, A, N, Keys, Approximate, I, E>;
    offset(offset: number): Grouped<O, A, N, Keys, Approximate, I, E>;
    /** Allow estimates and dropped groups; the result says whether either happened. */
    approximate(): Grouped<O, A, N, Keys, true, I, E>;
    /** One row per group. */
    select<const Sel extends Selection<"group">>(
        select: (refs: GroupRefs<O, A, N, Keys, E>) => Sel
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
        if (!this.state.distinct) return this.with({ limit });
        // A distinct query's limit counts values; its page reads one group more.
        if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(limit + distinctLookahead))
            throw new RangeError("A distinct limit is a positive integer.");
        return this.with({ limit: limit + distinctLookahead, distinct: { limit } });
    }
    offset(offset: number) {
        return this.with({ offset });
    }
    distinct(
        key: Callback<Expr<Scalar | Nullish, "row">>,
        { direction = "asc", nulls = "last" }: { direction?: "asc" | "desc"; nulls?: "first" | "last" } = {}
    ) {
        const { limit, offset, orderBy, groupBy, alias } = this.state;
        if (orderBy.length || limit !== undefined || offset !== undefined || groupBy || this.selection)
            throw new Error(
                "Call distinct on the filtered rows, then limit its values: .distinct(key, { direction, nulls }).limit(n)."
            );
        const name = alias === "value" ? "key" : "value";
        const read = (refs: Record<string, Expr<Scalar, "group">>) => refs[name]!;
        return this.groupBy((refs) => ({ [name]: key(refs) }))
            .orderBy(read, direction, nulls)
            .with({ distinct: {} })
            .select((refs) => ({ value: read(refs) }));
    }
    groupBy(keys: NonNullable<State["groupBy"]>["keys"]) {
        return this.with({ groupBy: { keys } });
    }
    approximate() {
        return this.with({ approximate: true });
    }
    select(selection: Callback<Selection<ExprScope>>) {
        return new Builder(this.state, selection, "many");
    }
    aggregate(selection: Callback<Selection<"group">>) {
        return new Builder({ ...this.state, groupBy: { keys: () => ({}) } }, selection, "exactlyOne");
    }
    first() {
        return new Builder(
            { ...this.state, limit: 1 },
            this.selection,
            this.cardinality === "many" ? "one" : this.cardinality
        );
    }
    compile(scope: ReadonlySet<string> = new Set()): Compiled {
        if (!this.selection && this.state.groupBy)
            throw new Error("A grouped query selects what it returns: call select after groupBy.");
        // Without a selection, each row is the whole object, selected under one hidden name.
        const alias = this.state.alias;
        const whole = (refs: never) => ({ [wholeRow]: (refs as Record<string, unknown>)[alias] });
        return compile(this.state, (this.selection ?? whole) as Callback<Selection<ExprScope>>, scope);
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

/** The hidden name an unselected query selects its whole row under; unwrapping removes it. */
const wholeRow = "~row";
/** A selection without the whole-row fields of unselected queries, at any depth. */
const withoutWholeRows = (selection: QuerySelection): QuerySelection => {
    const all = (selections: readonly QuerySelection[]) =>
        selections.filter((s) => !(s.kind === "field" && s.value.name === wholeRow)).map(withoutWholeRows);
    switch (selection.kind) {
        case "sub":
            return {
                ...selection,
                value: {
                    ...selection.value,
                    query: { ...selection.value.query, select: all(selection.value.query.select) },
                },
            };
        case "selectCase":
            return {
                ...selection,
                value: {
                    ...selection.value,
                    branches: selection.value.branches.map((branch) => ({
                        ...branch,
                        select: all(branch.select),
                    })),
                    ...(selection.value.else ? { else: all(selection.value.else) } : {}),
                },
            };
        default:
            return selection;
    }
};
/** Replaces each `{ "~row": row }` in a result with the row. */
const unwrapRows = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(unwrapRows);
    if (value === null || typeof value !== "object") return value;
    const prototype = Object.getPrototypeOf(value) as unknown;
    if (prototype !== Object.prototype && prototype !== null) return value;
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === wholeRow) return (value as Record<string, unknown>)[wholeRow];
    return Object.fromEntries(keys.map((key) => [key, unwrapRows((value as Record<string, unknown>)[key])]));
};
/** The document a single query runs as: its rows are the document's `result`. */
const resultName = "result";
/**
 * The document a typed query, or a record of them, runs as, with every input it declares.
 * `unwrap` turns the document's result into the query's.
 */
export const compileQuery = (
    query: AnyTypedQuery | Readonly<Record<string, AnyTypedQuery>>,
    options?: {
        /**
         * Compile for a document that names objects rather than returning values, as pins and
         * policy grants are validated: an unselected query selects nothing, instead of its whole
         * row under a hidden name, which entity validation would reject. A pin retains the whole
         * object; a policy grant exposes only its primary key.
         */
        readonly entityMode?: boolean;
        /** Validate distinct keys against their declared types when projecting a response. */
        readonly ir?: OntologyIR;
    }
): { readonly document: QueryDocument; readonly unwrap: (result: Record<string, unknown>) => unknown } => {
    const single = query instanceof Builder;
    const inputs = new Map<string, FieldDef>();
    const projectors: Projectors = new Map();
    const compiled = selections(
        (single ? { [resultName]: query } : query) as Record<string, unknown>,
        new Set(),
        inputs,
        projectors
    );
    const select = options?.entityMode ? compiled.map(withoutWholeRows) : compiled;
    // Rows only need unwrapping when some query in the document is unselected.
    const unwrap = JSON.stringify(select).includes(JSON.stringify(wholeRow))
        ? unwrapRows
        : (value: unknown) => value;
    const document = { ...(inputs.size ? { inputs: [...inputs.values()] } : {}), select };
    const types =
        projectors.size && options?.ir
            ? analyzeQueryDocument(options.ir, document).expressionTypes
            : undefined;
    return {
        document,
        unwrap: (result) => {
            if (!projectors.size) return unwrap(single ? result[resultName] : result);
            const projected = projectRecord(projectors, result, types);
            return unwrap(single ? projected[resultName] : projected);
        },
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

/** The context as references: `$context.team.id` reads a field of the context's `team`. */
const contextRefs = new Proxy(
    {},
    {
        get: (_, key) =>
            typeof key === "string" ? refOf(o.Expression.contextReference({ name: key })) : undefined,
    }
);
const reserved: ReadonlySet<string> = new Set<Reserved>(["$inputs", "$context"]);

/** Starts queries over one ontology's object types. Queries from its `from` require `I`. */
export interface QueryStart<O extends OntologyDefinition, I = never, E = QueryEnv<O>> {
    /**
     * Rows of one object type, or rows reached by a link. The key names the row in every callback
     * and in the IR: `from({ issue: "Issue" }).where(({ issue }) => eq(issue.status, "Open"))`.
     * Callbacks also read `$inputs` and `$context`, so no row can take those names.
     */
    readonly from: <
        const Sources extends Record<string, (keyof O["objectTypes"] & string) | Related<string>> & {
            readonly [K in Reserved]?: never;
        },
    >(
        sources: Sources
    ) => UnorderedFrom<O, keyof Sources & string, SourceName<O, Sources[keyof Sources]>, I, E>;
}

/**
 * Typed queries over one ontology: `query.from(...)`, or `query({ inputs })` to declare inputs
 * that every query from it requires. Codegen exports one as `query`.
 */
export interface QueryBuilder<O extends OntologyDefinition> extends QueryStart<O> {
    /**
     * Declares inputs: values supplied when a query runs. Callbacks read them as `$inputs`, next to
     * the rows, and every query from the returned `from` requires them all, read or not:
     *
     * ```ts
     * const tasks = query({ inputs: { projectId: o.string({}) } })
     *     .from({ task: "Task" })
     *     .where(({ task, $inputs }) => eq(task.projectId, $inputs.projectId))
     *     .select(({ task }) => ({ id: task.id }));
     * await ontology.query(tasks, { inputs: { projectId } });
     * ```
     */
    <const Types extends Record<string, ConstTypeDef>>(options: {
        readonly inputs: Types;
    }): QueryStart<O, DeclaredInputs<Types>, QueryEnv<O, Types>>;
}

/**
 * Typed queries over an ontology. They compile to the same IR as the low-level builders in
 * `query/ir`, with bindings named by their aliases. Codegen exports `query` for each ontology:
 *
 * ```ts
 * export const query = queryBuilder<TrackerOntology>(); // generated
 * const byStatus = query
 *     .from({ task: "Task" })
 *     .groupBy(({ task }) => ({ status: task.status }))
 *     .orderBy(() => count(), "desc")
 *     .select(({ status }) => ({ status, count: count() }));
 * const rows = await ontology.query(byStatus);
 * // rows: { status: string | undefined; count: number }[]
 * ```
 */
export function queryBuilder<O extends OntologyDefinition>(): QueryBuilder<O> {
    const from =
        (inputs: State["inputs"]): QueryStart<O, unknown, unknown>["from"] =>
        (sources) => {
            const [alias, source] = single(sources as Record<string, string | Related<string>>, "from");
            if (reserved.has(alias)) throw new Error(`A row can't be named ${JSON.stringify(alias)}.`);
            return new Builder({
                alias,
                source: typeof source === "string" ? { objectType: source } : { related: source.related },
                where: [],
                orderBy: [],
                inputs,
            }) as never;
        };
    return Object.assign(
        (options: { readonly inputs: State["inputs"] }) => ({ from: from(options.inputs) }),
        { from: from({}) }
    ) as never;
}
