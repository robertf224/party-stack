import { Arbitrary, Effect, Schema } from "effect";
import { invalid } from "./random.js";
import type { TypeDef } from "@party-stack/ontology-spec";

export type Key = string | number;
export interface Keys {
    readonly key: (index: number) => Key;
    /** Position of a key in this finite selection, or -1 when absent. */
    readonly indexOf: (key: Key) => number;
}
export interface KeyPlan extends Keys {
    readonly count: number;
    readonly type: TypeDef;
}

function positions(values: readonly Key[], count: number): Keys {
    let byKey: Map<Key, number> | undefined;
    return {
        key: (i) => values[i]!,
        indexOf(key) {
            if (!byKey) {
                byKey = new Map();
                for (let i = 0; i < count; i++) byKey.set(values[i]!, i);
            }
            return byKey.get(key) ?? -1;
        },
    };
}

const digits = "0123456789";

// Useful for addressable IDs like ^CASE-[A-Z]{2}\\d{5}$. Parse only a fixed
// sequence of literals and simple classes. Each slot is a digit in its own
// alphabet, so indexing a millionth key does not require a million samples.
function format(pattern: string) {
    const body = pattern.replace(/^\^/, "").replace(/\$$/, "");
    const token = /(\\d|\[[A-Za-z0-9_\-]+\]|[\w \-:/]|\\[.+*?^$()[\]{}|\\/])(?:\{(\d{1,5})\})?/y;
    const slots: string[] = [];
    let capacity = 1;
    for (let cursor = 0; cursor < body.length;) {
        token.lastIndex = cursor;
        const match = token.exec(body);
        if (!match) return;
        cursor = token.lastIndex;
        const unit = match[1]!;
        let chars: string;
        if (unit === "\\d") chars = digits;
        else if (unit.startsWith("[")) {
            const text = unit.slice(1, -1);
            const alphabet = new Set<string>();
            for (let i = 0; i < text.length; i++) {
                if (text[i + 1] === "-" && i + 2 < text.length) {
                    for (let n = text.charCodeAt(i); n <= text.charCodeAt(i + 2); n++)
                        alphabet.add(String.fromCharCode(n));
                    i += 2;
                } else alphabet.add(text[i]!);
            }
            chars = [...alphabet].join("");
        } else chars = unit.at(-1)!;
        const repetitions = Number(match[2] ?? 1);
        if (!chars.length || slots.length + repetitions > 4096) return;
        for (let n = 0; n < repetitions; n++) {
            slots.push(chars);
            capacity = Math.min(2 ** 32, capacity * chars.length);
        }
    }
    return {
        capacity,
        indexOf: (key: Key) => {
            if (typeof key !== "string" || key.length !== slots.length) return -1;
            let index = 0;
            for (let i = 0; i < slots.length; i++) {
                const alphabet = slots[i]!;
                const digit = alphabet.indexOf(key[i]!);
                if (digit < 0) return -1;
                index = index * alphabet.length + digit;
            }
            return index;
        },
        at: (index: number) => {
            const result = new Array<string>(slots.length);
            for (let i = slots.length - 1; i >= 0; i--) {
                const alphabet = slots[i]!;
                result[i] = alphabet[index % alphabet.length]!;
                index = Math.floor(index / alphabet.length);
            }
            return result.join("");
        },
    };
}

export function patternGenerator(path: string, source: string) {
    const indexed = format(source);
    if (indexed) return (random: number) => indexed.at(Math.floor(random * indexed.capacity));
    try {
        const arbitrary = Arbitrary.schema(Schema.String.check(Schema.isPattern(new RegExp(source))));
        return (random: number) => {
            const result = Effect.runSync(
                Effect.result(
                    Arbitrary.sampleEffect(arbitrary, {
                        count: 1,
                        seed: Math.floor(random * 2 ** 32),
                        size: 24,
                        maxDiscards: 64,
                    })
                )
            );
            if (result._tag === "Failure")
                return invalid(path, "cannot generate this regex. Supply matching choices");
            return result.success[0]!;
        };
    } catch {
        return invalid(path, "cannot generate this regex. Supply matching choices");
    }
}

export function keyGenerator(
    name: string,
    field: string,
    type: TypeDef,
    count: number,
    keys?: readonly Key[]
): Keys {
    const path = name + "." + field;
    if (type.kind !== "string" && type.kind !== "integer")
        return invalid(path, "expected a string or integer primary key");
    const constraint = type.kind === "string" ? type.value.constraint : undefined;
    if (keys) {
        if (keys.length !== count || new Set(keys).size !== count)
            return invalid(path, "expected exactly one distinct primary key per row");
        const matches = constraint?.kind === "regex" ? new RegExp(constraint.value.regex) : undefined;
        const allowed =
            constraint?.kind === "enum" ? new Set(constraint.value.options.map((o) => o.value)) : undefined;
        for (const [i, key] of keys.entries()) {
            if (
                type.kind === "integer"
                    ? typeof key !== "number" || (key | 0) !== key
                    : typeof key !== "string" ||
                      (matches && !matches.test(key)) ||
                      (allowed && !allowed.has(key))
            )
                return invalid(path, "invalid primary key at index " + i);
        }
        return positions(keys, count);
    }
    if (type.kind === "integer")
        return {
            key: (i) => i + 1,
            indexOf: (k) =>
                typeof k === "number" && Number.isInteger(k) && k > 0 && k <= count ? k - 1 : -1,
        };
    if (constraint?.kind === "enum") {
        const values = [...new Set(constraint.value.options.map((o) => o.value))];
        if (count > values.length)
            return invalid(path, "too few distinct enum values for " + count + " primary keys");
        return positions(values, count);
    }
    if (constraint?.kind === "regex") {
        const indexed = format(constraint.value.regex);
        if (!indexed) return invalid(path, "supply explicit keys for this primary key pattern");
        if (count > indexed.capacity)
            return invalid(path, "not enough distinct primary keys for this pattern");
        return {
            key: indexed.at,
            indexOf: (key) => {
                const index = indexed.indexOf(key);
                return index < count ? index : -1;
            },
        };
    }
    const prefix = name + "-";
    return {
        key: (i) => prefix + (i + 1),
        indexOf(key) {
            if (typeof key !== "string" || !key.startsWith(prefix)) return -1;
            const n = Number(key.slice(prefix.length));
            return Number.isInteger(n) && n > 0 && n <= count && key === prefix + n ? n - 1 : -1;
        },
    };
}

/** Apply narrower field constraints before drawing a target. Most links
 * use an unconstrained foreign key or the target's own key type, so they
 * keep direct index access independent of the size of the target table. */
export function eligibleKeys(target: KeyPlan, value: TypeDef, hot?: number) {
    const constraint = value.kind === "string" ? value.value.constraint : undefined;
    const other = target.type.kind === "string" ? target.type.value.constraint : undefined;
    const direct = { count: target.count, key: target.key, indexOf: target.indexOf, hot };
    if (!constraint || constraint === other) return direct;
    if (constraint.kind === "enum") {
        // A small enum can refer to keys near the end of a very large table.
        const indices = [...new Set(constraint.value.options.map((v) => target.indexOf(v.value)))]
            .filter((i) => i >= 0)
            .sort((a, b) => a - b);
        return {
            count: indices.length,
            ...positions(indices.map(target.key), indices.length),
            hot: hot === undefined ? undefined : indices.filter((index) => index < hot).length,
        };
    }
    if (other?.kind === "regex" && other.value.regex === constraint.value.regex) return direct;
    const pattern = new RegExp(constraint.value.regex);
    const keys: Key[] = [];
    let prefix = 0;
    for (let index = 0; index < target.count; index++) {
        const key = target.key(index);
        if (typeof key !== "string" || !pattern.test(key)) continue;
        keys.push(key);
        if (hot && index < hot) prefix++;
    }
    return { count: keys.length, ...positions(keys, keys.length), hot: prefix };
}
