import type { TimeBucketExpression } from "@party-stack/ontology-spec";

/** What differs between SQL engines. The compiler emits everything else as standard SQL. */
export interface SqlDialect {
    readonly name: string;
    /** The placeholder for the 1-based parameter `index`. */
    readonly placeholder: (index: number) => string;
    readonly identifier: (name: string) => string;
    /** A parameter carrying an ISO string, read as a timestamp or a date. */
    readonly temporal: (placeholder: string, kind: "timestamp" | "date") => string;
    /** Whether a list value contains an item. */
    readonly listContains: (list: string, item: string) => string;
    /** Elements in a list or code units in a string; `undefined` when unsupported. */
    readonly length: (value: string) => string;
    /**
     * The start of the bucket containing `value`, matching `timeBucketValue` exactly: fixed units
     * from `origin` (epoch milliseconds, SQL), calendar units in `timeZone` (a SQL string).
     */
    readonly timeBucket: (
        value: string,
        bucket: {
            readonly unit: TimeBucketExpression["unit"];
            readonly step: number;
            readonly timeZone: string;
            readonly origin: string;
            readonly input: "timestamp" | "date";
        }
    ) => string;
    /** The continuous percentile; absent when the engine has none. */
    readonly percentile?: (value: string, fraction: string) => string;
}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const fixedMilliseconds: Partial<Record<TimeBucketExpression["unit"], number>> = {
    millisecond: 1,
    second: 1_000,
    minute: 60_000,
    hour: 3_600_000,
};

/** DuckDB, with its ICU extension for time zones (bundled with the standard builds). */
export const duckdb: SqlDialect = {
    name: "duckdb",
    placeholder: (index) => `$${index}`,
    identifier: quote,
    temporal: (placeholder, kind) => `CAST(${placeholder} AS ${kind === "date" ? "DATE" : "TIMESTAMPTZ"})`,
    listContains: (list, item) => `list_contains(${list}, ${item})`,
    length: (value) => `length(${value})`,
    timeBucket: (value, { unit, step, timeZone, origin, input }) => {
        const fixed = fixedMilliseconds[unit];
        if (fixed !== undefined) {
            const size = fixed * step;
            const at = `epoch_ms(${value})`;
            return `to_timestamp((${origin} + floor((${at} - ${origin}) / ${size}) * ${size}) / 1000.0)`;
        }
        const date =
            input === "date" ? `CAST(${value} AS DATE)` : `CAST((${value} AT TIME ZONE ${timeZone}) AS DATE)`;
        const days = (epoch: string, size: number) =>
            `(DATE '${epoch}' + CAST(floor((${date} - DATE '${epoch}') / ${size}) * ${size} AS INTEGER))`;
        const start =
            unit === "day"
                ? days("1970-01-01", step)
                : unit === "week"
                  ? days("1970-01-05", 7 * step)
                  : unit === "month"
                    ? `(DATE '1970-01-01' + to_months(CAST(floor(((year(${date}) - 1970) * 12 + month(${date}) - 1) / ${step}) * ${step} AS INTEGER)))`
                    : `make_date(CAST(1970 + floor((year(${date}) - 1970) / ${step}) * ${step} AS INTEGER), 1, 1)`;
        return input === "date"
            ? `CAST(${start} AS DATE)`
            : `(CAST(${start} AS TIMESTAMP) AT TIME ZONE ${timeZone})`;
    },
    percentile: (value, fraction) => `quantile_cont(${value}, ${fraction})`,
};
