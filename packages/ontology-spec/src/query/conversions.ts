import { Temporal } from "temporal-polyfill";
import type { CastExpression, ParseExpression, FormatExpression } from "../ir/generated/types.js";
import type { date, timestamp } from "../utils/values.js";

export type CastTarget = CastExpression["target"];
export type Scalar = {
    string: string;
    boolean: boolean;
    integer: number;
    float: number;
    double: number;
    date: date;
    timestamp: timestamp;
};
export type CastSource<T extends CastTarget> = T extends "string" ? Scalar[CastTarget] : string | Scalar[T];

const numeric = new Set(["integer", "float", "double"]);
export function supportsCast(source: string, target: CastTarget) {
    if (source === "unknown" || source === "string" || source === target) return true;
    if (numeric.has(source)) return numeric.has(target) || target === "string";
    return target === "string" && ["boolean", "date", "timestamp"].includes(source);
}
function temporalTag(value: unknown) {
    return typeof value === "object" && value !== null ? Reflect.get(value, Symbol.toStringTag) : undefined;
}

export function castScalar(value: unknown, target: CastTarget): unknown {
    if (value == null) return undefined;
    if (typeof value === "number" && !Number.isFinite(value))
        throw new RangeError("Expected a finite number.");
    switch (target) {
        case "string":
            if (typeof value === "string" || typeof value === "boolean" || typeof value === "number")
                return String(value);
            if (temporalTag(value) === "Temporal.Instant" || temporalTag(value) === "Temporal.PlainDate")
                return (value as date | timestamp).toString();
            break;
        case "integer": {
            if (typeof value !== "number" && !(typeof value === "string" && /^-?[0-9]+$/u.test(value)))
                throw new TypeError("Expected decimal integer text.");
            const n = Number(value);
            if (!Number.isInteger(n) || n < -2147483648 || n > 2147483647)
                throw new RangeError("Expected an exact signed 32-bit integer.");
            return n || 0;
        }
        case "float":
        case "double": {
            if (
                typeof value !== "number" &&
                !(typeof value === "string" && /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u.test(value))
            )
                break;
            const n = target === "float" ? Math.fround(Number(value)) : Number(value);
            if (!Number.isFinite(n)) throw new RangeError("Numeric conversion overflow.");
            return n;
        }
        case "boolean":
            if (typeof value === "boolean") return value;
            if (value === "true" || value === "false") return value === "true";
            break;
        case "date":
            if (temporalTag(value) === "Temporal.PlainDate") return value;
            if (typeof value === "string" && /^(?:\d{4}|[+-]\d{6})-\d\d-\d\d$/u.test(value))
                return Temporal.PlainDate.from(value);
            break;
        case "timestamp":
            if (temporalTag(value) === "Temporal.Instant") return value;
            if (
                typeof value === "string" &&
                /^(?:\d{4}|[+-]\d{6})-\d\d-\d\dT\d\d:\d\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/u.test(
                    value
                )
            )
                return Temporal.Instant.from(value);
            break;
    }
    throw new TypeError("Invalid conversion to " + target + ".");
}

const parts = {
    yyyy: "year",
    MM: "month",
    dd: "day",
    HH: "hour",
    mm: "minute",
    ss: "second",
    SSS: "millisecond",
} as const;
type Part = keyof typeof parts;
type Token = { key: Part } | { literal: string };
type Calendar = Omit<ParseExpression, "expression">;
const compiled = new WeakMap<Calendar, { signature: string; tokens: Token[] }>();

/** Fixed-width numeric fields only. Never interpret user input as a regular
 * expression or fall back to machine-local parsing or the system time zone. */
export function calendarFormat(spec: Calendar) {
    const { format, timeZone, type } = spec;
    if (!format || format.length > 128)
        throw new TypeError("Expected a calendar format of at most 128 characters.");
    const signature = JSON.stringify([format, timeZone, type]);
    const previous = compiled.get(spec);
    if (previous?.signature === signature) return previous.tokens;
    if (type === "timestamp") {
        if (!timeZone) throw new TypeError("Timestamp formats require a time zone.");
        Temporal.Instant.fromEpochMilliseconds(0).toZonedDateTimeISO(timeZone);
    } else if (type !== "date" || timeZone !== undefined) throw new TypeError("Dates have no time zone.");
    const tokens: Token[] = [];
    const seen = new Set<string>();
    for (const token of format.match(/yyyy|MM|dd|HH|mm|ss|SSS|./gsu) ?? []) {
        if (!Object.hasOwn(parts, token)) {
            if (!/^[T :./-]$/u.test(token)) throw new TypeError("Unsupported calendar format token " + token);
            tokens.push({ literal: token });
            continue;
        }
        if (seen.has(token) || (type === "date" && !["yyyy", "MM", "dd"].includes(token)))
            throw new TypeError("Unexpected calendar field " + token);
        tokens.push({ key: token as Part });
        seen.add(token);
    }
    for (const field of type === "date" ? ["yyyy", "MM", "dd"] : ["yyyy", "MM", "dd", "HH", "mm"])
        if (!seen.has(field)) throw new TypeError("Missing calendar field " + field);
    if (seen.has("SSS") && !seen.has("ss")) throw new TypeError("Milliseconds require seconds.");
    compiled.set(spec, { signature, tokens });
    return tokens;
}
export function parseCalendar(value: unknown, spec: ParseExpression) {
    if (value == null) return undefined;
    const tokens = calendarFormat(spec);
    if (typeof value !== "string" || value.length !== spec.format.length)
        throw new TypeError("Invalid calendar text.");
    const fields = { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0, millisecond: 0 };
    let i = 0;
    for (const token of tokens) {
        if ("literal" in token) {
            if (value[i++] !== token.literal) throw new TypeError("Invalid calendar separator.");
        } else {
            const digits = value.slice(i, i + token.key.length);
            if (!/^\d+$/u.test(digits)) throw new TypeError("Expected a numeric calendar field.");
            fields[parts[token.key]] = Number(digits);
            i += token.key.length;
        }
    }
    if (spec.type === "date") return Temporal.PlainDate.from(fields, { overflow: "reject" });
    return Temporal.ZonedDateTime.from(
        { ...fields, timeZone: spec.timeZone! },
        { overflow: "reject", disambiguation: "reject" }
    ).toInstant();
}
export function formatCalendar(value: unknown, spec: FormatExpression) {
    if (value == null) return undefined;
    const tokens = calendarFormat(spec);
    if (temporalTag(value) !== (spec.type === "date" ? "Temporal.PlainDate" : "Temporal.Instant"))
        throw new TypeError("Expected a " + spec.type + " value.");
    const local =
        spec.type === "date"
            ? (value as date).toPlainDateTime()
            : (value as timestamp).toZonedDateTimeISO(spec.timeZone!).toPlainDateTime();
    if (local.year < 0 || local.year > 9999) throw new RangeError("Expected a four digit year.");
    return tokens
        .map((token) =>
            "literal" in token
                ? token.literal
                : String(local[parts[token.key]]).padStart(token.key.length, "0")
        )
        .join("");
}
