import { Temporal } from "temporal-polyfill";
import { invalid } from "./random.js";
import type { SeedGenerator } from "./description.js";
import type { Key } from "./keys.js";
import type { TypeDef } from "@party-stack/ontology-spec";

const sentences = [
    "The field crew marked the northern trail before noon. ",
    "Sunlight reached the lower bank after a brief shower. ",
    "The second reading confirmed the observer’s estimate. ",
    "A new marker stands near the foot of the ridge. ",
];
const given = ["Ari", "Eden", "Kai", "Mira", "Noa", "Parker", "Remy", "Sam"];
const family = ["Ash", "Brooks", "Cedar", "Dale", "Gray", "Hill", "Lake", "Reed"];

export function recipe(
    path: string,
    value: TypeDef,
    override: Exclude<SeedGenerator, { kind: "omit" | "reference" | "attachment" }>,
    random: (index: number, draw?: number) => number,
    key: (index: number) => Key
): (index: number) => unknown {
    switch (override.kind) {
        case "choice": {
            const constraint = value.kind === "string" ? value.value.constraint : undefined;
            const allowed =
                constraint?.kind === "enum"
                    ? new Set(constraint.value.options.map((o) => o.value))
                    : undefined;
            const regex = constraint?.kind === "regex" ? new RegExp(constraint.value.regex) : undefined;
            for (const option of override.values) {
                if (allowed && (typeof option !== "string" || !allowed.has(option)))
                    return invalid(path, "choice outside the enum");
                if (regex && (typeof option !== "string" || !regex.test(option)))
                    return invalid(path, "choice does not match the regex");
                if (
                    (value.kind === "string" && typeof option === "string") ||
                    (value.kind === "boolean" && typeof option === "boolean") ||
                    (value.kind === "integer" && typeof option === "number" && (option | 0) === option) ||
                    ((value.kind === "double" || value.kind === "float") && typeof option === "number")
                )
                    continue;
                return invalid(path, "incompatible choice");
            }
            return (i) => override.values[Math.floor(random(i) * override.values.length)];
        }
        case "integer":
            if (
                !["integer", "double", "float"].includes(value.kind) ||
                override.min > override.max ||
                override.min < -2147483648 ||
                override.max > 2147483647
            )
                return invalid(path, "expected a signed integer range");
            return (i) => override.min + Math.floor(random(i) * (override.max - override.min + 1));
        case "paragraph":
            if (value.kind !== "string" || override.minLength > override.maxLength)
                return invalid(path, "expected an ordered range of string lengths");
            return (i) => {
                const length =
                    override.minLength +
                    Math.floor(random(i) * (override.maxLength - override.minLength + 1));
                const start = Math.floor(random(i, 1) * sentences.length);
                const phrase = sentences.slice(start).concat(sentences.slice(0, start)).join("");
                return phrase.repeat(Math.ceil(length / phrase.length)).slice(0, length);
            };
        case "timestamp":
            if (value.kind !== "timestamp") return invalid(path, "expected a timestamp");
            return (i) => Temporal.Instant.fromEpochMilliseconds(override.startMs + i * override.stepMs);
        case "text":
        case "name":
        case "phone":
            if (value.kind !== "string") return invalid(path, "expected a string");
            if (override.kind === "text")
                return (i) =>
                    override.template
                        .replaceAll("{index}", String(i))
                        .replaceAll("{key}", () => String(key(i)));
            if (override.kind === "phone")
                return (i) => "+1-202-555-01" + String(Math.floor(random(i) * 100)).padStart(2, "0");
            return (i) =>
                given[Math.floor(random(i) * given.length)] +
                " " +
                family[Math.floor(random(i, 1) * family.length)];
    }
}
