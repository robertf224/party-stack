import type { FieldDef, NamedTypeDef, ObjectTypeDef, OntologyIR, TypeDef } from "../ir/generated/types.js";

const empty: OntologyIR = { types: [], objectTypes: [], linkTypes: [], actionTypes: [], functions: [] };
const indexes = new WeakMap<
    OntologyIR,
    { objects: Map<string, ObjectTypeDef>; values: Map<string, NamedTypeDef> }
>();
function index(source: OntologyIR) {
    let result = indexes.get(source);
    if (!result) {
        const objects = new Map(source.objectTypes.map((o) => [o.name, o]));
        const values = new Map(source.types.map((t) => [t.name, t]));
        if (
            objects.size !== source.objectTypes.length ||
            values.size !== source.types.length ||
            source.types.some((t) => objects.has(t.name))
        )
            throw new TypeError("Duplicate ontology schema name.");
        result = { objects, values };
        indexes.set(source, result);
    }
    return result;
}

/** Restrict the compiler's environment to reachable declarations. Object
 * references only read keys. A named reference to an object reads its fields. */
export function structScope(source: OntologyIR, fields: readonly FieldDef[]): OntologyIR {
    if (!fields.length) return empty;
    const types = new Map<string, NamedTypeDef>();
    const objects = new Map<string, ObjectTypeDef>();
    const visit = (type: TypeDef): void => {
        switch (type.kind) {
            case "reference": {
                const name = type.value.name;
                if (types.has(name)) return;
                const value = index(source).values.get(name);
                if (value) {
                    types.set(name, value);
                    visit(value.type);
                    return;
                }
                const object = index(source).objects.get(name);
                if (!object) throw new TypeError("Unknown ontology type " + JSON.stringify(name) + ".");
                if (objects.get(name) !== object) {
                    objects.set(name, object);
                    for (const property of object.properties) visit(property.type);
                }
                return;
            }
            case "objectReference": {
                const name = type.value.objectType;
                if (objects.has(name)) return;
                const object = index(source).objects.get(name);
                const key = object?.properties.find((p) => p.name === object.primaryKey);
                if (!object || !key)
                    throw new TypeError(
                        "Cannot resolve primary key for object reference " + JSON.stringify(name) + "."
                    );
                objects.set(name, {
                    name,
                    displayName: name,
                    pluralDisplayName: name,
                    primaryKey: key.name,
                    properties: [key],
                });
                visit(key.type);
                return;
            }
            case "encrypted":
            case "optional":
                return visit(type.value.type);
            case "list":
                return visit(type.value.elementType);
            case "map":
                visit(type.value.keyType);
                return visit(type.value.valueType);
            case "struct":
                for (const f of type.value.fields) visit(f.type);
                return;
            case "union":
                for (const variant of type.value.variants) visit(variant.type);
                return;
            case "result":
                visit(type.value.okType);
                return visit(type.value.errType);
        }
    };
    for (const field of fields) visit(field.type);
    return types.size || objects.size
        ? { ...empty, types: [...types.values()], objectTypes: [...objects.values()] }
        : empty;
}
