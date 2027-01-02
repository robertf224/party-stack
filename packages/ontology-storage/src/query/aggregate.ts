import { Temporal } from "temporal-polyfill";
import { compareScalar, scalarKey } from "./evaluate.js";
import type { TimeBucketExpression } from "@party-stack/ontology-spec";

type Unit = TimeBucketExpression["unit"];
const fixedMilliseconds: Partial<Record<Unit, number>> = {
    millisecond: 1,
    second: 1_000,
    minute: 60_000,
    hour: 3_600_000,
};
const tag = (value: unknown) =>
    typeof value === "object" && value !== null
        ? (Reflect.get(value, Symbol.toStringTag) as unknown)
        : undefined;
const instant = (value: unknown): Temporal.Instant => {
    if (value instanceof Date) return Temporal.Instant.fromEpochMilliseconds(value.getTime());
    if (tag(value) === "Temporal.Instant" || typeof value === "string")
        return Temporal.Instant.from(String(value as string));
    throw new Error("TIME_BUCKET requires a timestamp.");
};
const epoch = Temporal.PlainDate.from("1970-01-01");
/** The first Monday on or after the Unix epoch: weeks start on Monday. */
const epochWeek = Temporal.PlainDate.from("1970-01-05");
const floorTo = (value: number, size: number) => Math.floor(value / size) * size;

/**
 * The start of the bucket containing `value`. Units up to an hour are fixed durations counted
 * from `origin` (the Unix epoch by default). Days and longer follow the calendar in `timeZone`
 * (UTC by default): days and weeks count from 1970-01-01 and Monday 1970-01-05, months and years
 * from January 1970. A missing value has no bucket.
 */
export function timeBucketValue(
    value: unknown,
    options: {
        readonly unit: Unit;
        readonly step?: number;
        readonly timeZone?: unknown;
        readonly origin?: unknown;
    }
): unknown {
    if (value == null) return value;
    const step = options.step ?? 1;
    const fixed = fixedMilliseconds[options.unit];
    if (fixed !== undefined) {
        const origin = options.origin == null ? 0 : instant(options.origin).epochMilliseconds;
        const at = instant(value).epochMilliseconds;
        return Temporal.Instant.fromEpochMilliseconds(origin + floorTo(at - origin, fixed * step));
    }
    const timeZone = typeof options.timeZone === "string" ? options.timeZone : "UTC";
    const isDate = tag(value) === "Temporal.PlainDate";
    const date = isDate
        ? Temporal.PlainDate.from(String(value as string))
        : instant(value).toZonedDateTimeISO(timeZone).toPlainDate();
    let start: Temporal.PlainDate;
    switch (options.unit) {
        case "day":
            start = epoch.add({ days: floorTo(epoch.until(date, { largestUnit: "days" }).days, step) });
            break;
        case "week":
            start = epochWeek.add({
                days: floorTo(epochWeek.until(date, { largestUnit: "days" }).days, 7 * step),
            });
            break;
        case "month": {
            const months = floorTo((date.year - 1970) * 12 + date.month - 1, step);
            start = Temporal.PlainDate.from({
                year: 1970 + Math.floor(months / 12),
                month: (((months % 12) + 12) % 12) + 1,
                day: 1,
            });
            break;
        }
        case "year":
            start = Temporal.PlainDate.from({
                year: 1970 + floorTo(date.year - 1970, step),
                month: 1,
                day: 1,
            });
            break;
        default:
            throw new Error("Unknown time bucket unit.");
    }
    return isDate ? start : start.toZonedDateTime({ timeZone }).toInstant();
}

export type AggregateKind = "count" | "sum" | "avg" | "min" | "max" | "percentile";

export const numeric = (value: unknown): number => {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "bigint") return Number(value);
    throw new Error("SUM, AVG and PERCENTILE require numeric values.");
};

/** Shared interpolation for a sorted snapshot and an index with rank access. */
export function percentileValue(size: number, fraction: number, valueAt: (i: number) => number) {
    const position = fraction * (size - 1);
    const lower = Math.floor(position);
    const first = valueAt(lower);
    return first + (valueAt(Math.ceil(position)) - first) * (position - lower);
}

/**
 * Reduce one group's values. `values` holds the aggregate's expression for each input row that
 * passed its own filter; a count without an expression passes one `true` per row. Null and
 * missing values are ignored, as in SQL. An aggregate over no values is missing, except a count,
 * which is 0.
 */
export function reduceAggregate(
    kind: AggregateKind,
    values: readonly unknown[],
    options: { readonly distinct?: boolean; readonly fraction?: number } = {}
): unknown {
    let present = values.filter((value) => value != null);
    if (options.distinct) {
        const seen = new Set<string>();
        present = present.filter((value) => {
            const key = scalarKey(value);
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
    }
    if (kind === "count") return present.length;
    if (!present.length) return undefined;
    switch (kind) {
        case "sum":
            return present.reduce<number>((total, value) => total + numeric(value), 0);
        case "avg":
            return present.reduce<number>((total, value) => total + numeric(value), 0) / present.length;
        case "min":
        case "max": {
            let best = present[0];
            for (const value of present.slice(1)) {
                const order = compareScalar(value, best);
                if (kind === "min" ? order < 0 : order > 0) best = value;
            }
            return best;
        }
        case "percentile": {
            // Continuous interpolation between the two nearest ranks, as PERCENTILE_CONT.
            const sorted = present.map(numeric).sort((a, b) => a - b);
            return percentileValue(sorted.length, options.fraction ?? 0.5, (i) => sorted[i]!);
        }
    }
}
