import { o } from "./ir/generated/builders.js";
import { validate } from "./ir/validate.js";
import { resolveType } from "./utils/types.js";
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
    value<StringValue<T>>(o.string(options ?? {}));
export const enumeration = <const S extends string>(...values: readonly [S, ...S[]]) =>
    value<S>(
        o.string({ constraint: o.StringConstraint.enum(values.map((value) => ({ value, label: value }))) })
    );
export const integer = () => value<number>(o.integer());
export const float = () => value<number>(o.float());
export const double = () => value<number>(o.double());
export const boolean = () => value<boolean>(o.boolean());
export const date = () => value<v.date>(o.date());
export const timestamp = () => value<v.timestamp>(o.timestamp());
export const geopoint = () => value<v.geopoint>(o.geopoint());
export const unknown = () => value<unknown>(o.unknown());
export const attachment = (options: AttachmentTypeDef = {}) =>
    value<v.attachment, v.attachment | Blob>(o.attachment(options));
export const image = <const M extends ImageMediaType>(...mediaTypes: readonly [M, ...M[]]) =>
    value<v.attachment<M>, v.attachment<M> | Blob>(
        o.attachment({
            constraint: { content: o.AttachmentContentConstraint.image({ mediaTypes: [...mediaTypes] }) },
        })
    );

export function reference(object: string, key?: "string"): Value<string>;
export function reference(object: string, key: "integer"): Value<number>;
export function reference(object: string, key: "string" | "integer" = "string"): Value<string | number> {
    return { ...value<string | number>(o.objectReference(object)), dependencies: [{ object, key }] };
}

export const list = <A, I>(item: Value<A, I>) => value<A[], I[]>(o.list(item.ir), [item]);
export const map = <A, I>(item: Value<A, I>, key: Value<string> = string()) =>
    value<Record<string, A>, Record<string, I>>(o.map({ keyType: key.ir, valueType: item.ir }), [key, item]);
export const optional = <A, I>(item: Value<A, I>) => ({
    ...value<A | undefined, I | undefined>(o.optional(item.ir), [item]),
    optional: true as const,
});
export const encrypted = <A>(item: Value<A>) => value<v.Encrypted<A>>(o.encrypted(item.ir), [item]);
export const result = <A, I, B, J>(ok: Value<A, I>, err: Value<B, J>) =>
    value<v.Result<A, B>, v.Result<I, J>>(o.result({ okType: ok.ir, errType: err.ir }), [ok, err]);
export const union = <const V extends Fields>(variants: V) =>
    value<v.Union<{ [K in keyof V]: V[K]["Type"] }>, v.Union<{ [K in keyof V]: V[K]["Input"] }>>(
        o.union(Object.entries(variants).map(([name, item]) => ({ name, type: item.ir }))),
        Object.values(variants)
    );

/** Metadata belongs to the field (or parameter), never to its underlying value type. */
export const field = <T extends Value, const O extends FieldOptions>(type: T, options: O) => ({
    ...type,
    options,
});
export const withDefault = <T extends Value>(type: T, defaultValue: Expression) =>
    field(type, { ...type.options, defaultValue });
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
    value<Shape<F>, Shape<F, "Input">>(o.struct(fields(members)), Object.values(members));

/** Reachable named types are collected once, even through several nested fields. */
export function named<A, I>(
    name: string,
    type: Value<A, I>,
    options: Omit<NamedTypeDef, "name" | "type"> = {}
): Value<A, I> {
    return {
        ...value<A, I>(o.ref(name)),
        dependencies: [...type.dependencies, { name, type: type.ir, ...options }],
    };
}

type ObjectOptions = Partial<Omit<ObjectTypeDef, "name" | "properties" | "primaryKey" | "title">>;
type ObjectSchema = {
    fields: Fields;
    options: ObjectOptions & { primaryKey: string; title?: string };
};
type KeyField<F extends Fields> = {
    [K in keyof F]: F[K]["Type"] extends string | number ? K : never;
}[keyof F] &
    string;
export function objectType<const F extends Fields, const K extends KeyField<F>>(
    properties: F,
    options: ObjectOptions & { primaryKey: K; title?: keyof F & string }
) {
    return { fields: properties, options };
}

type ActionOptions = Partial<Omit<ActionTypeDef, "name" | "parameters" | "returnType">> & {
    returnType?: Value;
};
type FunctionOptions = Partial<Omit<FunctionDef, "name" | "parameters" | "returnType">> & {
    returnType: Value;
};
export const action = <const F extends Fields, const O extends ActionOptions = {}>(
    parameters: F,
    options?: O
) => ({ fields: parameters, options: options ?? ({} as O) });
export const fn = <const F extends Fields, const O extends FunctionOptions>(parameters: F, options: O) => ({
    fields: parameters,
    options,
});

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

export type TypedOntology<O = OntologyDefinition, Keys = Record<string, string | number>> = OntologyIR & {
    /** Type-only witness for clients. The emitted object is plain, portable IR. */
    readonly Type: O;
    readonly Keys: Keys;
};

type PrimaryKeys<B extends Objects> = {
    [K in keyof B]: B[K]["fields"][B[K]["options"]["primaryKey"]]["Type"];
};
type Definition<
    B extends Objects,
    A extends Calls<ActionOptions>,
    F extends Calls<FunctionOptions>,
    L extends readonly LinkTypeDef[],
    C extends Record<string, unknown>,
> = {
    context: C;
    objectTypes: { -readonly [K in keyof B]: Shape<B[K]["fields"]> };
    links: { -readonly [K in keyof B]: Simplify<Links<L, K>> };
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
    objects?: B;
    actions?: A;
    functions?: F;
    links?: L;
    context?: Omit<ContextDef, "type"> & { type: Value<C, unknown> };
    policy?: OntologyIR["policy"];
    displayName?: string;
    description?: string;
}): TypedOntology<Definition<B, A, F, L, C>, PrimaryKeys<B>> {
    const { objects, actions, functions, links, context, ...metadata } = options;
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
    return definition as TypedOntology<Definition<B, A, F, L, C>, PrimaryKeys<B>>;
}
