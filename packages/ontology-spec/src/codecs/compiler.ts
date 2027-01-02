import { Schema } from "effect";
import { compileSubmission } from "../checks.js";
import { valueChecks } from "../ir/choices.js";
import { cloneDefinition } from "../ir/clone.js";
import { nestedEncryptedIssues } from "../ir/encrypted.js";
import { ImageMediaTypeOptions } from "../ir/generated/constants.js";
import { valueCheck } from "./checks.js";
import {
    Encrypted,
    HandleSource,
    OntologyReference,
    Subscription,
    EgressReference,
    Result,
    TemporalDate,
    TemporalTimestamp,
    Unknown,
} from "./codecs.js";
import { structScope } from "./struct.js";
import type { TypedOntology } from "../author.js";
import type { FieldDef, OntologyIR, TypeDef } from "../ir/generated/types.js";

type ValueCodec = Schema.Codec<unknown, unknown>;
type ObjectCodec = Schema.Codec<Record<string, unknown>, Record<string, unknown>>;

export interface CompiledEffectSchemas {
    /** Compile a query input or another ad-hoc struct against this
     * definition's resolved references. Never adds a named type. */
    readonly struct: (fields: readonly FieldDef[]) => ObjectCodec;
    readonly namedSchemas: Readonly<Record<string, ValueCodec>>;
    readonly objectSchemas: Readonly<Record<string, ObjectCodec>>;
    readonly submissionIssues: (
        name: string,
        parameters: Record<string, unknown>,
        known?: readonly string[]
    ) => readonly import("../utils/validation.js").ValidationIssue[];
    readonly actionParameterSchemas: Readonly<Record<string, ObjectCodec>>;
    readonly functionParameterSchemas: Readonly<Record<string, ObjectCodec>>;
    readonly actionReturnSchemas: Readonly<Record<string, ValueCodec>>;
    readonly functionReturnSchemas: Readonly<Record<string, ValueCodec>>;
}

// Opening one native route compiles the same definition for its server, replica,
// policy and each view. Definitions are immutable once in use, so share the
// compiled codecs per definition object. Failures are not cached.
const compiled = new WeakMap<OntologyIR, CompiledEffectSchemas>();
/**
 * Construct codecs directly from runtime IR, without evaluating generated code.
 * Like Schema constructors, invalid definitions throw during setup. Generated
 * codecs additionally supply named static TypeScript types. Results are cached
 * per definition object; do not mutate a definition after compiling it.
 */
export function compileEffectSchemas(source: OntologyIR): CompiledEffectSchemas {
    let schemas = compiled.get(source);
    if (!schemas) {
        schemas = compile(source);
        compiled.set(source, schemas);
    }
    return schemas;
}
/** Validate an SDK value with the same codec used at the ontology boundary.
 * Round-trip to the portable representation even for nested Effect results. */
export function checkType<Named, K extends keyof Named & string>(
    definition: TypedOntology<unknown, Named>,
    name: K,
    value: unknown
): Named[K] {
    const { namedSchemas } = compileEffectSchemas(definition);
    const schema = namedSchemas[name];
    if (!Object.hasOwn(namedSchemas, name) || !schema) throw new TypeError("Unknown named type " + name);
    return Schema.encodeSync(schema)(Schema.decodeUnknownSync(schema)(value)) as Named[K];
}

/** Compile a record in isolation. Only follow named types and object keys it
 * can read. Full ontology setup still checks all declarations eagerly. A
 * scalar query input never needs a registry of the application's actions. */
export function compileEffectStruct(source: OntologyIR, fields: readonly FieldDef[]): ObjectCodec {
    const schemas = compiled.get(source) ?? compileEffectSchemas(structScope(source, fields));
    return schemas.struct(fields);
}

function compile(source: OntologyIR): CompiledEffectSchemas {
    if (nestedEncryptedIssues(source).length)
        throw new TypeError("Encrypted values cannot contain another encrypted wrapper.");
    // Lazy references must not observe later edits to the caller's definitions.
    const ir = cloneDefinition(source);
    const objects = new Map(ir.objectTypes.map((object) => [object.name, object]));
    const definitions = new Map<string, TypeDef>();
    const schemas = new Map<string, ValueCodec>();
    const rendered = new Map<string, ValueCodec>();
    const add = (name: string, type: TypeDef) => {
        if (definitions.has(name)) throw new TypeError(`Duplicate ontology schema ${JSON.stringify(name)}.`);
        definitions.set(name, type);
        schemas.set(
            name,
            Schema.suspend(() => rendered.get(name)!)
        );
    };
    for (const type of ir.types) add(type.name, type.type);
    for (const object of ir.objectTypes)
        add(object.name, { kind: "struct", value: { fields: object.properties } });

    const struct = (fields: readonly FieldDef[]): ObjectCodec =>
        Schema.Struct(
            Object.fromEntries(
                fields.map((field) => [
                    field.name,
                    field.type.kind === "optional"
                        ? Schema.optional(render(field.type.value.type))
                        : render(field.type),
                ])
            )
        );
    const primaryKey = (name: string, seen: ReadonlySet<string>): ValueCodec => {
        const object = objects.get(name);
        const field = object?.properties.find((property) => property.name === object.primaryKey);
        if (!field)
            throw new TypeError(`Cannot resolve primary key for object reference ${JSON.stringify(name)}.`);
        const identity = `object:${name}`;
        if (seen.has(identity))
            throw new TypeError(`Circular object reference primary key for ${JSON.stringify(name)}.`);
        return keyType(field.type, new Set([...seen, identity]));
    };
    const keyType = (type: TypeDef, seen: ReadonlySet<string>): ValueCodec => {
        if (type.kind === "objectReference") return primaryKey(type.value.objectType, seen);
        if (type.kind === "reference") {
            const name = type.value.name;
            const definition = definitions.get(name);
            if (!definition) throw new TypeError(`Unknown ontology type ${JSON.stringify(name)}.`);
            const identity = `type:${name}`;
            if (seen.has(identity))
                throw new TypeError(`Circular object reference primary key through ${JSON.stringify(name)}.`);
            return keyType(definition, new Set([...seen, identity]));
        }
        return render(type);
    };
    const mapKey = (type: Extract<TypeDef, { kind: "string" }>) => {
        let key = Schema.String;
        for (const check of valueChecks(type) ?? []) key = key.check(valueCheck(check));
        return key;
    };
    const render = (type: TypeDef): ValueCodec => {
        let codec = base(type);
        for (const check of valueChecks(type) ?? []) codec = codec.check(valueCheck(check));
        return codec;
    };
    const base = (type: TypeDef): ValueCodec => {
        switch (type.kind) {
            case "string":
                return Schema.String;
            case "boolean":
                return Schema.Boolean;
            case "integer":
                return Schema.Number.check(Schema.isInt32());
            case "float":
            case "double":
                return Schema.Finite;
            case "date":
                return TemporalDate;
            case "timestamp":
                return TemporalTimestamp;
            case "geopoint":
                return Schema.Struct({ lat: Schema.Finite, lon: Schema.Finite });
            case "unknown":
                return Unknown;
            case "stream":
                throw new TypeError("A stream cannot be encoded as a value.");
            case "list":
                return Schema.mutable(Schema.Array(render(type.value.elementType)));
            case "map": {
                if (type.value.keyType.kind !== "string")
                    throw new TypeError("Effect schema compilation currently requires string map keys.");
                return Schema.Record(mapKey(type.value.keyType), render(type.value.valueType));
            }
            case "struct":
                return struct(type.value.fields);
            case "union":
                return Schema.Union(
                    type.value.variants.map((variant) =>
                        Schema.Struct({ kind: Schema.Literal(variant.name), value: render(variant.type) })
                    )
                );
            case "result":
                return Result(render(type.value.okType), render(type.value.errType));
            case "encrypted":
                return Encrypted(render(type.value.type));
            case "optional":
                return Schema.UndefinedOr(render(type.value.type));
            case "reference": {
                const schema = schemas.get(type.value.name);
                if (!schema) throw new TypeError(`Unknown ontology type ${JSON.stringify(type.value.name)}.`);
                return schema;
            }
            case "objectReference":
                return primaryKey(type.value.objectType, new Set());
            case "subscription":
                return Subscription;
            case "egressReference":
                return EgressReference(type.value.egress);
            case "ontologyReference":
                return OntologyReference(type.value.ontology);
            case "attachment": {
                const content = type.value.constraint?.content;
                return Schema.Struct({
                    id: Schema.String,
                    type: Schema.optional(
                        content?.kind === "image"
                            ? Schema.Literals(
                                  content.value.mediaTypes ??
                                      ImageMediaTypeOptions.map((option) => option.value)
                              )
                            : Schema.String
                    ),
                    source: Schema.optional(HandleSource),
                });
            }
        }
    };
    // Render every definition eagerly so broken unused definitions fail at setup.
    for (const [name, definition] of definitions) rendered.set(name, render(definition));

    const registry = <A>(entries: Iterable<readonly [string, A]>) =>
        Object.freeze(Object.fromEntries(entries));
    const uniqueRegistry = <A>(entries: readonly (readonly [string, A])[]) => {
        if (new Set(entries.map(([name]) => name)).size !== entries.length)
            throw new TypeError("Duplicate action or function schema name.");
        return registry(entries);
    };
    const checks = new Map(
        ir.actionTypes.flatMap((a) =>
            a.checks?.length ? [[a.name, compileSubmission(a.checks)] as const] : []
        )
    );
    const empty = struct([]);
    return Object.freeze({
        struct: (fields: readonly FieldDef[]) => {
            if (!fields.length) return empty;
            if (nestedEncryptedIssues(ir, fields).length)
                throw new TypeError("Encrypted values cannot contain another encrypted wrapper.");
            return struct(fields);
        },
        namedSchemas: registry(ir.types.map(({ name }) => [name, schemas.get(name)!] as const)),
        objectSchemas: registry(
            ir.objectTypes.map(({ name }) => [name, schemas.get(name)! as ObjectCodec] as const)
        ),
        submissionIssues: (name: string, parameters: Record<string, unknown>, known?: readonly string[]) =>
            checks.get(name)?.(parameters, known) ?? [],
        actionParameterSchemas: uniqueRegistry(
            ir.actionTypes.map(
                (action) =>
                    [
                        action.name,
                        Schema.Struct(
                            Object.fromEntries(
                                action.parameters.map((parameter) => {
                                    const optional = parameter.type.kind === "optional";
                                    const base = render(
                                        parameter.type.kind === "optional"
                                            ? parameter.type.value.type
                                            : parameter.type
                                    );
                                    return [
                                        parameter.name,
                                        optional
                                            ? Schema.optional(Schema.NullOr(base))
                                            : parameter.defaultValue !== undefined
                                              ? Schema.optional(base)
                                              : base,
                                    ];
                                })
                            )
                        ),
                    ] as const
            )
        ),
        actionReturnSchemas: uniqueRegistry(
            ir.actionTypes
                .filter((action) => action.returnType !== undefined)
                .map((action) => [action.name, render(action.returnType!)] as const)
        ),
        functionParameterSchemas: uniqueRegistry(
            ir.functions.map((query) => [query.name, struct(query.parameters)] as const)
        ),
        functionReturnSchemas: uniqueRegistry(
            ir.functions.map(
                (query) =>
                    [
                        query.name,
                        render(
                            query.returnType.kind === "stream"
                                ? query.returnType.value.elementType
                                : query.returnType
                        ),
                    ] as const
            )
        ),
    });
}
