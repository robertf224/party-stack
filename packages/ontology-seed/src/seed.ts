import { compileEffectStruct } from "@party-stack/ontology-spec/effect";
import { Schema } from "effect";
import { SeedDescription } from "./description.js";
import { eligibleKeys, keyGenerator, type Key, type KeyPlan } from "./keys.js";
import { invalid } from "./random.js";
import { valueGenerator } from "./values.js";
import type { TypedOntology, PrimaryKeyOf, OntologyIR, TypeDef } from "@party-stack/ontology-spec";

type Row = Record<string, unknown>;
type Name<T extends OntologyIR> = T extends TypedOntology
    ? keyof T["Type"]["objectTypes"] & string
    : T["objectTypes"][number]["name"];
type Value<T extends OntologyIR, N extends Name<T>> = T extends TypedOntology
    ? T["Type"]["objectTypes"][N]["properties"]
    : Row;
type Id<T extends OntologyIR, N extends Name<T>> = T extends TypedOntology
    ? PrimaryKeyOf<T["Type"], N> & Key
    : Key;

export interface SeedData<T extends OntologyIR = OntologyIR> {
    /** Types in the plan, including defaults. The order is independent of reference resolution. */
    readonly objectTypes: readonly Name<T>[];
    /** The number of rows available for this object type. */
    count(name: Name<T>): number;
    /** Resolve a relationship without materializing the target row. */
    key<N extends Name<T>>(name: N, index: number): Id<T, N>;
    /** Random access by zero-based index. Every call returns a fresh record. */
    row<N extends Name<T>>(name: N, index: number): Value<T, N>;
    /** A lazy half-open range. Workers can generate separate pages independently. */
    rows<N extends Name<T>>(name: N, start?: number, end?: number): IterableIterator<Value<T, N>>;
}

/** Generate encoded ontology rows without creating storage or a live backend.
 * All randomness is addressed by seed, path and row index. */
export function seedOntology<const T extends OntologyIR>(ir: T, description: SeedDescription): SeedData<T>;
export function seedOntology(ir: OntologyIR, description: SeedDescription): SeedData {
    const settings = Schema.decodeUnknownSync(SeedDescription)(description, { onExcessProperty: "error" });
    const definitions = new Map(ir.objectTypes.map((type) => [type.name, type]));
    const types = new Map(ir.types.map((type) => [type.name, type.type]));
    const resolve = (input: TypeDef, path: string) => {
        let value = input;
        for (let depth = 0; value.kind === "reference"; depth++) {
            const name = value.value.name;
            if (depth > types.size) return invalid(path, "cyclic type alias " + name);
            if (!types.has(name)) {
                const object = definitions.get(name);
                if (!object) return invalid(path, "unknown type " + name);
                types.set(name, { kind: "struct", value: { fields: object.properties } });
            }
            value = types.get(name)!;
        }
        return value;
    };
    const plans = new Map<string, KeyPlan>();
    const rows = new Map<string, (index: number) => Row>();
    const target = (name: string) =>
        plans.get(name) ?? invalid(name, "no count supplied for this object type");
    const selected = new Map(Object.entries(settings.objects));
    if (settings.defaultCount !== undefined)
        for (const name of definitions.keys())
            if (!selected.has(name)) selected.set(name, { count: settings.defaultCount });

    const links = new Map<string, Map<string, OntologyIR["linkTypes"][number]>>();
    for (const link of ir.linkTypes) {
        const name = link.source.objectType;
        if (!selected.has(name)) continue;
        let fields = links.get(name);
        if (!fields) links.set(name, (fields = new Map()));
        const other = fields.get(link.foreignKey);
        if (other && other.target.objectType !== link.target.objectType)
            invalid(name + "." + link.foreignKey, "ambiguous reference targets");
        if (other?.cardinality !== "one") fields.set(link.foreignKey, link);
    }

    // The key of an extension object can itself be a foreign key. Resolve
    // its target first, even when the description lists the extension first.
    const resolving = new Set<string>();
    const prepare = (name: string): KeyPlan => {
        const ready = plans.get(name);
        if (ready) return ready;
        const { count, keys } = selected.get(name) ?? invalid(name, "no count supplied for this object type");
        const object = definitions.get(name) ?? invalid(name, "unknown object type");
        const pk =
            object.properties.find((p) => p.name === object.primaryKey) ??
            invalid(name, "missing primary key");
        const path = name + "." + pk.name;
        const declared = resolve(pk.type, path);
        const to =
            links.get(name)?.get(pk.name)?.target.objectType ??
            (declared.kind === "objectReference" ? declared.value.objectType : undefined);
        if (resolving.has(name)) return invalid(path, "cyclic primary keys require explicit keys");
        resolving.add(name);
        const target =
            to && to !== name && (!keys || declared.kind === "objectReference") ? prepare(to) : undefined;
        const type = declared.kind === "objectReference" && target ? target.type : declared;
        const space = () => {
            if (keys || !target) return keyGenerator(name, pk.name, type, count, keys);
            if (type.kind !== target.type.kind) return invalid(path, "foreign key type does not match " + to);
            const allowed = eligibleKeys(target, type);
            if (allowed.count < count)
                return invalid(path, "not enough distinct compatible primary keys in " + to);
            return {
                key: allowed.key,
                indexOf: (key: Key) => {
                    const i = allowed.indexOf(key);
                    return i < count ? i : -1;
                },
            };
        };
        const plan = { count, type, ...space() };
        plans.set(name, plan);
        resolving.delete(name);
        if (to && keys) {
            const parent = prepare(to);
            if (keys.some((key) => parent.indexOf(key) < 0))
                invalid(path, "primary keys must reference generated keys in " + to);
        }
        return plan;
    };
    for (const name of selected.keys()) prepare(name);
    for (const [name, plan] of plans) {
        const type = definitions.get(name)!;
        const overrides = selected.get(name)!.properties ?? {};
        const unknown = new Set(Object.keys(overrides));
        if (unknown.has(type.primaryKey))
            invalid(name + "." + type.primaryKey, "use keys to specify primary keys");
        const fields: [string, (i: number) => unknown][] = [];
        const generate = valueGenerator({ name, plan, plans, settings, resolve, links: links.get(name) });
        for (const prop of type.properties) {
            const field = prop.name;
            if (field === type.primaryKey) continue;
            const override = unknown.delete(field) ? overrides[field] : undefined;
            const make = generate(prop.type, [field], override);
            if (make) fields.push([field, make]);
        }
        for (const key of unknown) invalid(name + "." + key, "unknown property");
        const schema = Schema.toEncoded(compileEffectStruct(ir, type.properties));
        const valid = Schema.is(schema);
        const primaryKey = type.primaryKey;
        rows.set(name, (index) => {
            const row: Row = { [primaryKey]: plan.key(index) };
            for (const [field, make] of fields) {
                const value = make(index);
                if (value === undefined) continue;
                if (field === "__proto__")
                    Object.defineProperty(row, field, {
                        value,
                        enumerable: true,
                        writable: true,
                        configurable: true,
                    });
                else row[field] = value;
            }
            if (!valid(row)) {
                // Spend the cost of formatting an exact property path only on errors.
                try {
                    Schema.decodeUnknownSync(schema)(row);
                } catch (error) {
                    return invalid(name + "[" + index + "]", String(error));
                }
                return invalid(name + "[" + index + "]", "generated values violate the ontology schema");
            }
            return row;
        });
    }
    const at = (name: string, index: number) => {
        const plan = target(name);
        if (!Number.isSafeInteger(index) || index < 0 || index >= plan.count)
            throw new RangeError("No seed row " + name + "[" + index + "]");
        return plan;
    };
    return {
        objectTypes: Object.freeze([...selected.keys()]),
        count: (name) => target(name).count,
        key: (name, index) => at(name, index).key(index),
        row: (name, index) => {
            at(name, index);
            return rows.get(name)!(index);
        },
        *rows(name, start = 0, end = target(name).count) {
            const plan = target(name);
            if (
                !Number.isSafeInteger(start) ||
                !Number.isSafeInteger(end) ||
                start < 0 ||
                end < start ||
                end > plan.count
            )
                throw new RangeError("Invalid seed range for " + name);
            const row = rows.get(name)!;
            for (let i = start; i < end; i++) yield row(i);
        },
    };
}
