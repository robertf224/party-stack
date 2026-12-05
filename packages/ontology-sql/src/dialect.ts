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
