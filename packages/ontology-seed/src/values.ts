import { allowedValues, stringPattern, stringOptions } from "@party-stack/ontology-spec";
import { Temporal } from "temporal-polyfill";
import { eligibleKeys, patternGenerator, type KeyPlan } from "./keys.js";
import { invalid, stream } from "./random.js";
import { recipe } from "./recipes.js";
import type { SeedDescription, SeedGenerator } from "./description.js";
import type { OntologyIR, TypeDef } from "@party-stack/ontology-spec";

type Generate = (index: number) => unknown;
type Link = OntologyIR["linkTypes"][number];
interface Scope {
    readonly name: string;
    readonly plan: KeyPlan;
    readonly plans: ReadonlyMap<string, KeyPlan>;
    readonly settings: SeedDescription;
    readonly links: ReadonlyMap<string, Link> | undefined;
    readonly resolve: (input: TypeDef, path: string) => TypeDef;
}
const epoch = 1_735_689_600_000; // 2025-01-01 UTC
const date = Temporal.PlainDate.from("2025-01-01");

/** Compile one draw per property address. References draw the target's key,
 * never a nested copy of the target row. Optional edges break recursive data. */
export function valueGenerator({ name, plan, plans, settings, resolve, links }: Scope) {
    const { seed, optionalProbability = 0, listLength = 0 } = settings;
    const generate = (
        input: TypeDef,
        parts: readonly string[],
        override?: SeedGenerator,
        parents: ReadonlySet<TypeDef> = new Set()
    ): Generate | undefined => {
        const path = [name, ...parts].join(".");
        const link = links?.get(parts.join("."));
        const original = resolve(input, path);
        const optional = original.kind === "optional";
        const value = optional ? resolve(original.value.type, path) : original;
        if (override?.kind === "omit") {
            if (!optional) return invalid(path, "cannot omit a required field");
            return;
        }
        if (link && value.kind === "objectReference" && value.value.objectType !== link.target.objectType)
            return invalid(path, "ambiguous reference targets");
        const reference =
            link?.target.objectType ??
            (value.kind === "objectReference" ? value.value.objectType : undefined);
        const defaultOptional = optional && !override;
        if (defaultOptional && (reference ? !plans.get(reference)?.count : !optionalProbability)) return;
        if (parents.has(value)) {
            if (optional) return;
            if (value.kind === "list") return () => [];
            return invalid(path, "no finite value for this recursive type");
        }
        const random = stream(seed, JSON.stringify([name, ...parts]));
        const choose = (options: readonly unknown[]): Generate => {
            if (!options.length) return invalid(path, "no allowed values");
            return (i) => options[Math.floor(random(i) * options.length)];
        };
        const child = (type: TypeDef, part: string) =>
            generate(type, [...parts, part], undefined, new Set([...parents, value]));
        const compile = (): Generate => {
            if (override?.kind === "reference" || reference) {
                if (
                    override &&
                    (override.kind !== "reference" || (reference && override.target !== reference))
                )
                    return invalid(path, "expected a reference to " + reference);
                const to = override?.target ?? reference!;
                const target = plans.get(to) ?? invalid(path, "no count supplied for " + to);
                if (value.kind !== "objectReference" && value.kind !== target.type.kind)
                    return invalid(path, "foreign key type does not match " + to);
                const hot = override?.hot;
                if (hot && (!hot.count || hot.count > target.count))
                    return invalid(path, "invalid hot target count");
                const eligible = eligibleKeys(target, value, hot?.count);
                if (!eligible.count && plan.count) {
                    if (defaultOptional) return () => undefined;
                    return invalid(
                        path,
                        target.count ? "no compatible keys in " + to : "reference target is empty"
                    );
                }
                if (hot && hot.probability && !eligible.hot)
                    return invalid(path, "no compatible hot keys in " + to);
                if (link?.cardinality === "one") {
                    if (hot || (!defaultOptional && plan.count > eligible.count))
                        return invalid(
                            path,
                            "one-to-one references require a distinct compatible target for each row"
                        );
                    return (i) => (i < eligible.count ? eligible.key(i) : undefined);
                }
                return (i) =>
                    eligible.key(
                        Math.floor(
                            random(i) *
                                (hot && random(i, 1) < hot.probability ? eligible.hot! : eligible.count)
                        )
                    );
            }
            if (override && override.kind !== "attachment")
                return recipe(path, value, override, random, plan.key);
            if (override || value.kind === "attachment") {
                if (value.kind !== "attachment") return invalid(path, "expected an attachment");
                const image = value.value.constraint?.content?.value;
                const mediaType =
                    override?.mediaType ??
                    image?.mediaTypes?.[0] ??
                    (image ? "image/png" : "application/octet-stream");
                if (
                    !mediaType.trim() ||
                    (image?.mediaTypes && !image.mediaTypes.some((allowed) => allowed === mediaType))
                )
                    return invalid(path, "disallowed attachment media type");
                const prefix = ["seed", seed, ...[name, ...parts].map(encodeURIComponent), ""].join(":");
                const size = override?.poolSize;
                return (i) => ({ id: prefix + (size ? Math.floor(random(i) * size) : i), type: mediaType });
            }
            switch (value.kind) {
                case "subscription":
                    return invalid(path, "create subscriptions through an action");
                case "egressReference":
                    return invalid(path, "derive egress grants through an action");
                case "ontologyReference": {
                    const prefix = ["seed", seed, ...[name, ...parts].map(encodeURIComponent), ""].join(":");
                    return (i) => ({ ontology: value.value.ontology ?? name, id: prefix + i });
                }
                case "string": {
                    const { suggestions } = value.value;
                    const members = allowedValues(value);
                    if (members) return choose(members);
                    const pattern = stringPattern(value.value);
                    if (pattern !== undefined) {
                        const make = patternGenerator(path, pattern);
                        return (i) => make(random(i));
                    }
                    if (suggestions?.length) return choose(suggestions.map((o) => o.value));
                    const field = parts.at(-1)!;
                    return (i) => field + " " + (i + 1);
                }
                case "integer": {
                    const members = allowedValues(value);
                    return members ? choose(members) : (i) => Math.floor(random(i) * 1000);
                }
                case "float":
                case "double":
                    return (i) => random(i) * 1000;
                case "timestamp":
                    return (i) =>
                        Temporal.Instant.fromEpochMilliseconds(
                            epoch + Math.floor(random(i) * 31_536_000_000)
                        );
                case "date":
                    return (i) => date.add({ days: Math.floor(random(i) * 365) });
                case "boolean":
                    return (i) => random(i) < 0.5;
                case "geopoint":
                    return (i) => ({ lat: random(i) * 180 - 90, lon: random(i, 1) * 360 - 180 });
                case "list": {
                    if (!listLength || parents.has(resolve(value.value.elementType, path))) return () => [];
                    const element = child(value.value.elementType, "[]");
                    return (i) => Array.from({ length: listLength }, (_, n) => element?.(i * listLength + n));
                }
                case "map": {
                    const key = value.value.keyType;
                    const keys = key.kind === "string" ? (stringOptions(key.value) ?? []) : [];
                    const entries = keys.map(({ value: k }) => [k, child(value.value.valueType, k)] as const);
                    return (i) => Object.fromEntries(entries.map(([key, make]) => [key, make?.(i)]));
                }
                case "struct": {
                    const fields = value.value.fields.map((f) => [f.name, child(f.type, f.name)] as const);
                    return (i) =>
                        Object.fromEntries(
                            fields.flatMap(([key, make]) => {
                                const next = make?.(i);
                                return next === undefined ? [] : [[key, next]];
                            })
                        );
                }
                case "union": {
                    const variants = value.value.variants.map((v) => ({
                        kind: v.name,
                        make: child(v.type, v.name),
                    }));
                    if (!variants.length) return invalid(path, "empty union");
                    return (i) => {
                        const variant = variants[Math.floor(random(i) * variants.length)]!;
                        return { kind: variant.kind, value: variant.make?.(i) };
                    };
                }
                case "result": {
                    const make = child(value.value.okType, "ok");
                    return (i) => ({ kind: "ok", value: make?.(i) });
                }
                case "unknown":
                    return () => null;
                case "encrypted":
                    return invalid(
                        path,
                        "encrypted fields require real ciphertext. Use an action to create these records"
                    );
                default:
                    return invalid(path, "no generator for " + value.kind);
            }
        };
        const make = compile();
        return defaultOptional && (!reference || settings.optionalProbability !== undefined)
            ? (i) => (random(i, 2) < optionalProbability ? make(i) : undefined)
            : make;
    };
    return generate;
}
