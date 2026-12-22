import { TypeDef as IRType, StringConstraint, AttachmentContentConstraint } from "./ir/generated/builders.js";
import { validate } from "./ir/validate.js";
import { createFor, type ObjectParameter } from "./program.js";
import { exprIr, inputReferences, type Expr, type Ref } from "./query/typed.js";
import { resolveType } from "./utils/types.js";
import type { ActionLogicStep } from "./ir/generated/types.js";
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
    TypeDef,
} from "./ir/generated/types.js";
import type { OntologyDefinition } from "./model.js";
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
type Dependency = NamedTypeDef | { object: string; key: "string" | "integer" };
type FieldOptions = Partial<Omit<ActionParameterDef, "type" | "name">>;
type Fields = Record<string, Value>;
const value = <A, Input = A>(ir: TypeDef, children: Value[] = []): Value<A, Input> => {
    const dependencies: readonly Dependency[] = children.flatMap((c) => c.dependencies);
    return { ir, dependencies } as Value<A, Input>;
};

type StringValue<T> = T extends {
    constraint: { kind: "enum"; value: { options: Array<{ value: infer S extends string }> } };
}
    ? S
    : string;
export const string = <const T extends StringTypeDef = {}>(options?: T) =>
    value<StringValue<T>>(IRType.string(options ?? {}));
export const enumOf = <const S extends string>(values: readonly [S, ...S[]]) =>
    value<S>(
        IRType.string({ constraint: StringConstraint.enum(values.map((value) => ({ value, label: value }))) })
    );
export const integer = () => value<number>(IRType.integer());
export const float = () => value<number>(IRType.float());
export const double = () => value<number>(IRType.double());
export const boolean = () => value<boolean>(IRType.boolean());
export const date = () => value<v.date>(IRType.date());
export const timestamp = () => value<v.timestamp>(IRType.timestamp());
export const geopoint = () => value<v.geopoint>(IRType.geopoint());
export const unknown = () => value<unknown>(IRType.unknown());
export const attachment = (options: AttachmentTypeDef = {}) =>
    value<v.attachment, v.attachment | Blob>(IRType.attachment(options));
export const image = <const M extends ImageMediaType>(mediaTypes: readonly [M, ...M[]]) =>
    value<v.attachment<M>, v.attachment<M> | Blob>(
        IRType.attachment({
            constraint: { content: AttachmentContentConstraint.image({ mediaTypes: [...mediaTypes] }) },
        })
    );

export function objectReference(object: string, key?: "string"): Value<string>;
export function objectReference(object: string, key: "integer"): Value<number>;
export function objectReference(
    object: string,
    key: "string" | "integer" = "string"
): Value<string | number> {
    return { ...value<string | number>(IRType.objectReference(object)), dependencies: [{ object, key }] };
}

export const list = <A, I>(item: Value<A, I>) => value<A[], I[]>(IRType.list(item.ir), [item]);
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

/** Metadata belongs to the field (or parameter), never to its underlying value type. */
export function property<T extends Value>({
    type,
    ...options
}: { type: T } & Omit<FieldOptions, "defaultValue">) {
    return { ...type, options };
}
export function parameter<T extends Value>(
    options: { type: T; defaultValue: Expr<NoInfer<T["Type"]>> } & Omit<FieldOptions, "defaultValue">
): T & { options: FieldOptions & { defaultValue: Expression } };
export function parameter<T extends Value>(
    options: { type: T } & Omit<FieldOptions, "defaultValue">
): T & { options: FieldOptions };
export function parameter<T extends Value>({
    type,
    defaultValue,
    ...options
}: { type: T; defaultValue?: Expr<unknown> } & Omit<FieldOptions, "defaultValue">) {
    return { ...type, options: { ...options, ...(defaultValue && { defaultValue: defaultValue[exprIr] }) } };
}
type Simplify<T> = { [K in keyof T]: T[K] };
type OptionalKeys<F extends Fields, Action extends boolean> = {
    [K in keyof F]: F[K] extends { optional: true }
        ? K
        : Action extends true
          ? F[K] extends { options: { defaultValue: Expression } }
              ? K
              : never
          : never;
}[keyof F];
type Shape<
    F extends Fields,
    Mode extends "Type" | "Input" = "Type",
    Action extends boolean = false,
> = Simplify<
    {
        -readonly [K in Exclude<keyof F, OptionalKeys<F, Action>>]: F[K][Mode];
    } & {
        -readonly [K in OptionalKeys<F, Action>]?: F[K] extends { optional: true }
            ? Exclude<F[K][Mode], undefined> | (Action extends true ? null : never)
            : F[K][Mode];
    }
>;

function fields(source: Fields, action = false) {
    return Object.entries(source).map(([name, item]) => {
        if (!action && item.options?.defaultValue !== undefined)
            throw new TypeError("Only action parameters can declare defaults");
        return { name, displayName: name, ...item.options, type: item.ir };
    });
}
export const struct = <const F extends Fields>(members: F) =>
    value<Shape<F>, Shape<F, "Input">>(IRType.struct(fields(members)), Object.values(members));

/** Reachable named types are collected once, even through several nested fields. */
export function named<A, I>(
    name: string,
    type: Value<A, I>,
    options: Omit<NamedTypeDef, "name" | "type"> = {}
): Value<A, I> {
    return {
        ...value<A, I>(IRType.ref(name)),
        dependencies: [...type.dependencies, { name, type: type.ir, ...options }],
    };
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
export function objectType<const F extends Fields, const K extends KeyField<F>>({
    properties,
    ...options
}: ObjectOptions & { properties: F; primaryKey: K; title?: keyof F & string }) {
    return { fields: properties, options };
}

type ActionOptions = Partial<Omit<ActionTypeDef, "name" | "parameters" | "returnType">> & {
    returnType?: Value;
};
type FunctionOptions = Partial<Omit<FunctionDef, "name" | "parameters" | "returnType">> & {
    returnType: Value;
};
type Inputs<F extends Fields> = {
    [K in keyof F]: Ref<F[K]["Type"]> &
        (F[K] extends ObjectParameter<infer D> ? ObjectParameter<D> : unknown);
};
type Program<F extends Fields> = (inputs: Inputs<F>) => readonly ActionLogicStep[];
/** The callback builds portable steps once. No user callback is sent to the replica. */
export function actionType<const F extends Fields, const O extends ActionOptions>({
    parameters,
    program,
    ...options
}: O & { parameters: F; program?: Program<NoInfer<F>> }) {
    if (program && options.logic) throw new TypeError("Choose either program or raw logic");
    const logic = program?.(inputReferences(Object.keys(parameters)) as Inputs<F>);
    return { fields: parameters, options: { ...options, ...(logic && { logic: [...logic] }) } };
}
export function functionType<const F extends Fields, const O extends FunctionOptions>({
    parameters,
    ...options
}: O & { parameters: F }) {
    return { fields: parameters, options };
}

type Calls<O> = Record<string, { fields: Fields; options: O }>;
type Signature<C extends Calls<ActionOptions | FunctionOptions>, A extends boolean> = {
    -readonly [K in keyof C]: {
        parameters: Shape<C[K]["fields"], "Type", A>;
        returnType: C[K]["options"] extends { returnType: Value<infer R, unknown> } ? R : void;
    } & (Shape<C[K]["fields"], "Input", A> extends Shape<C[K]["fields"], "Type", A>
        ? {}
        : { inputParameters: Shape<C[K]["fields"], "Input", A> });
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

export type TypedOntology<O = OntologyDefinition> = OntologyIR & {
    /** Type-only witness for clients. The emitted object is plain, portable IR. */
    readonly Type: O;
};
function bindings<B extends Objects>(objects: B) {
    return {
        objectReference<N extends keyof B & string>(name: N) {
            const def = objects[name];
            const pk = def?.fields[def.options.primaryKey];
            const key =
                pk &&
                resolveType(
                    { types: pk.dependencies.filter((dep): dep is NamedTypeDef => !("object" in dep)) },
                    pk.ir
                ).kind;
            if (key !== "string" && key !== "integer")
                throw new TypeError("Expected a string or integer primary key for " + name);
            const field = key === "integer" ? objectReference(name, key) : objectReference(name);
            return field as unknown as Value<B[N]["fields"][B[N]["options"]["primaryKey"]]["Type"]> &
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
> = {
    context: C;
    objectTypes: {
        -readonly [K in keyof B]: {
            primaryKey: B[K]["options"]["primaryKey"];
            properties: Shape<B[K]["fields"]>;
        };
    };
    linkTypes: {
        -readonly [K in keyof B as keyof Links<L, K> extends never ? never : K]: Simplify<Links<L, K>>;
    };
    actionTypes: Signature<A, true>;
    functions: Signature<F, false>;
};
export function ontology<
    const B extends Objects = {},
    const A extends Calls<ActionOptions> = {},
    const F extends Calls<FunctionOptions> = {},
    const L extends readonly LinkTypeDef[] = [],
    C extends Record<string, unknown> = Record<string, unknown>,
>(options: {
    objectTypes?: B;
    actionTypes?: A | ((scope: ReturnType<typeof bindings<B>>) => A);
    functions?: F;
    linkTypes?: L;
    context?: Omit<ContextDef, "type"> & { type: Value<C, unknown> };
    policy?: OntologyIR["policy"];
    displayName?: string;
    description?: string;
}): TypedOntology<Definition<B, A, F, L, C>> {
    const { objectTypes: objects, actionTypes, functions, linkTypes: links, context, ...metadata } = options;
    const actions =
        typeof actionTypes === "function" ? actionTypes(bindings(objects ?? ({} as B))) : actionTypes;
    const dependencies: Dependency[] = [];
    const record = (items: Fields, action = false) => {
        for (const item of Object.values(items)) dependencies.push(...item.dependencies);
        return fields(items, action);
    };
    const definition: OntologyIR = {
        ...metadata,
        types: [],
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
                logic: [],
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
    if (context) {
        dependencies.push(...context.type.dependencies);
        definition.context = { ...context, type: context.type.ir };
    }
    const byName = new Map(definition.objectTypes.map((obj) => [obj.name, obj]));
    definition.types = [...new Set(dependencies)].filter((dep): dep is NamedTypeDef => !("object" in dep));
    for (const dep of dependencies) {
        if ("object" in dep) {
            const target = byName.get(dep.object);
            const pk = target?.properties.find((p) => p.name === target.primaryKey);
            if (!pk || resolveType(definition, pk.type).kind !== dep.key)
                throw new TypeError("Expected " + dep.key + " key for " + dep.object);
        }
    }
    const checked = validate(definition);
    if (checked.kind === "err") throw new TypeError(checked.value.map((i) => i.message).join("\n"));
    return definition as TypedOntology<Definition<B, A, F, L, C>>;
}
