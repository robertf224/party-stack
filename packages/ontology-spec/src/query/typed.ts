import { Expression as IRExpression, QuerySelection as IRQuerySelection } from "../ir/generated/builders.js";
import { moduleInput, referenceTarget } from "../ir/ontologyReference.js";
import { isContentSelection, type ContentSelection } from "../slice.js";
import { validEgressSlot } from "../utils/handleTypes.js";
import { queryBrand } from "./brand.js";
import { resolveQuerySource } from "./sources.js";
import type { Value } from "../author.js";
import type { ModuleReference, TypedModuleSignature } from "../composition.js";
import type {
    Expression,
    AttachmentField,
    FieldDef,
    OntologyIR,
    Query,
    QueryDocument,
    QueryOrder,
    QuerySelection,
    QuerySource,
    TimeBucketExpression,
} from "../ir/generated/types.js";
import type { OntologyDefinition } from "../model.js";
import type { ProvidedInputs } from "../utils/moduleInputs.js";
import type { attachment, date, timestamp, EgressReference, OntologyReference } from "../utils/values.js";
import type { CastSource, CastTarget, Scalar } from "./conversions.js";
import type { ObjectQuerySource } from "./ir.js";

/**
 * Where an expression may appear. `row` expressions read one input row: filters, keys, the order
 * of an ungrouped query, and aggregate arguments. `group` expressions read a group: its keys and
 * aggregates. A literal has neither scope (`never`), so it fits anywhere.
 */
export type ExprScope = "row" | "group";

/** Where a typed expression keeps its IR. A symbol, so it never hides a property of that name. */
export const exprIr: unique symbol = Symbol.for("@party-stack/ontology-spec/query/v1/ir");
const exprInputs: unique symbol = Symbol.for("@party-stack/ontology-spec/query/v1/inputs");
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
const isExpr = queryBrand(TypedExpr.prototype, "expression");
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
export const lower = (value: unknown): Expression =>
    isExpr(value) ? value[exprIr] : IRExpression.literal({ value });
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
    O["objectTypes"][N]["properties"],
    S
> & { readonly [rowOf]?: { readonly ontology: O; readonly objectType: N } };

/**
 * A reference: any property read returns a reference one level deeper. Symbols reach the
 * expression underneath, so object properties never clash with it.
 */
// Preserve declaration information when a builder traverses an object
// parameter. This never enters the expression, the wire value or a receipt.
type Declaration = { readonly module?: TypedModuleSignature; readonly lookupFields?: Record<string, Value> };
const fieldSchema = Symbol.for("@party-stack/ontology-spec/query/v1/field");
export const declarationOf = (ref: object): Declaration | undefined => Reflect.get(ref, fieldSchema);
export const refOf = (ir: Expression, field?: Value, fields?: Record<string, Value>): never =>
    new Proxy(new TypedExpr(ir, new Map()), {
        get: (target, key) =>
            typeof key === "string"
                ? refOf(
                      ir.kind === "getAt"
                          ? IRExpression.getAt({ ...ir.value, path: [...ir.value.path, key] })
                          : IRExpression.getAt({ source: ir, path: [key] }),
                      fields?.[key]
                  )
                : key === fieldSchema
                  ? field
                  : Reflect.get(target, key),
    }) as never;
const local = (name: string) => IRExpression.localReference({ name });
export const single = <V>(record: Record<string, V>, where: string): [string, V] => {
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
        expr(IRExpression[kind]({ left: irOf(left), right: lower(right) }), left, right);
const arithmetic =
    (kind: "add" | "subtract" | "multiply" | "divide") =>
    <const L extends AnyOperand<number | Nullish>, const R extends AnyOperand<number | Nullish>>(
        left: L,
        right: R
    ): Expr<Converted<ValueOf<L> | ValueOf<R>, number>, ScopeOf<L> | ScopeOf<R>, InputsOf<L> | InputsOf<R>> =>
        expr(IRExpression[kind]({ left: lower(left), right: lower(right) }), left, right);
const variadic =
    (kind: "and" | "or") =>
    <const E extends readonly AnyOperand<boolean | Nullish>[]>(
        ...expressions: E
    ): Expr<boolean, ScopeOf<E[number]>, InputsOf<E[number]>> =>
        expr({ kind, value: { expressions: expressions.map(lower) } }, ...expressions);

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
    expr(IRExpression.not({ expression: lower(expression) }), expression);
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
    expr(IRExpression.in({ left: irOf(value), right: lower(values) }), value, values);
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
    expr(IRExpression.contains({ left: irOf(list), right: lower(item) }), list, item);
/** The item at a zero-based integer index. Negative and past-end indices return undefined. */
export const elementAt = <
    T,
    S extends ExprScope = never,
    I = never,
    const R extends AnyOperand<number | Nullish> = never,
>(
    list: Expr<readonly T[] | Nullish, S, I>,
    index: R
): Expr<T | undefined, S | ScopeOf<R>, I | InputsOf<R>> =>
    expr(IRExpression.elementAt({ left: irOf(list), right: lower(index) }), list, index);
const pattern =
    (kind: "like" | "ilike") =>
    <S extends ExprScope = never, I = never, const R extends AnyOperand<string> = never>(
        value: Expr<string | Nullish, S, I>,
        pattern: R
    ): Expr<boolean, S | ScopeOf<R>, I | InputsOf<R>> =>
        expr(IRExpression[kind]({ left: irOf(value), right: lower(pattern) }), value, pattern);
/**
 * Whether `value` matches `pattern`: `%` matches any run of characters and `_` exactly one. A
 * backslash makes the character after it literal (`\%`, `\_`, `\\`); `escapeLike(text)`
 * matches `text` as typed. `ilike` compares lowercased.
 */
export const like = pattern("like");
/** Each accessed field emits one scalar read, so a size check never asks
 * the provider for dimensions. Missing facts remain absent. */
export function metadata<S extends ExprScope, I>(value: Expr<attachment | Nullish, S, I>) {
    const field = <T>(field: AttachmentField) =>
        expr<T | undefined, S, I>(IRExpression.metadata({ expression: irOf(value), field }), value);
    return {
        size: field<number>("size"),
        type: field<string>("type"),
        name: field<string>("name"),
        dimensions: { width: field<number>("width"), height: field<number>("height") },
    };
}
/** `like`, comparing lowercased. */
export const ilike = pattern("ilike");
/** Search a string with a literal RE2 pattern. Anchor with ^ and $ for a full match. */
export function matches<S extends ExprScope, I>(
    value: Expr<string | Nullish, S, I>,
    pattern: string
): Expr<boolean, S, I> {
    return expr(IRExpression.matches({ left: irOf(value), right: lower(pattern) }), value);
}
export const concat = <const E extends readonly AnyOperand<string | Nullish>[]>(
    ...values: E
): Expr<string, ScopeOf<E[number]>, InputsOf<E[number]>> =>
    expr(IRExpression.concat({ expressions: values.map(lower) }), ...values);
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
    expr(IRExpression.coalesce({ expressions: [irOf(value), ...fallbacks.map(lower)] }), value, ...fallbacks);
type Converted<A, B> = B | (Extract<A, Nullish> extends never ? never : undefined);
/** Standard scalar conversions are strict. */
export const cast = <
    T extends CastTarget,
    A extends CastSource<NoInfer<T>> | Nullish,
    S extends ExprScope,
    I,
>(
    value: Expr<A, S, I>,
    target: T
): Expr<Converted<A, Scalar[T]>, S, I> => expr(IRExpression.cast({ expression: irOf(value), target }), value);
/** Elements in a list or code units in a string. */
export const length = <S extends ExprScope = never, I = never>(
    value: Expr<string | readonly unknown[] | Nullish, S, I>
): Expr<number | undefined, S, I> => expr(IRExpression.length({ expression: irOf(value) }), value);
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
export const caseArgs = <B extends { readonly when: unknown }, E extends { readonly else: unknown }>(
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
        IRExpression.case({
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
/** A constant for this invocation. Its type is fixed by the enclosing ontology. */
export const user = <T extends string | number | undefined = string | number | undefined>(): Expr<T> =>
    expr(IRExpression.user());
export const now = (): Expr<timestamp> => expr(IRExpression.now());

/** Issue a fresh approval for the deployment's bound slot when the action commits. */
export function deriveEgress<const N extends string>(slot: N): Expr<EgressReference<N>> {
    if (!validEgressSlot(slot)) throw new TypeError("Expected an egress binding name.");
    return expr(IRExpression.deriveEgress(slot));
}

type ParametersOfInstance<P> = P extends { readonly parameters: infer F }
    ? F
    : P extends { readonly upstream: string; readonly bindings: { readonly upstream: infer U } }
      ? ParametersOfInstance<U>
      : {};
type InstanceArgument<V> = V extends { readonly ir: { readonly kind: "egressReference" } }
    ? EgressReference
    : V extends Value
      ? V["Type"]
      : never;
type InstanceArguments<P> = ProvidedInputs<{
    [K in keyof ParametersOfInstance<P>]: AnyOperand<InstanceArgument<ParametersOfInstance<P>[K]>>;
}>;
/** Allocate from a schema or a provider in an action. Only the provider
 * describes typed instance inputs. The program carries the inputs and
 * target ID. Opening the reference starts the deployed implementation. */
export function createOntology<
    const Id extends string,
    Model extends OntologyDefinition = OntologyDefinition,
>(target: OntologyIR & { readonly id?: Id; readonly Type?: Model }): Expr<OntologyReference<Id, Model>>;
export function createOntology<
    const P extends { readonly ontology: OntologyIR },
    const A extends InstanceArguments<P>,
>(
    provider: P,
    ...args: keyof InstanceArguments<P> extends never
        ? []
        : [inputs: A & Record<Exclude<keyof A, keyof InstanceArguments<P>>, never>]
): Expr<
    OntologyReference<
        P["ontology"]["id"] & string,
        P["ontology"] extends { readonly Type: infer O extends OntologyDefinition } ? O : OntologyDefinition
    >
>;
export function createOntology(
    target: OntologyIR | { readonly ontology: OntologyIR },
    inputs?: Readonly<Record<string, unknown>>
): Expr<OntologyReference> {
    if (!target || typeof target !== "object")
        throw new TypeError("Expected an ontology schema or provider.");
    if ("signature" in target || exprIr in target) throw new TypeError("Select a module with instantiate().");
    const provider = "ontology" in target;
    if (inputs && !provider) throw new TypeError("Instance inputs require an ontology provider.");
    return allocate(referenceTarget(provider ? target.ontology : target), inputs);
}
function allocate(
    ontology: string,
    inputs?: Readonly<Record<string, unknown>>,
    group?: object
): Expr<OntologyReference> {
    const instruction = IRExpression.createOntology({
        ontology,
        ...(inputs && {
            inputs: IRExpression.struct({
                fields: Object.entries(inputs).map(([name, value]) => ({ name, value: lower(value) })),
            }),
        }),
    });
    if (group) allocations.set(instruction, group);
    return expr(instruction, ...Object.values(inputs ?? {}));
}

type OutputReference<O extends string | OntologyIR> = Expr<
    OntologyReference<
        O extends OntologyIR ? O["id"] & string : O & string,
        O extends { readonly Type: infer D extends OntologyDefinition } ? D : OntologyDefinition
    >
>;
type Instance<M extends TypedModuleSignature> = {
    readonly [K in keyof M["exports"]]: OutputReference<M["exports"][K]["target"]>;
};

/** A pin chooses a release. One invocation creates an instance whose named
 * outputs are ordinary ontology references. Only used outputs are allocated. */
export function instantiate<const M extends TypedModuleSignature, const A extends InstanceArguments<M>>(
    provider: Expr<ModuleReference<M>, "row">,
    ...args: keyof InstanceArguments<M> extends never
        ? []
        : [inputs: A & Record<Exclude<keyof A, keyof InstanceArguments<M>>, never>]
): Instance<M> {
    const signature = declarationOf(provider)?.module;
    if (!signature) throw new TypeError("Expected a module reference field.");
    const inputs = args[0] ?? {};
    const group = {};
    return Object.fromEntries(
        Object.entries(signature.exports).map(([name, output]) => {
            const id = referenceTarget(output.target);
            const key = moduleInput(id);
            if (Object.hasOwn(inputs, key)) throw new TypeError("Conflicting module input.");
            return [name, allocate(id, { ...inputs, [key]: provider }, group)];
        })
    ) as Instance<M>;
}

// Authoring identity must survive serialization, while compiling the same
// program twice must yield identical release bytes. Number only allocations
// actually used, in first-use order within the enclosing atomic program.
const allocations = new WeakMap<object, object>();
export function numberInstances<T>(tree: T): T {
    const instances = new Map<object, number>();
    function visit(node: unknown): unknown {
        if (!node || typeof node !== "object" || ("kind" in node && node.kind === "literal")) return node;
        const group = allocations.get(node);
        if (group) {
            if (!instances.has(group)) instances.set(group, instances.size);
            const { value } = node as Extract<Expression, { kind: "createOntology" }>;
            return IRExpression.createOntology({
                ...(visit(value) as typeof value),
                instance: instances.get(group)!,
            });
        }
        let result = node;
        for (const [name, child] of Object.entries(node)) {
            const next = visit(child);
            if (next === child) continue;
            if (result === node) result = Array.isArray(node) ? [...node] : { ...node };
            Reflect.set(result, name, next);
        }
        return result;
    }
    return visit(tree) as T;
}
/** The expression describes an allocation. Only the committing action issues the handle. */
export const subscribe = (
    definition: import("../subscriptions.js").SubscriptionDefinition | Expr<unknown, "row">
): Expr<import("../utils/values.js").Subscription, "row"> =>
    expr(IRExpression.subscribe(lower(definition)), definition);
export const uuid = (): Expr<string> => expr(IRExpression.uuid());
export const literal = <const T>(value: T): Expr<T> => expr(IRExpression.literal({ value }));
/**
 * A value supplied when the query runs: `ontology.query(query, { inputs: { projectId } })`. The
 * query stays the same document for every value, so it can be cached, pooled and compared. Its
 * type requires the value. Declared with `query({ inputs })`.
 */
type InputSpec = Value | FieldDef["type"];
const input = (name: string, spec: InputSpec): Expr<unknown> =>
    new TypedExpr(
        IRExpression.inputReference(name),
        new Map([[name, { name, displayName: name, type: "ir" in spec ? spec.ir : spec }]])
    );

// Raw scalar inputs can still be declared by tag. For composite inputs
// the schema builder carries the type, including nested named values.
type ScalarValue<T> = T extends { kind: "string" }
    ? string
    : T extends { kind: "integer" | "float" | "double" }
      ? number
      : T extends { kind: "boolean" }
        ? boolean
        : T extends { kind: "date" }
          ? date
          : T extends { kind: "timestamp" }
            ? timestamp
            : unknown;
type InputValue<T> = T extends Value
    ? T["Type"]
    : T extends { kind: "optional"; value: { type: infer U } }
      ? ScalarValue<U> | undefined
      : ScalarValue<T>;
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
        IRExpression.timeBucket({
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

export type ElementOf<L> =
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
    return expr(IRExpression.map({ source: irOf(list), binding, body: irOf(value) }), list, value);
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
        return expr(IRExpression.count({ ...filter(rows) }), rows?.where);
    }
    return expr(
        IRExpression.count({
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
        expr(IRExpression[kind]({ expression: irOf(value), ...filter(options) }), value, options?.where);
const ordered =
    (kind: "min" | "max") =>
    <T, I = never, const W extends RowFilter = never>(
        value: Expr<T, "row", I>,
        options?: Where<W>
    ): Expr<NonNullable<T> | undefined, "group", I | InputsOf<W>> =>
        expr(IRExpression[kind]({ expression: irOf(value), ...filter(options) }), value, options?.where);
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
        IRExpression.percentile({ expression: irOf(value), fraction, ...filter(options) }),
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
    ? O extends { linkTypes?: infer L }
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
/** A plain value in a selection: a literal. Other plain objects are structs. */
type Plain = string | number | boolean | null | timestamp | date;
const isPlain = (value: unknown): boolean => {
    if (typeof value !== "object" || value === null) return true;
    const tag = Reflect.get(value, Symbol.toStringTag) as unknown;
    return tag === "Temporal.Instant" || tag === "Temporal.PlainDate";
};
type SelectionValue<S extends ExprScope> =
    | ContentSelection<unknown>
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
    V extends ContentSelection<infer C>
        ? ValueResult<C>
        : V extends Expr<infer T, ExprScope, unknown>
          ? T
          : V extends TypedQuery<infer R, unknown>
            ? R
            : V extends Plain | undefined
              ? V
              : ResultOf<V>;
type ValueInputs<V> =
    V extends ContentSelection<infer C>
        ? ValueInputs<C>
        : V extends Expr<unknown, ExprScope, unknown>
          ? InputsOf<V>
          : V extends TypedQuery<unknown, infer I>
            ? I
            : V extends Plain | undefined
              ? never
              : SelectionInputs<V>;
type ValueScope<V> =
    V extends ContentSelection<infer C>
        ? ValueScope<C>
        : V extends Expr<unknown, ExprScope, unknown>
          ? ScopeOf<V>
          : V extends AnyTypedQuery | Plain | undefined
            ? never
            : SelectionScope<V>;
/** A selection's result. A selection with `selectCase` spreads is a union: one object per arm. */
type ResultOf<Sel> = Sel extends unknown ? { -readonly [K in keyof Sel]: ValueResult<Sel[K]> } : never;
/** Plain data passed to the component that declared this selection. */
export type FragmentData<F extends (...args: never[]) => unknown> = ResultOf<ReturnType<F>>;
type FragmentSelection = {
    readonly [key: string]:
        | Expr<unknown, "row", unknown>
        | ContentSelection<unknown>
        | Plain
        | undefined
        | FragmentSelection;
};
export type Fragment<
    O extends OntologyDefinition,
    N extends keyof O["objectTypes"] & string,
    S extends FragmentSelection,
> = (row: RowRef<O, N>) => S;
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
const isSelectCase = queryBrand(SelectCase.prototype, "case");
// Each spread needs a unique key, including when the spreads originate in
// separate bundles. Only anonymous cases use symbols in a selection.
const casesOf = (record: Record<string, unknown>) => {
    const cases: SelectCase[] = [];
    for (const key of Object.getOwnPropertySymbols(record)) {
        const value: unknown = Object.getOwnPropertyDescriptor(record, key)?.value;
        if (isSelectCase(value)) cases.push(value);
    }
    return cases;
};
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
 * each spread contributes a unique symbol. Cases compile in spread order after named fields.
 */
export const selectCase = <const A extends SelectArgs>(
    ...args: A
): SelectArms<A, ScopeOf<SelectOperands<A[number]>>, InputsOf<SelectOperands<A[number]>>> => {
    const { branches, otherwise } = caseArgs<SelectBranch, SelectElse>(args, "selectCase");
    return {
        [Symbol("selectCase")]: new SelectCase(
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
type Aliases = ReadonlyMap<string, QuerySource | undefined>;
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
    readonly after?: { readonly values: readonly unknown[]; readonly key: string | number };
    readonly afterRow?: () => Record<string, unknown>;
    readonly groupBy?: { readonly keys: Callback<Record<string, Expr<unknown, "row">>> };
    readonly approximate?: boolean;
    readonly inputs: Readonly<Record<string, InputSpec>>;
}
interface Compiled {
    readonly query: Query;
    readonly inputs: Map<string, FieldDef>;
}

// A query built outside an SDK has no runtime primary-key information.
// Lower a row to a cursor only where a definition is available. The rest
// of the row (potentially a large object) never becomes part of the IR.
type Definitions = Readonly<Record<string, OntologyIR>>;
const rowCursor = (
    state: State,
    row: Record<string, unknown>,
    orderBy: QueryOrder[],
    scope: Aliases,
    ir?: OntologyIR,
    sources?: Definitions
) => {
    if (!ir)
        throw new TypeError(
            "Pass { ir } to compileQuery for after(row), or provide afterCursor({ values, key })."
        );
    const parents = new Map<string, ObjectQuerySource>();
    if (state.source.related)
        for (const [binding, source] of scope)
            if (source)
                parents.set(binding, resolveQuerySource(ir, { binding, source }, parents, sources).source);
    const { objectType: type, ontology } = resolveQuerySource(
        ir,
        { binding: state.alias, source: state.source },
        parents,
        sources
    ).source;
    const schema = ontology ? sources?.[ontology] : ir;
    const primaryKey = schema?.objectTypes.find((object) => object.name === type)?.primaryKey;
    const key = primaryKey !== undefined && Object.hasOwn(row, primaryKey) ? row[primaryKey] : undefined;
    if (typeof key !== "string" && !(typeof key === "number" && Number.isFinite(key)))
        throw new TypeError(
            "after(row) requires a whole " +
                type +
                " row with its primary key. Use afterCursor for a projected result."
        );
    const values = orderBy.map(({ expression }) => {
        if (
            expression.kind !== "getAt" ||
            expression.value.source.kind !== "localReference" ||
            expression.value.source.value.name !== state.alias
        )
            throw new TypeError("Use afterCursor({ values, key }) for computed orders.");
        let current: unknown = row;
        for (const name of expression.value.path)
            current =
                current !== null && typeof current === "object" && Object.hasOwn(current, name)
                    ? Reflect.get(current, name)
                    : undefined;
        return current;
    });
    return { key, values };
};

const compile = (
    state: State,
    select: Callback<Selection<ExprScope>>,
    scope: Aliases,
    ir?: OntologyIR,
    sources?: Definitions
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
                          refOf(IRExpression.getAt({ source: local(group), path: [name] })),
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
    const after = state.afterRow
        ? rowCursor(state, state.afterRow(), orderBy, scope, ir, sources)
        : state.after;
    if (after) {
        if (group) throw new TypeError("Cursor windows require source rows, before grouping.");
        if (state.offset !== undefined) throw new TypeError("Cursor and offset windows cannot be combined.");
        if (after.values.length !== orderBy.length)
            throw new TypeError("Supply one cursor value per orderBy, in declaration order.");
    }
    const page = {
        ...(after && { after: { values: [...after.values], key: after.key } }),
        ...(state.limit !== undefined ? { limit: state.limit } : {}),
        ...(state.offset !== undefined ? { offset: state.offset } : {}),
    };
    const nested = new Map(scope).set(alias, state.source);
    if (group) nested.set(group, undefined);
    const select$ = selections(select(refs), nested, inputs, ir, sources);
    return {
        query: {
            from: { source: state.source, binding: alias },
            ...(where.length
                ? { where: where.length === 1 ? where[0]! : IRExpression.and({ expressions: where }) }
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
const struct = (
    value: Record<string, unknown>,
    inputs: Map<string, FieldDef>
): import("../records.js").RecordExpression => {
    if (casesOf(value).length) throw new Error("selectCase goes in a query's selection, not in a struct.");
    return IRExpression.struct({
        fields: Object.entries(value).map(([name, field]) => {
            if (isBuilder(field))
                throw new Error("A struct field cannot be a query; select the query itself.");
            if (isContentSelection(field))
                throw new Error("ensureContent must be a terminal query selection.");
            if (isPlain(field) || Array.isArray(field))
                return { name, value: IRExpression.literal({ value: field }) };
            if (!isExpr(field)) return { name, value: struct(field as Record<string, unknown>, inputs) };
            for (const [input, definition] of field[exprInputs]) mergeInput(inputs, input, definition);
            return { name, value: field[exprIr] };
        }),
    });
};
/** References shared by closed projections and action programs. */
export function inputReferences<Row>(
    names: readonly string[],
    declarations?: Record<string, Value>
): Ref<Row> {
    const fields = names.map((name) => ({ name, value: IRExpression.inputReference(name) }));
    const row = new TypedExpr(IRExpression.struct({ fields }), new Map());
    for (const { name, value } of fields)
        Object.defineProperty(row, name, { value: refOf(value, declarations?.[name]), enumerable: true });
    return row as unknown as Ref<Row>;
}
/** Compile a query fragment against a closed record of named inputs.
 * Properties are enumerable so a spread can carry unchanged fields. */
export function projectRecord<Row>(
    fields: readonly { readonly name: string }[],
    select: (row: Ref<Row>) => Record<string, unknown>
) {
    const row = inputReferences<Row>(fields.map((f) => f.name));
    const selection = select(row);
    // A complete action input is already a closed struct. Keep its named
    // assignments intact, while still rejecting scalar and open expressions.
    const inputs = inputsOf(selection);
    const projection = isExpr(selection) ? selection[exprIr] : struct(selection, inputs);
    if (projection.kind !== "struct") throw new Error("Select a record of fields.");
    if (inputs.size) throw new Error("A record projection cannot require external query inputs.");
    return projection;
}
const selections = (
    selection: Record<string, unknown>,
    scope: Aliases,
    inputs: Map<string, FieldDef>,
    ir?: OntologyIR,
    sources?: Definitions
): QuerySelection[] => {
    const fields = Object.entries(selection).map(([name, value]): QuerySelection => {
        if (isBuilder(value)) {
            const compiled = value.compile(scope, ir, sources);
            for (const [input, definition] of compiled.inputs) mergeInput(inputs, input, definition);
            return IRQuerySelection.sub({
                name,
                query: compiled.query,
                cardinality: value.cardinality === "many" ? "many" : "one",
            });
        }
        if (isContentSelection(value)) {
            const file = value.value;
            if (!isExpr(file))
                return IRQuerySelection.field({
                    name,
                    ensureContent: true,
                    expression: struct(file, inputs),
                });
            for (const [input, definition] of file[exprInputs]) mergeInput(inputs, input, definition);
            return IRQuerySelection.field({ name, ensureContent: true, expression: file[exprIr] });
        }
        if (isPlain(value))
            return IRQuerySelection.field({ name, expression: IRExpression.literal({ value }) });
        if (!isExpr(value))
            return IRQuerySelection.field({
                name,
                expression: struct(value as Record<string, unknown>, inputs),
            });
        for (const [input, definition] of value[exprInputs]) mergeInput(inputs, input, definition);
        return IRQuerySelection.field({ name, expression: value[exprIr] });
    });
    for (const value of casesOf(selection))
        fields.push(
            IRQuerySelection.selectCase({
                branches: value.branches.map(([condition, select]) => {
                    for (const [input, definition] of inputsOf(condition))
                        mergeInput(inputs, input, definition);
                    return {
                        condition: lower(condition),
                        select: selections(select, scope, inputs, ir, sources),
                    };
                }),
                ...(value.otherwise ? { else: selections(value.otherwise, scope, inputs, ir, sources) } : {}),
            })
        );
    return fields;
};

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
    Order extends readonly unknown[] = readonly [],
> extends TypedQuery<Rows<O["objectTypes"][N]["properties"], "many", false>, I> {
    /** At most one whole object: the first. */
    first(): Selected<O["objectTypes"][N]["properties"], "one", false, I>;
    where<const P extends Expr<boolean | Nullish, "row", unknown>>(
        predicate: (refs: RowRefs<O, A, N, E>) => P
    ): From<O, A, N, I | InputsOf<P>, E, Order>;
    orderBy<const B extends Expr<unknown, "row", unknown>>(
        by: (refs: RowRefs<O, A, N, E>) => B,
        direction?: "asc" | "desc",
        nulls?: "first" | "last"
    ): From<O, A, N, I | InputsOf<B>, E, readonly [...Order, ValueOf<B>]>;
    limit(limit: number): From<O, A, N, I, E, Order>;
    offset(offset: number): From<O, A, N, I, E, Order>;
    /** Continue after a whole source row. The SDK extracts the primary key and
     * the ordered properties, including nested fields, using the ontology definition. */
    after(row: O["objectTypes"][N]["properties"]): From<O, A, N, I, E, Order>;
    /** For computed orders or projected rows. Supply one value per orderBy in declaration
     * order and the source primary key to break ties. Use a larger limit instead
     * when an expanding list should keep the earlier rows in view. */
    afterCursor(cursor: {
        readonly values: Order;
        readonly key: string | number;
    }): From<O, A, N, I, E, Order>;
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
        return this.with({ limit });
    }
    after(row: Record<string, unknown>) {
        const saved = { ...row };
        return this.with({ after: undefined, afterRow: () => saved });
    }
    afterCursor(cursor: NonNullable<State["after"]>) {
        return this.with({ afterRow: undefined, after: { values: [...cursor.values], key: cursor.key } });
    }
    offset(offset: number) {
        return this.with({ offset });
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
    compile(scope: Aliases = new Map(), ir?: OntologyIR, sources?: Definitions): Compiled {
        if (!this.selection && this.state.groupBy)
            throw new Error("A grouped query selects what it returns: call select after groupBy.");
        // Without a selection, each row is the whole object, selected under one hidden name.
        const alias = this.state.alias;
        const whole = (refs: never) => ({ [wholeRow]: (refs as Record<string, unknown>)[alias] });
        return compile(
            this.state,
            (this.selection ?? whole) as Callback<Selection<ExprScope>>,
            scope,
            ir,
            sources
        );
    }
    get ir(): Query {
        return this.compile().query;
    }
}

const isBuilder = queryBrand(Builder.prototype, "builder");

/**
 * True when the inner query has at least one row. Its filters can refer to the
 * enclosing row. Pass a query before selecting or grouping its results.
 *
 * ```ts
 * query.from({ task: "Task" }).where(({ task }) =>
 *     exists(
 *         query
 *             .from({ project: related(task, "project") })
 *             .where(({ project }) => eq(project.region, "West"))
 *     )
 * );
 * ```
 *
 * The planner chooses which side of a link to read first. `flip: true` reads the
 * related rows first and `flip: false` reads the enclosing rows first. Neither
 * changes the result.
 */
export const exists = <
    O extends OntologyDefinition,
    A extends string,
    N extends string,
    I,
    E,
    Order extends readonly unknown[],
>(
    rows: From<O, A, N, I, E, Order>,
    options: { readonly flip?: boolean } = {}
): Expr<boolean, "row", I> => {
    if (!isBuilder(rows) || rows.selection || rows.state.groupBy || rows.cardinality !== "many")
        throw new TypeError("Pass a row query to exists before selecting or grouping results.");
    // An empty projection keeps the same predicate valid for entity reads such as pins.
    const builder: Builder = rows;
    const { query, inputs } = builder.select(() => ({})).compile();
    const flip = options.flip === undefined ? {} : { flip: options.flip };
    return new TypedExpr(IRExpression.exists({ query, ...flip }), inputs) as never;
};

/** Whether a value is a typed query, or a record of them, rather than a plain `QueryDocument`. */
export const isTypedQuery = (value: unknown): value is AnyTypedQuery | Record<string, AnyTypedQuery> =>
    isBuilder(value) ||
    (typeof value === "object" &&
        value !== null &&
        Object.values(value).length > 0 &&
        Object.values(value).every(isBuilder));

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
        /** Resolve after(row) against the actual primary key. The SDK supplies this. */
        readonly ir?: OntologyIR;
        /** Primary keys for after(row) in named sources. */
        readonly sources?: Definitions;
    }
): {
    readonly document: QueryDocument;
    readonly single: boolean;
    readonly unwrap: (result: Record<string, unknown>) => unknown;
} => {
    const single = isBuilder(query);
    const inputs = new Map<string, FieldDef>();
    const compiled = selections(
        (single ? { [resultName]: query } : query) as Record<string, unknown>,
        new Map(),
        inputs,
        options?.ir,
        options?.sources
    );
    const select = options?.entityMode ? compiled.map(withoutWholeRows) : compiled;
    // Rows only need unwrapping when some query in the document is unselected.
    const unwrap = JSON.stringify(select).includes(JSON.stringify(wholeRow))
        ? unwrapRows
        : (value: unknown) => value;
    return {
        single,
        document: { ...(inputs.size ? { inputs: [...inputs.values()] } : {}), select },
        unwrap: single ? (result) => unwrap(result[resultName]) : (result) => unwrap(result),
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
            typeof key === "string"
                ? refOf(key === "user" ? IRExpression.user() : IRExpression.contextReference({ name: key }))
                : undefined,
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
    ) => From<O, keyof Sources & string, SourceName<O, Sources[keyof Sources]>, I, E>;
}

/**
 * Typed queries over one ontology: `query.from(...)`, or `query({ inputs })` to declare inputs
 * that every query from it requires. Codegen exports one as `query`.
 */
export interface QueryBuilder<O extends OntologyDefinition> extends QueryStart<O> {
    readonly user: NonNullable<O["context"]>["user"] extends string | number | undefined
        ? () => Expr<NonNullable<O["context"]>["user"]>
        : never;
    /** A reusable row projection. Call it inside select (or another fragment).
     * It compiles to ordinary fields of the enclosing query, with no independent
     * subscription, registration or runtime object to dereference. */
    fragment<const N extends keyof O["objectTypes"] & string, const S extends FragmentSelection>(
        objectType: N,
        select: (row: RowRef<O, NoInfer<N>>) => S
    ): Fragment<O, N, S>;
    /**
     * Declares inputs: values supplied when a query runs. Callbacks read them as `$inputs`, next to
     * the rows, and every query from the returned `from` requires them all, read or not:
     *
     * ```ts
     * const tasks = query({ inputs: { projectId: string() } })
     *     .from({ task: "Task" })
     *     .where(({ task, $inputs }) => eq(task.projectId, $inputs.projectId))
     *     .select(({ task }) => ({ id: task.id }));
     * await ontology.query(tasks, { inputs: { projectId } });
     * ```
     */
    <const Types extends Record<string, InputSpec>>(options: {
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
export function queryBuilder<O extends OntologyDefinition>(ontology?: string): QueryBuilder<O> {
    if (ontology !== undefined && (!ontology.trim() || ontology !== ontology.trim()))
        throw new TypeError("Choose a non-empty name for the query source.");
    const from =
        (inputs: State["inputs"]): QueryStart<O, unknown, unknown>["from"] =>
        (sources) => {
            const [alias, source] = single(sources as Record<string, string | Related<string>>, "from");
            if (reserved.has(alias)) throw new Error(`A row can't be named ${JSON.stringify(alias)}.`);
            return new Builder({
                alias,
                source:
                    typeof source === "string"
                        ? { ...(ontology && { ontology }), objectType: source }
                        : { related: source.related },
                where: [],
                orderBy: [],
                inputs,
            }) as never;
        };
    return Object.assign(
        (options: { readonly inputs: State["inputs"] }) => ({ from: from(options.inputs) }),
        { from: from({}), user, fragment: (_type: string, select: unknown) => select }
    ) as never;
}
