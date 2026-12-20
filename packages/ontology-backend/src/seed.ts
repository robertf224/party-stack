import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
import { resolveType } from "@party-stack/ontology-spec/utils";
import { Schema } from "effect";
import { Temporal } from "temporal-polyfill";
import type { OntologyIR, TypeDef } from "@party-stack/ontology-spec";
import type { Key } from "@party-stack/ontology-storage";

const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0x7fffffff }));
const Scalar = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]);
const TextLength = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_048_576 }));
const Generator = Schema.Union([
    Schema.Struct({ kind: Schema.Literal("paragraph"), minLength: TextLength, maxLength: TextLength }),
    Schema.Struct({
        kind: Schema.Literal("attachment"),
        mediaType: Schema.String,
        /** By default every row has its own id. Supply a pool size to exercise repeated references. */
        poolSize: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 0x7fffffff }))),
    }),
    Schema.Struct({ kind: Schema.Literal("choice"), values: Schema.NonEmptyArray(Scalar) }),
    Schema.Struct({ kind: Schema.Literal("integer"), min: Schema.Int, max: Schema.Int }),
    Schema.Struct({ kind: Schema.Literal("timestamp"), startMs: Schema.Int, stepMs: Schema.Int }),
    Schema.Struct({ kind: Schema.Literal("text"), template: Schema.String }),
    Schema.Struct({ kind: Schema.Literal("name") }),
    Schema.Struct({ kind: Schema.Literal("phone") }),
    Schema.Struct({
        kind: Schema.Literal("reference"),
        target: Schema.String,
        /** With this probability, choose among the first count keys. */
        hot: Schema.optional(
            Schema.Struct({
                count: Count,
                probability: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
            })
        ),
    }),
]);

/** JSON data only. A saved scenario can be replayed without a clock, model or network. */
export const SeedDescription = Schema.Struct({
    version: Schema.Literal(1),
    seed: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffffffff })),
    objects: Schema.Record(
        Schema.String,
        Schema.Struct({
            count: Count,
            properties: Schema.optional(Schema.Record(Schema.String, Generator)),
        })
    ),
});
export type SeedDescription = Schema.Schema.Type<typeof SeedDescription>;
type Generate = (index: number) => unknown;
type Row = Record<string, unknown>;
type Plan = { count: number; key: (index: number) => Key; row: (index: number) => Row };
const invalid = (where: string, message: string): never => {
    throw new TypeError(`Seed ${where}: ${message}`);
};

// Independent address per property, row and draw. Visiting another table,
// sharding a benchmark or inserting a field never consumes a random draw.
function stream(seed: number, path: string) {
    let word = seed ^ 0x811c9dc5;
    for (let i = 0; i < path.length; i++) word = Math.imul(word ^ path.charCodeAt(i), 0x01000193);
    return (row: number, draw = 0) => {
        let value = word + Math.imul(row, 0x9e3779b9) + Math.imul(draw, 0x85ebca6b);
        value = Math.imul(value ^ (value >>> 16), 0x7feb352d);
        value = Math.imul(value ^ (value >>> 15), 0x846ca68b);
        return ((value ^ (value >>> 16)) >>> 0) / 4294967296;
    };
}
const sentences = [
    "The field crew marked the northern trail before noon. ",
    "Sunlight reached the lower bank after a brief shower. ",
    "The second reading confirmed the observer’s estimate. ",
    "A new marker stands near the foot of the ridge. ",
];
const given = ["Ari", "Eden", "Kai", "Mira", "Noa", "Parker", "Remy", "Sam"];
const family = ["Ash", "Brooks", "Cedar", "Dale", "Gray", "Hill", "Lake", "Reed"];
const epoch = 1_735_689_600_000; // 2025-01-01 UTC

/** Compile generators once. Never modifies the ontology or writes to a backend.
 * Every returned row is independent, including values with a mutable container. */
export function seedOntology(ir: OntologyIR, description: SeedDescription) {
    const { seed, objects } = Schema.decodeUnknownSync(SeedDescription)(description, {
        onExcessProperty: "error",
    });
    const schemas = compileEffectSchemas(ir);
    const definitions = new Map(ir.objectTypes.map((type) => [type.name, type]));
    const plans = new Map<string, Plan>();
    const target = (name: string) =>
        plans.get(name) ?? invalid(name, "no count supplied for this object type");
    const keyTypes = new Map<string, TypeDef["kind"]>();
    // Resolve all keys first. Cyclic references only need a key, never a nested row.
    for (const [name, { count }] of Object.entries(objects)) {
        const type = definitions.get(name) ?? invalid(name, "unknown object type");
        const pk =
            type.properties.find((p) => p.name === type.primaryKey) ?? invalid(name, "missing primary key");
        const key = resolveType(ir, pk.type);
        if (key.kind !== "integer" && (key.kind !== "string" || key.value.constraint))
            invalid(name, "requires an integer or unconstrained string primary key");
        keyTypes.set(name, key.kind);
        const id = (i: number) => (key.kind === "integer" ? i + 1 : name + "-" + (i + 1));
        plans.set(name, { count, key: id, row: () => invalid(name, "incomplete row plan") });
    }
    const links = new Map(
        ir.linkTypes.map((link) => [JSON.stringify([link.source.objectType, link.foreignKey]), link])
    );
    for (const [name, plan] of plans) {
        const type = definitions.get(name)!;
        const overrides = objects[name]!.properties ?? {};
        for (const prop of Object.keys(overrides)) {
            if (prop === type.primaryKey)
                invalid(name + "." + prop, "primary keys are generated automatically");
            if (!type.properties.some((p) => p.name === prop)) invalid(name + "." + prop, "unknown property");
        }
        const fields: [string, Generate][] = [];
        for (const prop of type.properties) {
            const field = prop.name;
            if (field === type.primaryKey) continue;
            const path = name + "." + field;
            const link = links.get(JSON.stringify([name, field]));
            const override = Object.hasOwn(overrides, field) ? overrides[field] : undefined;
            const original = resolveType(ir, prop.type);
            const optional = original.kind === "optional";
            const value = optional ? resolveType(ir, original.value.type) : original;
            const reference =
                link?.target.objectType ??
                (value.kind === "objectReference" ? value.value.objectType : undefined);
            if (!override && optional && !(reference && plans.get(reference)?.count)) continue;
            const random = stream(seed, JSON.stringify([name, field]));
            const choice =
                (options: readonly unknown[]): Generate =>
                (i) =>
                    options[Math.floor(random(i) * options.length)];
            const generate = (): Generate => {
                if (override?.kind === "reference" || reference) {
                    if (
                        override &&
                        (override.kind !== "reference" || (reference && override.target !== reference))
                    )
                        return invalid(path, "expected a reference to " + reference);
                    const to = override?.target ?? reference!;
                    const output = target(to);
                    if (value.kind !== "objectReference" && value.kind !== keyTypes.get(to))
                        return invalid(path, "foreign key type does not match " + to);
                    if (!output.count && plan.count) return invalid(path, "reference target is empty");
                    const hot = override?.hot;
                    if (link?.cardinality === "one") {
                        if (hot || plan.count > output.count)
                            return invalid(
                                path,
                                "one-to-one references require a distinct target for each row"
                            );
                        return output.key;
                    }
                    if (hot && (!hot.count || hot.count > output.count))
                        return invalid(path, "invalid hot target count");
                    return (i) =>
                        output.key(
                            Math.floor(
                                random(i) * (hot && random(i, 1) < hot.probability ? hot.count : output.count)
                            )
                        );
                }
                if (override) {
                    switch (override.kind) {
                        case "choice": {
                            for (const option of override.values) {
                                if (
                                    (value.kind === "string" && typeof option === "string") ||
                                    (value.kind === "boolean" && typeof option === "boolean") ||
                                    (value.kind === "integer" &&
                                        typeof option === "number" &&
                                        (option | 0) === option) ||
                                    ((value.kind === "float" || value.kind === "double") &&
                                        typeof option === "number")
                                ) {
                                    if (
                                        value.kind === "string" &&
                                        value.value.constraint?.kind === "enum" &&
                                        !value.value.constraint.value.options.some(
                                            (item) => item.value === option
                                        )
                                    )
                                        return invalid(path, "choice outside the enum");
                                    continue;
                                }
                                return invalid(path, "incompatible choice");
                            }
                            return choice(override.values);
                        }
                        case "integer":
                            if (
                                !["integer", "double", "float"].includes(value.kind) ||
                                override.min > override.max ||
                                override.min < -2147483648 ||
                                override.max > 2147483647
                            )
                                return invalid(path, "expected a signed integer range");
                            return (i) =>
                                override.min + Math.floor(random(i) * (override.max - override.min + 1));
                        case "paragraph":
                            if (value.kind !== "string" || override.minLength > override.maxLength)
                                return invalid(path, "expected an ordered range of string lengths");
                            return (i) => {
                                const length =
                                    override.minLength +
                                    Math.floor(random(i) * (override.maxLength - override.minLength + 1));
                                const start = Math.floor(random(i, 1) * sentences.length);
                                const phrase = sentences
                                    .slice(start)
                                    .concat(sentences.slice(0, start))
                                    .join("");
                                return phrase.repeat(Math.ceil(length / phrase.length)).slice(0, length);
                            };
                        case "attachment": {
                            if (value.kind !== "attachment" || !override.mediaType.trim())
                                return invalid(path, "expected an attachment with a media type");
                            const idPrefix = [
                                "seed",
                                seed,
                                encodeURIComponent(name),
                                encodeURIComponent(field),
                                "",
                            ].join(":");
                            const { mediaType, poolSize } = override;
                            return (i) => ({
                                id: idPrefix + (poolSize ? Math.floor(random(i) * poolSize) : i),
                                type: mediaType,
                            });
                        }
                        case "timestamp":
                            if (value.kind !== "timestamp") return invalid(path, "expected a timestamp");
                            return (i) =>
                                Temporal.Instant.fromEpochMilliseconds(
                                    override.startMs + i * override.stepMs
                                );
                        case "text":
                        case "name":
                        case "phone":
                            if (value.kind !== "string") return invalid(path, "expected a string");
                            if (override.kind === "text")
                                return (i) =>
                                    override.template
                                        .replaceAll("{index}", String(i))
                                        .replaceAll("{key}", () => String(plan.key(i)));
                            if (override.kind === "phone")
                                return (i) =>
                                    "+1-202-555-01" + String(Math.floor(random(i) * 100)).padStart(2, "0");
                            return (i) =>
                                given[Math.floor(random(i) * given.length)] +
                                " " +
                                family[Math.floor(random(i, 1) * family.length)];
                    }
                }
                switch (value.kind) {
                    case "string": {
                        const constraint = value.value.constraint;
                        if (constraint?.kind === "enum")
                            return choice(constraint.value.options.map((item) => item.value));
                        if (constraint)
                            return invalid(path, "supply text or choices matching the constraint");
                        return (i) => field + " " + (i + 1);
                    }
                    case "integer":
                        return (i) => Math.floor(random(i) * 1000);
                    case "float":
                    case "double":
                        return (i) => random(i) * 1000;
                    case "timestamp":
                        return (i) =>
                            Temporal.Instant.fromEpochMilliseconds(
                                epoch + Math.floor(random(i) * 31_536_000_000)
                            );
                    case "date":
                        return (i) =>
                            Temporal.PlainDate.from("2025-01-01").add({ days: Math.floor(random(i) * 365) });
                    case "boolean":
                        return (i) => random(i) < 0.5;
                    case "list":
                        return () => [];
                    case "map":
                        return () => ({});
                    default:
                        return invalid(path, "no generator for " + value.kind);
                }
            };
            fields.push([field, generate()]);
        }
        const valid = Schema.is(Schema.toEncoded(schemas.objectSchemas[name]!));
        plan.row = (index) => {
            const row = Object.fromEntries([
                [type.primaryKey, plan.key(index)],
                ...fields.map(([field, make]) => [field, make(index)]),
            ]);
            if (!valid(row))
                invalid(name + "[" + index + "]", "generated values violate the ontology schema");
            return row;
        };
    }
    const at = (name: string, index: number) => {
        const plan = target(name);
        if (!Number.isSafeInteger(index) || index < 0 || index >= plan.count)
            throw new RangeError("No seed row " + name + "[" + index + "]");
        return plan;
    };
    return {
        key: (name: string, index: number) => at(name, index).key(index),
        row: (name: string, index: number) => at(name, index).row(index),
        *rows(name: string, start = 0, end = target(name).count) {
            const plan = target(name);
            if (
                !Number.isSafeInteger(start) ||
                !Number.isSafeInteger(end) ||
                start < 0 ||
                end < start ||
                end > plan.count
            )
                throw new RangeError("Invalid seed range for " + name);
            for (let i = start; i < end; i++) yield plan.row(i);
        },
    };
}
