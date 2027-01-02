import { mediaTypeCheck, membershipCheck, stringChoices } from "./ir/choices.js";
import { TypeDef as IRType } from "./ir/generated/builders.js";
import { moduleReferenceType, referenceTarget } from "./ir/ontologyReference.js";
import { validate } from "./ir/validate.js";
import { atomicProgram, createFor, type ObjectParameter, type UserReference } from "./program.js";
import {
    compileQuery,
    exprIr,
    inputReferences,
    lower,
    queryBuilder,
    user as userExpression,
    type QueryBuilder,
    type TypedQuery,
    type Operand,
    type Expr,
    type Ref,
} from "./query/typed.js";
import { resolveType } from "./utils/types.js";
import type { ModuleReference, TypedModuleSignature } from "./composition.js";
import type { EgressRequirement } from "./egress.js";
import type { ObjectEdit } from "./ir/generated/types.js";
import type {
    ActionParameterDef,
    ActionTypeDef,
    AttachmentTypeDef,
    ContextDef,
    Expression,
    FunctionDef,
    ImageMediaType,
    LinkTypeDef,
    NamedTypeDef,
    ObjectTypeDef,
    OntologyIR,
    StringTypeDef,
    Check,
    TypeDef,
} from "./ir/generated/types.js";
import type { OntologyDefinition } from "./model.js";
import type { Readable } from "./query/readable.js";
import type * as v from "./utils/values.js";

// Each combinator knows its result immediately. No type-level traversal of
// the emitted definition, no dependency on the size of unrelated objects.
export interface Value<A = unknown, Input = A> {
    readonly ir: TypeDef;
    readonly dependencies: readonly Dependency[];
    /** Type-only fields. Wire values and SDK inputs differ for attachments. */
    readonly Type: A;
    readonly Input: Input;
    readonly options?: FieldOptions;
}
type Dependency =
    | { name: string; declaration: Declaration; origin?: string }
    | { object: string; key: "string" | "integer" | { reference: string } };
type FieldOptions = Partial<Omit<ActionParameterDef, "type" | "name">>;
type Fields = Record<string, Value>;
const value = <A, Input = A>(ir: TypeDef, children: Value[] = []): Value<A, Input> => {
    const dependencies: readonly Dependency[] = children.flatMap((c) => c.dependencies);
    return { ir, dependencies } as Value<A, Input>;
};

type Test<Input> = Omit<Check, "test"> & {
    test: ((input: Input) => Expr<boolean, "row">) | Expression;
};
type Options<T> = { checks?: readonly Test<Ref<T>>[] };
function lowerChecks<Input>(checks: readonly Test<Input>[], inputs: Input): Check[] {
    return checks.map(({ test, ...issue }) => ({
        ...issue,
        test: typeof test === "function" ? test(inputs)[exprIr] : test,
    }));
}
function checked<T>({ checks }: Options<T> = {}) {
    return checks?.length
        ? { checks: lowerChecks(checks, inputReferences<{ value: T }>(["value"]).value as Ref<T>) }
        : {};
}
export function string({ suggestions, checks }: Pick<StringTypeDef, "suggestions"> & Options<string> = {}) {
    return value<string>(IRType.string({ ...checked({ checks }), ...(suggestions && { suggestions }) }));
}
export function oneOf<const S extends string | number>(
    values: readonly [S, ...S[]] & (readonly string[] | readonly number[]),
    options?: { labels?: Partial<Record<Extract<NoInfer<S>, string>, string>> }
) {
    const members: readonly (string | number)[] = values;
    if (members.every((item): item is string => typeof item === "string")) {
        return value<S>(
            IRType.string(
                stringChoices(
                    members.map((value) => ({
                        value,
                        label: options?.labels?.[value as Extract<S, string>] ?? value,
                    }))
                )
            )
        );
    }
    if (
        !members.every(
            (item): item is number =>
                Number.isInteger(item) && Number(item) >= -2147483648 && Number(item) <= 2147483647
        )
    )
        throw new TypeError("oneOf expects strings or 32-bit integers.");
    return value<S>(IRType.integer({ checks: [membershipCheck(values)] }));
}
export const integer = (options?: Options<number>) => value<number>(IRType.integer(checked(options)));
export const float = (options?: Options<number>) => value<number>(IRType.float(checked(options)));
export const double = (options?: Options<number>) => value<number>(IRType.double(checked(options)));
export const boolean = (options?: Options<boolean>) => value<boolean>(IRType.boolean(checked(options)));
export const date = (options?: Options<v.date>) => value<v.date>(IRType.date(checked(options)));
export const timestamp = (options?: Options<v.timestamp>) =>
    value<v.timestamp>(IRType.timestamp(checked(options)));
export const geopoint = (options?: Options<v.geopoint>) =>
    value<v.geopoint>(IRType.geopoint(checked(options)));
export const subscription = () => value<v.Subscription>(IRType.subscription());
export const unknown = () => value<unknown>(IRType.unknown());
export const attachment = ({
    checks,
    ...options
}: Omit<AttachmentTypeDef, "checks"> & Options<v.attachment> = {}) =>
    value<v.attachment, v.attachment | Blob>(IRType.attachment({ ...options, ...checked({ checks }) }));
export const image = <const M extends ImageMediaType>(mediaTypes: readonly [M, ...M[]]) =>
    value<v.attachment<M>, v.attachment<M> | Blob>(
        IRType.attachment({
            checks: [mediaTypeCheck(mediaTypes)],
        })
    );

/** A release pin is an ordinary, serializable value. The host checks
 * installer approval and generation when allocating and using an instance. */
export function moduleReference<const M extends TypedModuleSignature>(signature: M) {
    type Pin = Pick<ModuleReference, "name" | "release" | "generation">;
    return { ...value<ModuleReference<M>, Pin>(moduleReferenceType()), module: signature };
}

/** A dynamic reference stores the target ID on each handle. */
export function ontologyReference(): Value<v.OntologyReference> & {
    readonly ir: { readonly kind: "ontologyReference" };
};
/** A schema pins the target ID and preserves its model for typed clients. */
export function ontologyReference<const T extends OntologyIR>(
    target: T
): Value<
    v.OntologyReference<
        T["id"] & string,
        T extends TypedOntology<infer O extends OntologyDefinition> ? O : OntologyDefinition
    >
> & {
    readonly ir: {
        readonly kind: "ontologyReference";
        readonly value: { readonly ontology: T["id"] & string };
    };
    readonly target: T;
};
export function ontologyReference(target?: OntologyIR) {
    if (typeof target === "string") throw new TypeError("Expected an ontology schema or no target.");
    const ir =
        target === undefined
            ? IRType.ontologyReference()
            : IRType.ontologyReference({ ontology: referenceTarget(target) });
    return { ...value<v.OntologyReference>(ir), ir, ...(target && { target }) };
}

/** Publication is an installation resource. It cannot be granted by
 * accepting an arbitrary record or a user-supplied callback URL. */
export const ingressAuthorityReference = () => ({ resource: "ingressAuthorityReference" }) as const;
export const ingressReference = () => ({ resource: "ingressReference" }) as const;

/** An installation input that can issue grants. This is never a data property. */
export const egressAuthorityReference = () => ({ resource: "egressAuthorityReference" }) as const;

/** On an object, name the issuing slot. On an import the field name
 * supplies the slot. Network policy belongs to the issued grant. */
export function egressReference<const N extends string = "egress">(
    name?: N
): Value<v.EgressReference<N>> & EgressRequirement {
    if (name !== undefined && (typeof name !== "string" || !name.trim() || name !== name.trim()))
        throw new TypeError("Expected an egress slot name.");
    const ir = IRType.egressReference({ egress: name ?? "egress" });
    return { ...value<v.EgressReference<N>>(ir), ir };
}
/** Keep the target in the type so a declared account can be looked up in a program. */
type Target<N extends string> = {
    readonly ir: { readonly kind: "objectReference"; readonly value: { readonly objectType: N } };
};
export function objectReference<const N extends string>(object: N, key?: "string"): Value<string> & Target<N>;
export function objectReference<const N extends string>(object: N, key: "integer"): Value<number> & Target<N>;
export function objectReference<const N extends string, T extends string | number>(
    object: N,
    key: Value<T>
): Value<T> & Target<N>;
export function objectReference(
    object: string,
    key: "string" | "integer" | Value<string | number> = "string"
): Value<string | number> {
    if (typeof key !== "string") {
        if (key.ir.kind !== "reference") throw new TypeError("Expected a named key reference for " + object);
        return {
            ...value<string | number>(IRType.objectReference(object)),
            dependencies: [...key.dependencies, { object, key: { reference: key.ir.value.name } }],
        };
    }
    return { ...value<string | number>(IRType.objectReference(object)), dependencies: [{ object, key }] };
}

/** A stream describes the lifetime of a call. Only a function can return one. */
export interface StreamResult<A> {
    readonly ir: TypeDef;
    readonly dependencies: readonly Dependency[];
    readonly Item: A;
}
export const stream = <A>(item: Value<A, unknown>): StreamResult<A> =>
    ({
        ir: IRType.stream(item.ir),
        dependencies: item.dependencies,
    }) as StreamResult<A>;
export const list = <A, I>(item: Value<A, I>, options?: Options<A[]>) =>
    value<A[], I[]>(IRType.list({ elementType: item.ir, ...checked(options) }), [item]);
export const map = <A, I>(item: Value<A, I>, key: Value<string> = string()) =>
    value<Record<string, A>, Record<string, I>>(IRType.map({ keyType: key.ir, valueType: item.ir }), [
        key,
        item,
    ]);
export const optional = <A, I>(item: Value<A, I>) => ({
    ...value<A | undefined, I | undefined>(IRType.optional(item.ir), [item]),
    optional: true as const,
});
export const encrypted = <A>(item: Value<A>) => value<v.Encrypted<A>>(IRType.encrypted(item.ir), [item]);
export const result = <A, I, B, J>(ok: Value<A, I>, err: Value<B, J>) =>
    value<v.Result<A, B>, v.Result<I, J>>(IRType.result({ okType: ok.ir, errType: err.ir }), [ok, err]);
export const union = <const V extends Fields>(variants: V) =>
    value<v.Union<{ [K in keyof V]: V[K]["Type"] }>, v.Union<{ [K in keyof V]: V[K]["Input"] }>>(
        IRType.union(Object.entries(variants).map(([name, item]) => ({ name, type: item.ir }))),
        Object.values(variants)
    );

/** Bare types and field metadata share one normalization boundary. */
type Entry =
    | Value
    | (Omit<FieldOptions, "defaultValue"> & {
          name?: never;
          nominal?: never;
          type: Value;
          defaultValue?: Expr<unknown>;
      });
type Entries = Record<string, Entry>;
type FieldType<E> = E extends { type: infer T extends Value } ? T : E;
type Checked<F extends Entries, Action extends boolean = false> = {
    [K in keyof F]: F[K] extends { type: infer T extends Value }
        ? { defaultValue?: Action extends true ? Expr<T["Type"]> : never }
        : unknown;
};
type Normalized<F extends Entries> = {
    [K in keyof F]: FieldType<F[K]> &
        (F[K] extends { defaultValue: Expr<unknown> } ? { options: { defaultValue: Expression } } : unknown);
};
function normalize<F extends Entries>(entries: F): Normalized<F> {
    return Object.fromEntries(
        Object.entries(entries).map(([name, item]) => {
            if (!("type" in item)) return [name, item];
            if ("name" in item || "nominal" in item)
                throw new TypeError("Use reference(name) for a named type");
            const { type, defaultValue, ...metadata } = item;
            return [
                name,
                {
                    ...type,
                    options: { ...metadata, ...(defaultValue && { defaultValue: defaultValue[exprIr] }) },
                },
            ];
        })
    ) as Normalized<F>;
}
type Simplify<T> = { [K in keyof T]: T[K] };
// A field supplied by a conditional spread can be absent from the schema.
// When present, its value type comes from the declaration on that branch.
type OptionalKeys<F extends Fields, Action extends boolean> = {
    [K in keyof F]-?: undefined extends F[K]
        ? K
        : F[K] extends { optional: true }
          ? K
          : Action extends true
            ? F[K] extends { options: { defaultValue: Expression } }
                ? K
                : never
            : never;
}[keyof F];
export type Shape<
    F extends Fields,
    Mode extends "Type" | "Input" = "Type",
    Action extends boolean = false,
> = Simplify<
    {
        -readonly [K in Exclude<keyof F, OptionalKeys<F, Action>>]: F[K][Mode];
    } & {
        -readonly [K in OptionalKeys<F, Action>]?: Required<F>[K] extends { optional: true }
            ? Exclude<Required<F>[K][Mode], undefined> | (Action extends true ? null : never)
            : Required<F>[K][Mode];
    }
>;

function fields(source: Fields, action = false) {
    return Object.entries(source).map(([name, item]) => {
        if (!action && item.options?.defaultValue !== undefined)
            throw new TypeError("Only action parameters can declare defaults");
        return { name, displayName: name, ...item.options, type: item.ir };
    });
}
export function struct<const F extends Entries>(
    members: F & Checked<NoInfer<F>>,
    options?: Options<Shape<Normalized<NoInfer<F>>>>
) {
    const normalized = normalize<F>(members);
    return value<Shape<Normalized<F>>, Shape<Normalized<F>, "Input">>(
        IRType.struct({ fields: fields(normalized), ...checked(options) }),
        Object.values(normalized)
    );
}

/** Portable trigger data. Query selections are decoded against the query
 * schema and the target ontology before a handle can be issued. */
export const subscriptionDefinition = () =>
    value<import("./subscriptions.js").SubscriptionDefinition>(
        struct({
            kind: oneOf(["onEnter", "onChange", "onExit", "onSchedule", "once"]),
            at: optional(string()),
            timeoutMs: optional(double()),
            actionType: string(),
            query: optional(struct({ select: list(unknown()), inputs: optional(list(unknown())) })),
            key: optional(string()),
            concurrency: optional(integer()),
            includeExisting: optional(boolean()),
            intervalMs: optional(double()),
            onResult: optional(struct({ actionType: string(), parameters: optional(map(unknown())) })),
            parameters: optional(map(unknown())),
        }).ir
    );

type TypeOptions = Omit<NamedTypeDef, "name" | "type">;
type Declaration = Value | (TypeOptions & { type: Value });
type Types = Record<string, Declaration>;
export function namedType<const T extends Value, const O extends TypeOptions = {}>(
    type: T,
    options?: O & Record<Exclude<keyof O, keyof TypeOptions>, never>
) {
    return { ...options, type } as O & { type: T };
}
type Referred<
    D extends Declaration,
    K extends "Type" | "Input",
    Id extends string,
    Name extends string,
> = D extends { type: infer V extends Value }
    ? D extends { nominal: true }
        ? v.Nominal<V[K], Id, Name>
        : V[K]
    : D extends Value
      ? D[K]
      : never;

/** For references in separately declared fragments. Scoped builders bind the map for you. */
export function reference<
    const T extends Types,
    N extends keyof T & string,
    const Id extends string = string,
>(types: T, name: N, ...scope: T[N] extends { nominal: true } ? [ontologyId: Id] : [ontologyId?: Id]) {
    return bindReference(types, name, scope[0]);
}
function bindReference<T extends Types, N extends keyof T & string, Id extends string>(
    types: T,
    name: N,
    id?: Id
) {
    const declaration = types[name];
    if (!Object.hasOwn(types, name) || !declaration) throw new TypeError("Unknown named type " + name);
    const nominal = "nominal" in declaration && declaration.nominal;
    if (nominal && !id) throw new TypeError("A nominal reference requires an ontology ID.");
    return {
        ...value<Referred<T[N], "Type", Id, N>, Referred<T[N], "Input", Id, N>>(IRType.reference(name)),
        dependencies: [{ name, declaration, origin: nominal ? id : undefined }],
    };
}
function typeBindings<T extends Types, Id extends string>(types: T, id?: Id) {
    return { reference: <N extends keyof T & string>(name: N) => bindReference(types, name, id) };
}

type ObjectOptions = Partial<Omit<ObjectTypeDef, "name" | "properties" | "primaryKey" | "title">>;
export type ObjectSchema = {
    fields: Fields;
    options: ObjectOptions & { primaryKey: string; title?: string };
};
type KeyField<F extends Fields> = {
    [K in keyof F]: F[K]["Type"] extends string | number ? K : never;
}[keyof F] &
    string;
export function objectType<const F extends Entries, const K extends KeyField<Normalized<F>>>({
    properties,
    ...options
}: ObjectOptions & { properties: F & Checked<NoInfer<F>>; primaryKey: K; title?: keyof F & string }) {
    return { fields: normalize<F>(properties), options };
}

type ActionOptions = Partial<Omit<ActionTypeDef, "name" | "parameters" | "returnType">> & {
    returnType?: Value;
};
type FunctionOptions = Partial<Omit<FunctionDef, "name" | "parameters" | "returnType">> & {
    returnType: Value | StreamResult<unknown>;
};
type Inputs<F extends Fields> = {
    [K in keyof F]: Ref<F[K]["Type"]> &
        (F[K] extends ObjectParameter<infer D> ? ObjectParameter<D> : unknown);
};
type Program<F extends Fields> = (inputs: Inputs<F>) => readonly ObjectEdit[];
/** The callback builds portable steps once. No user callback is sent to the replica. */
export function actionType<
    const F extends Entries,
    const O extends Omit<ActionOptions, "program" | "prediction" | "checks">,
    const Code extends string = never,
>({
    parameters,
    program,
    prediction,
    checks,
    ...options
}: O & {
    parameters: F & Checked<NoInfer<F>, true>;
    program?: Program<Normalized<NoInfer<F>>>;
    prediction?: false | Program<Normalized<NoInfer<F>>>;
    checks?: readonly (Omit<Test<Inputs<Normalized<NoInfer<F>>>>, "code"> & { code?: Code })[];
}) {
    const fields = normalize<F>(parameters);
    const compile = (build: Program<Normalized<NoInfer<F>>>) =>
        atomicProgram(build(inputReferences(Object.keys(fields), fields) as Inputs<Normalized<F>>));
    // An explicit empty set can request removal of managed criteria. Omission
    // leaves an existing external action's checks outside this declaration.
    const rules =
        checks !== undefined
            ? lowerChecks(checks, inputReferences(Object.keys(fields), fields) as Inputs<Normalized<F>>)
            : undefined;
    return {
        fields,
        options: {
            ...(rules && { checks: rules as (Omit<Check, "code"> & { code?: NoInfer<Code> })[] }),
            ...options,
            ...(program && { program: compile(program) }),
            ...(prediction !== undefined && {
                prediction: prediction === false ? atomicProgram([]) : compile(prediction),
            }),
        },
    };
}
export function functionSignature<const F extends Entries, const O extends FunctionOptions>({
    parameters,
    ...options
}: O & { parameters: F & Checked<NoInfer<F>> }) {
    return { fields: normalize<F>(parameters), options };
}

type Calls<O> = Record<string, { fields: Fields; options: O }>;
type ReferenceTargets<F extends Fields> = {
    -readonly [K in keyof F as F[K] extends Target<string> ? K : never]: F[K] extends Target<infer N>
        ? N
        : never;
};
type DomainCode<O> = O extends { checks?: (infer C)[] }
    ? C extends { code?: infer K }
        ? Extract<K, string>
        : never
    : never;
type CallSignature<C extends Calls<ActionOptions | FunctionOptions>[string], A extends boolean> = {
    parameters: Shape<C["fields"], "Type", A>;
    returnType: C["options"] extends { returnType: StreamResult<infer R> }
        ? R
        : C["options"] extends { returnType: Value<infer R, unknown> }
          ? R
          : void;
} & ([DomainCode<C["options"]>] extends [never] ? {} : { errorCode: DomainCode<C["options"]> }) &
    (A extends true
        ? keyof ReferenceTargets<C["fields"]> extends never
            ? {}
            : { objectParameters: ReferenceTargets<C["fields"]> }
        : {}) &
    (C["options"] extends { returnType: StreamResult<unknown> } ? { stream: true } : {}) &
    (Shape<C["fields"], "Input", A> extends Shape<C["fields"], "Type", A>
        ? {}
        : { inputParameters: Shape<C["fields"], "Input", A> });
type Signature<C extends Calls<ActionOptions | FunctionOptions>, A extends boolean> = {
    -readonly [K in keyof C]: CallSignature<Required<C>[K], A>;
};
type Objects = Record<string, ObjectSchema>;
type Links<L extends readonly LinkTypeDef[], K> = {
    [D in L[number] as D["source"]["objectType"] extends K ? D["target"]["name"] : never]: {
        objectType: D["target"]["objectType"];
        cardinality: "one";
    };
} & {
    [D in L[number] as D["target"]["objectType"] extends K ? D["source"]["name"] : never]: {
        objectType: D["source"]["objectType"];
        cardinality: D["cardinality"];
    };
};

export type LinkModel<L extends readonly LinkTypeDef[], O> = {
    -readonly [K in O & PropertyKey as keyof Links<L, K> extends never ? never : K]: Simplify<Links<L, K>>;
};

export type TypedOntology<
    O = OntologyDefinition,
    Named = unknown,
    Id extends string = string,
    L extends readonly LinkTypeDef[] = readonly LinkTypeDef[],
> = OntologyIR & {
    readonly linkTypes: L;
    readonly id?: Id;
    /** Type-only witness for clients. The emitted object is plain, portable IR. */
    readonly Type: O;
    readonly Types: Named;
};
type Account = Value<string | number | undefined, unknown>;
type CallerExpression<B extends Objects, U extends Account> = [U] extends [never]
    ? never
    : () => Expr<U["Type"]> &
          (U extends Target<infer N extends keyof B & string> ? UserReference<B[N]> : unknown);
type Caller<C, U> = [U] extends [never] ? C : C & (undefined extends U ? { user?: U } : { user: U });
function bindings<B extends Objects, T extends Types, Id extends string, U extends Account>(
    objects: B,
    types: NamedTypeDef[],
    declarations: T,
    id?: Id
) {
    return {
        ...typeBindings(declarations, id),
        user: userExpression as CallerExpression<B, U>,
        objectReference<N extends keyof B & string>(this: void, name: N) {
            const def = objects[name];
            const pk = def?.fields[def.options.primaryKey];
            const key = pk && resolveType({ types }, pk.ir).kind;
            if (!pk || (key !== "string" && key !== "integer"))
                throw new TypeError("Expected a string or integer primary key for " + name);
            const field =
                pk.ir.kind === "reference"
                    ? objectReference(name, pk as Value<string | number>)
                    : key === "integer"
                      ? objectReference(name, key)
                      : objectReference(name);
            return { ...field, lookupFields: def.fields } as unknown as Value<
                B[N]["fields"][B[N]["options"]["primaryKey"]]["Type"]
            > &
                Target<N> &
                ObjectParameter<B[N]>;
        },
        createObject: createFor<B>(),
    };
}

type Definition<
    B extends Objects,
    A extends Calls<ActionOptions>,
    F extends Calls<FunctionOptions>,
    L extends readonly LinkTypeDef[],
    C extends Record<string, unknown>,
    P extends OntologyIR["policy"],
> = {
    context: C;
    objectTypes: {
        -readonly [K in keyof B]: {
            primaryKey: B[K]["options"]["primaryKey"];
            properties: Shape<B[K]["fields"]>;
            readable: Readable<P, K, B[K]["fields"]> | B[K]["options"]["primaryKey"];
        };
    };
    linkTypes: LinkModel<L, keyof B>;
    actionTypes: Signature<A, true>;
    functions: Signature<F, false>;
};
type Grants = TypedQuery<unknown> | Readonly<Record<string, TypedQuery<unknown>>>;
type Rule = { check: Operand<boolean, "row">; additionalObjects?: Grants };
type Policy<A extends Calls<ActionOptions>, F extends Calls<FunctionOptions>, G extends Grants = Grants> = {
    objects: G;
    actions?: {
        [N in keyof A]?: (inputs: Inputs<A[N]["fields"]>) => Rule & {
            bind?: { [K in keyof A[N]["fields"]]?: Operand<A[N]["fields"][K]["Type"], "row"> };
        };
    };
    functions?: { [N in keyof F]?: (inputs: Inputs<F[N]["fields"]>) => Rule };
};

function compilePolicy(
    policy: Policy<Calls<ActionOptions>, Calls<FunctionOptions>>,
    ir: OntologyIR,
    actions?: Calls<ActionOptions>,
    functions?: Calls<FunctionOptions>
): NonNullable<OntologyIR["policy"]> {
    const grants = (q: Grants) => compileQuery(q, { ir, entityMode: true }).document;
    const inputs = (name: string, operation?: { fields: Fields }) => {
        if (!operation) throw new TypeError("Unknown policy operation: " + name);
        return inputReferences<Record<string, unknown>>(Object.keys(operation.fields), operation.fields);
    };
    const condition = ({ check, additionalObjects }: Rule) => ({
        check: lower(check),
        ...(additionalObjects && { additionalObjects: grants(additionalObjects) }),
    });
    return {
        objects: grants(policy.objects),
        ...(policy.actions && {
            actions: Object.entries(policy.actions).map(([actionType, build]) => {
                const rule = build!(inputs(actionType, actions?.[actionType]));
                return {
                    actionType,
                    ...condition(rule),
                    ...(rule.bind && {
                        bind: Object.entries(rule.bind).map(([parameter, value]) => ({
                            parameter,
                            expression: lower(value),
                        })),
                    }),
                };
            }),
        }),
        ...(policy.functions && {
            functions: Object.entries(policy.functions).map(([name, build]) => ({
                function: name,
                ...condition(build!(inputs(name, functions?.[name]))),
            })),
        }),
    };
}

export function ontology<
    const Id extends string = string,
    const T extends Types = {},
    const B extends Objects = {},
    const A extends Calls<ActionOptions> = {},
    const F extends Calls<FunctionOptions> = {},
    const L extends readonly LinkTypeDef[] = [],
    C extends Record<string, unknown> = Record<never, never>,
    U extends Account = never,
    const P extends OntologyIR["policy"] = undefined,
    const G extends Grants = never,
>(options: {
    /** Stable identity of this logical ontology across revisions and deployments. */
    id?: Id;
    types?: T;
    objectTypes?: B | ((scope: ReturnType<typeof typeBindings<T, Id>>) => B);
    actionTypes?: A | ((scope: ReturnType<typeof bindings<B, T, Id, U>>) => A);
    functions?: F | ((scope: ReturnType<typeof bindings<B, T, Id, U>>) => F);
    linkTypes?: L;
    /** The authenticated caller's stable id or object reference. */
    user?: U;
    context?: Omit<ContextDef, "type"> & { type: Value<C, unknown> };
    policy?:
        | P
        | ((scope: {
              query: QueryBuilder<
                  Extract<Definition<B, A, F, L, Caller<C, U["Type"]>, undefined>, OntologyDefinition>
              >;
              user: CallerExpression<B, U>;
          }) => Policy<A, F, G>);
    displayName?: string;
    description?: string;
}): TypedOntology<
    Definition<B, A, F, L, Caller<C, U["Type"]>, [G] extends [never] ? P : NonNullable<OntologyIR["policy"]>>,
    { [K in keyof T]: Referred<T[K], "Type", Id, K & string> },
    Id,
    L
> {
    const {
        types: declared = {} as T,
        objectTypes,
        actionTypes,
        functions: functionTypes,
        linkTypes: links,
        context,
        user,
        policy,
        ...metadata
    } = options;
    const dependencies: Dependency[] = [];
    const types = Object.entries(declared).map(([name, declaration]) => {
        const { type, ...options } = "type" in declaration ? declaration : { type: declaration };
        dependencies.push(...type.dependencies);
        return { ...options, name, type: type.ir };
    });
    const objects =
        typeof objectTypes === "function" ? objectTypes(typeBindings(declared, options.id)) : objectTypes;
    const scope = bindings<B, T, Id, U>(objects ?? ({} as B), types, declared, options.id);
    const actions = typeof actionTypes === "function" ? actionTypes(scope) : actionTypes;
    const functions = typeof functionTypes === "function" ? functionTypes(scope) : functionTypes;
    const record = (items: Fields, action = false) => {
        for (const item of Object.values(items)) dependencies.push(...item.dependencies);
        return fields(items, action);
    };
    const definition: OntologyIR = {
        ...metadata,
        types,
        linkTypes: [...(links ?? [])],
        objectTypes: Object.entries(objects ?? {}).map(([name, object]) => ({
            name,
            displayName: name,
            pluralDisplayName: name + "s",
            ...object.options,
            properties: record(object.fields),
        })),
        actionTypes: Object.entries(actions ?? {}).map(([name, action]) => {
            const { returnType, ...options } = action.options;
            dependencies.push(...(returnType?.dependencies ?? []));
            return {
                name,
                displayName: name,
                ...options,
                parameters: record(action.fields, true),
                ...(returnType && { returnType: returnType.ir }),
            };
        }),
        functions: Object.entries(functions ?? {}).map(([name, fn]) => {
            dependencies.push(...fn.options.returnType.dependencies);
            return {
                name,
                displayName: name,
                ...fn.options,
                parameters: record(fn.fields),
                returnType: fn.options.returnType.ir,
            };
        }),
    };
    if (user) {
        dependencies.push(...user.dependencies);
        definition.user = user.ir;
    }
    if (context) {
        dependencies.push(...context.type.dependencies);
        definition.context = { ...context, type: context.type.ir };
    }
    if (typeof policy === "function") {
        const rules = policy({
            query: queryBuilder<
                Extract<Definition<B, A, F, L, Caller<C, U["Type"]>, undefined>, OntologyDefinition>
            >(),
            user: scope.user,
        });
        definition.policy = compilePolicy(
            rules as Policy<Calls<ActionOptions>, Calls<FunctionOptions>>,
            definition,
            actions,
            functions
        );
    } else if (policy) definition.policy = policy;
    const byName = new Map(definition.objectTypes.map((obj) => [obj.name, obj]));
    for (const dep of dependencies) {
        if (!("object" in dep)) {
            if (dep.origin !== undefined && dep.origin !== options.id)
                throw new TypeError("Named type belongs to another ontology: " + dep.name);
            if (declared[dep.name] !== dep.declaration)
                throw new TypeError("Declare the referenced named type in types: " + dep.name);
        } else {
            const target = byName.get(dep.object);
            const pk = target?.properties.find((p) => p.name === target.primaryKey);
            if (typeof dep.key === "object") {
                if (pk?.type.kind !== "reference" || pk.type.value.name !== dep.key.reference)
                    throw new TypeError("Expected " + dep.key.reference + " key for " + dep.object);
                continue;
            }
            if (pk?.type.kind === "reference") {
                const type = declared[pk.type.value.name];
                if (type && "nominal" in type && type.nominal)
                    throw new TypeError("Use the named key reference for " + dep.object);
            }
            if (!pk || resolveType(definition, pk.type).kind !== dep.key)
                throw new TypeError("Expected " + dep.key + " key for " + dep.object);
        }
    }
    const checked = validate(definition);
    if (checked.kind === "err") throw new TypeError(checked.value.map((i) => i.message).join("\n"));
    return definition as TypedOntology<
        Definition<
            B,
            A,
            F,
            L,
            Caller<C, U["Type"]>,
            [G] extends [never] ? P : NonNullable<OntologyIR["policy"]>
        >,
        { [K in keyof T]: Referred<T[K], "Type", Id, K & string> },
        Id,
        L
    >;
}
