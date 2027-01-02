import { cloneDefinition, valueChecks } from "@party-stack/ontology-spec";
import { compileEffectSchemas, compileEffectStruct, valueCheck } from "@party-stack/ontology-spec/effect";
import { hasAttachments, handleTypes } from "@party-stack/ontology-spec/utils";
import { Effect, Predicate, Schema } from "effect";
import { configurationError, type OntologyStorageError } from "../errors.js";
import { Table, type Key, type ReadTable } from "../model.js";
import { encodeValue } from "../storage/values.js";
import { mapSources } from "./references.js";
import type { ObjectTypeDef, OntologyIR, TypeDef } from "@party-stack/ontology-spec";

export type ObjectCodecs = Readonly<
    Record<string, Schema.Codec<Record<string, unknown>, Record<string, unknown>>>
>;
const ObjectTypeId: unique symbol = Symbol("OntologyObjectStore");
const StorageModelId: unique symbol = Symbol("OntologyStorageModel");
export interface ObjectStore<A, K extends Key = Key> {
    readonly name: string;
    readonly definition: ObjectTypeDef;
    readonly [ObjectTypeId]: { readonly value: A; readonly key: K };
}
export interface StorageModel<Objects = Readonly<Record<string, ObjectStore<unknown>>>> {
    readonly namespace: string;
    readonly objects: Objects;
    readonly [StorageModelId]: true;
}
type PrimaryKey<IR extends OntologyIR, N extends string> =
    Extract<IR["objectTypes"][number], { name: N }> extends { primaryKey: infer P extends string }
        ? P
        : string;
type ObjectKey<IR extends OntologyIR, N extends string, A> =
    string extends PrimaryKey<IR, N> ? Key : A[PrimaryKey<IR, N> & keyof A] & Key;
type ObjectsFor<IR extends OntologyIR, C extends ObjectCodecs> = {
    readonly [N in keyof C & string]: ObjectStore<C[N]["Type"], ObjectKey<IR, N, C[N]["Type"]>>;
};
/** The installer's private physical mapping; logical type names and table names
 * can change independently. */
export interface StorageLayout {
    readonly generation: number;
    readonly objects: Readonly<
        Record<
            string,
            {
                readonly table: string;
                readonly owner: string;
                /** Direct, same-type projections keep the original encoded field name. */
                readonly fields?: Readonly<Record<string, string>>;
            }
        >
    >;
}
export interface CompiledObject {
    readonly owner: string;
    readonly hasAttachments: boolean;
    readonly table: Table<Record<string, unknown>>;
    readonly project: (fields: readonly string[]) => ReadTable<Record<string, unknown>>;
    readonly key: (input: unknown) => Key;
    readonly encode: (value: unknown) => Record<string, unknown>;
    readonly decode: (value: unknown) => Record<string, unknown>;
}
export interface CompiledModel {
    readonly signature: string;
    readonly stamp: Table<{ signature: string }>;
    readonly ir: OntologyIR;
    readonly stores: ReadonlyMap<ObjectStore<unknown>, CompiledObject>;
}
const compiled = new WeakMap<StorageModel, CompiledModel>();
export function compiledModel(model: StorageModel): CompiledModel {
    const result = compiled.get(model);
    if (!result) throw new TypeError("Use makeStorageModel to construct a storage model.");
    return result;
}

// Presentation changes do not change storage identity. Keep all type constraints.
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
function typeIdentity(value: unknown): unknown {
    if (Array.isArray(value))
        // Comparison keys can be complete object definitions. Serialize each
        // once per list, preserving the exact ordering of existing stamps.
        return value
            .map((entry) => {
                const item = typeIdentity(entry);
                return { item, key: JSON.stringify(item) };
            })
            .sort((a, b) => compare(a.key, b.key))
            .map(({ item }) => item);
    if (Predicate.isObject(value)) {
        return Object.fromEntries(
            Object.entries(value)
                .filter(
                    ([key]) =>
                        ![
                            "description",
                            "deprecated",
                            "displayName",
                            "pluralDisplayName",
                            "label",
                            "icon",
                            "meta",
                            "suggestions",
                        ].includes(key)
                )
                .sort(([a], [b]) => compare(a, b))
                // Expressions are data. Never sort a path, or strip a literal
                // whose key happens to be named "label" or "description".
                .map(([key, entry]) => [
                    key,
                    key === "checks" && Array.isArray(entry)
                        ? entry.map(({ test }) => encodeValue(test))
                        : typeIdentity(entry),
                ])
        );
    }
    return value;
}
function primaryKeySchema(ir: OntologyIR, type: TypeDef, seen = new Set<string>()): Schema.Codec<Key> {
    let key: Schema.Codec<Key> | undefined;
    if (type.kind === "string") key = Schema.String;
    if (type.kind === "integer") key = Schema.Number.check(Schema.isInt32());
    if (type.kind === "float" || type.kind === "double") key = Schema.Finite;
    if (key) {
        for (const check of valueChecks(type) ?? []) key = key.check(valueCheck(check));
        return key;
    }
    let target: TypeDef | undefined;
    const name =
        type.kind === "reference"
            ? `type:${type.value.name}`
            : type.kind === "objectReference"
              ? `object:${type.value.objectType}`
              : undefined;
    if (name === undefined || seen.has(name))
        throw new TypeError("Ontology primary keys must resolve to required strings or numbers.");
    if (type.kind === "reference")
        target = ir.types.find((candidate) => candidate.name === type.value.name)?.type;
    if (type.kind === "objectReference") {
        const object = ir.objectTypes.find((candidate) => candidate.name === type.value.objectType);
        target = object?.properties.find((property) => property.name === object.primaryKey)?.type;
    }
    if (!target) throw new TypeError("Unresolved primary key type.");
    return primaryKeySchema(ir, target, new Set([...seen, name]));
}
function freezeDefinition(value: unknown, seen = new WeakSet<object>()): void {
    if (!Predicate.isObjectOrArray(value) || seen.has(value)) return;
    seen.add(value);
    for (const entry of Object.values(value)) freezeDefinition(entry, seen);
    Object.freeze(value);
}
/** Row codecs, hidden attachment owners and database indexes refer to one
 * physical row. Alias only known, distinct fields. A new field reusing an
 * earlier logical name must never decode an unrelated stored value. */
function fieldBinding(names: readonly string[], fields: Readonly<Record<string, string>> | undefined) {
    if (!fields) return;
    const physical = new Map(names.map((name) => [name, Object.hasOwn(fields, name) ? fields[name]! : name]));
    if (
        Object.keys(fields).some((name) => !physical.has(name)) ||
        new Set(physical.values()).size !== names.length
    )
        throw new TypeError("Invalid field binding.");
    const logical = new Map(Array.from(physical, ([name, key]) => [key, name]));
    const rename = (map: Map<string, string>, record: unknown) => {
        if (!record || typeof record !== "object" || Array.isArray(record))
            throw new TypeError("Invalid stored row.");
        return Object.fromEntries(
            Object.entries(record).flatMap(([name, value]) =>
                map.has(name) ? [[map.get(name)!, value]] : []
            )
        );
    };
    return {
        write: (record: unknown) => rename(physical, record),
        read: (record: unknown) => rename(logical, record),
    };
}
const Stamp = Schema.Struct({ signature: Schema.String });
export const definitionTable = (namespace: string) =>
    Table.make({
        name: JSON.stringify(["ontology", namespace, "model"]),
        codec: { encode: Schema.encodeSync(Stamp), decode: Schema.decodeUnknownSync(Stamp) },
    });

/** Derive runtime codecs or bind generated codecs to the existing ontology definitions. */
export const makeStorageModel = Effect.fnUntraced(function* <
    const IR extends OntologyIR,
    const C extends ObjectCodecs = ObjectCodecs,
>(options: {
    readonly namespace: string;
    readonly ir: IR;
    readonly layout?: StorageLayout;
    readonly schemas?: C & Record<IR["objectTypes"][number]["name"], ObjectCodecs[string]>;
}): Effect.fn.Return<StorageModel<ObjectsFor<IR, C>>, OntologyStorageError> {
    return yield* Effect.try({
        try: () => {
            if (!options.namespace) throw new TypeError("Storage requires a nonempty namespace.");
            // Copy descriptive definitions so subsequent application mutation cannot alter the model.
            const ir = cloneDefinition(options.ir);
            freezeDefinition(ir);
            const schemas = options.schemas ?? compileEffectSchemas(ir).objectSchemas;
            const names = new Set(ir.objectTypes.map((object) => object.name));
            if (names.size !== ir.objectTypes.length) throw new TypeError("Duplicate object type names.");
            if (
                Object.keys(schemas).length !== names.size ||
                Object.keys(schemas).some((name) => !names.has(name))
            )
                throw new TypeError("Object codecs must match the ontology object types exactly.");
            const types = new Map(ir.types.map(({ name, type }) => [name, type]));
            const stores = new Map<ObjectStore<unknown>, CompiledObject>();
            const objects = Object.fromEntries(
                ir.objectTypes.map((definition) => {
                    const schema = schemas[definition.name];
                    if (!schema) throw new TypeError(`Missing codec for ${definition.name}.`);
                    const primaryKey = definition.properties.find(
                        (property) => property.name === definition.primaryKey
                    );
                    if (!primaryKey)
                        throw new TypeError(`Missing primary key property for ${definition.name}.`);
                    const key = Schema.decodeUnknownSync(primaryKeySchema(ir, primaryKey.type));
                    const core = Schema.decodeUnknownSync(Schema.toEncoded(schema));
                    const encode = Schema.encodeUnknownSync(schema);
                    const references = definition.properties.filter(({ type }) =>
                        Array.from(handleTypes(type, types)).some(
                            (h) => h.kind === "ontologyReference" || h.kind === "egressReference"
                        )
                    );
                    const object = Object.freeze({
                        name: definition.name,
                        definition,
                        [ObjectTypeId]: undefined,
                    }) as unknown as ObjectStore<unknown>;
                    const binding = options.layout?.objects[definition.name];
                    if (options.layout && (!binding || !binding.table || !binding.owner))
                        throw new TypeError(`Missing layout binding for ${definition.name}.`);
                    const aliases = fieldBinding(
                        definition.properties.map((p) => p.name),
                        binding?.fields
                    );
                    const table = Table.make({
                        name:
                            binding?.table ??
                            JSON.stringify(["ontology", options.namespace, "object", definition.name]),
                        keyField: definition.primaryKey,
                        codec: aliases
                            ? {
                                  encode: (value) => aliases.write(core(value)),
                                  decode: (value) => core(aliases.read(value)),
                              }
                            : { encode: core, decode: core },
                    });
                    const readers = new Map<string, ReadTable<Record<string, unknown>>>();
                    stores.set(object, {
                        owner: binding?.owner ?? definition.name,
                        // Even an empty value can release previous roots. Skip root queries only
                        // when the schema rules out attachments for every row of this object type.
                        hasAttachments: definition.properties.some(({ type }) => hasAttachments(type, types)),
                        key,
                        table,
                        project: (fields) => {
                            const columns = Array.from(new Set([definition.primaryKey, ...fields]));
                            const id = JSON.stringify(columns);
                            const cached = readers.get(id);
                            if (cached) return cached;
                            const selected = definition.properties.filter((p) => columns.includes(p.name));
                            if (selected.length !== columns.length)
                                throw new Error("Unknown projected property.");
                            if (columns.length === definition.properties.length) return table;
                            const decode = Schema.decodeUnknownSync(
                                Schema.toEncoded(compileEffectStruct(ir, selected))
                            );
                            const reader = {
                                ...Table.make<Record<string, unknown>>({
                                    name: table.name,
                                    keyField: table.keyField,
                                    codec: {
                                        encode: (value) => value,
                                        decode: aliases ? (value) => decode(aliases.read(value)) : decode,
                                    },
                                }),
                                columns,
                            };
                            if (readers.size >= 64) readers.delete(readers.keys().next().value!);
                            readers.set(id, reader);
                            return reader;
                        },
                        encode: references.length
                            ? (value) => {
                                  const row = { ...encode(value) };
                                  for (const { name, type } of references) {
                                      if (Object.hasOwn(row, name))
                                          row[name] = mapSources(ir, type, row[name]);
                                  }
                                  return row;
                              }
                            : encode,
                        decode: Schema.decodeUnknownSync(schema),
                    });
                    return [definition.name, object];
                })
            );
            const model = Object.freeze({
                namespace: options.namespace,
                objects: Object.freeze(objects),
                [StorageModelId]: true as const,
            });
            const shape = JSON.stringify(
                typeIdentity({
                    types: ir.types.map(({ name, type }) => ({ name, type })),
                    objects: ir.objectTypes.map(({ name, primaryKey, properties }) => ({
                        name,
                        primaryKey,
                        properties: properties.map(({ name, type }) => ({ name, type })),
                    })),
                })
            );
            const mappings = Object.entries(options.layout?.objects ?? {})
                .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                .flatMap(([name, binding]) =>
                    binding.fields
                        ? [
                              [
                                  name,
                                  Object.entries(binding.fields).sort(([a], [b]) =>
                                      a < b ? -1 : a > b ? 1 : 0
                                  ),
                              ],
                          ]
                        : []
                );
            const signature = options.layout
                ? JSON.stringify([options.layout.generation, shape, ...mappings])
                : shape;
            const stamp = definitionTable(options.namespace);
            compiled.set(model, { ir, stores, signature, stamp });
            return model as StorageModel<ObjectsFor<IR, C>>;
        },
        catch: (cause) => configurationError("model", cause instanceof Error ? cause.message : String(cause)),
    });
});
