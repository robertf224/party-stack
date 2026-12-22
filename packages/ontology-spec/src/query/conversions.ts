import { Temporal } from "temporal-polyfill";
import type { CastExpression } from "../ir/generated/types.js";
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
