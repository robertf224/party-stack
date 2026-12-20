import { fieldValues, type Query } from "@party-stack/ontology-storage";
import { Schema, SchemaGetter } from "effect";
import { BackendError } from "./errors.js";

/**
 * How many rows one read may fetch from its source.
 *
 * A read with a limit asks for `offset + limit` rows. To apply a filter, sort or cursor the
 * source cannot, it may fetch up to `maxOverfetchFactor` times as many, and never more than
 * `maxUnboundedRows` unless it asks for more itself. A read without a limit may fetch up to
 * `maxUnboundedRows`, or as many rows as the primary keys it names. A read that needs more fails
 * with `NotImplemented` instead of fetching them, and never returns part of its rows as all of
 * them. To tell, it may fetch one row more than its budget.
 *
 * A read the source can answer exactly, such as a window it filters and sorts itself or a lookup
 * by primary key, may always fetch its own rows, however many. Each read has its own budget: a
 * query of several reads, a retry or a refresh can fetch more rows in all.
 */
export interface ReadLimits {
    /** At least 1. `Infinity` leaves only `maxUnboundedRows`. Default `Infinity`. */
    readonly maxOverfetchFactor: number;
    /** A nonnegative integer, or `Infinity` for none. Default 10,000. */
    readonly maxUnboundedRows: number;
}

/** No read fetches more than 10,000 rows unless it asks for more itself. */
export const defaultReadLimits: ReadLimits = { maxOverfetchFactor: Infinity, maxUnboundedRows: 10_000 };

const invalid = (message: string) =>
    new BackendError({ operation: "readLimits", kind: "InvalidConfiguration", retryable: false, message });

/**
 * The limits a read is held to: each one given, else the inherited one, else the default.
 * Fails with `InvalidConfiguration` for a factor below 1 or a row count that is not a
 * nonnegative integer or `Infinity`.
 */
export function resolveReadLimits(
    given: Partial<ReadLimits> | undefined,
    inherited?: Partial<ReadLimits>
): ReadLimits | BackendError {
    const maxOverfetchFactor =
        given?.maxOverfetchFactor ?? inherited?.maxOverfetchFactor ?? defaultReadLimits.maxOverfetchFactor;
    const maxUnboundedRows =
        given?.maxUnboundedRows ?? inherited?.maxUnboundedRows ?? defaultReadLimits.maxUnboundedRows;
    if (typeof maxOverfetchFactor !== "number" || !(maxOverfetchFactor >= 1))
        return invalid("maxOverfetchFactor must be a number of at least 1, or Infinity.");
    if (
        typeof maxUnboundedRows !== "number" ||
        (maxUnboundedRows !== Infinity && !(Number.isSafeInteger(maxUnboundedRows) && maxUnboundedRows >= 0))
    )
        return invalid("maxUnboundedRows must be a nonnegative integer, or Infinity.");
    return { maxOverfetchFactor, maxUnboundedRows };
}

/** A view or an RPC caller can narrow, never relax, either dimension. */
export function intersectReadLimits(
    source: ReadLimits | undefined,
    requested: ReadLimits | undefined
): ReadLimits | undefined {
    if (!requested) return source;
    if (!source) return requested;
    return {
        maxOverfetchFactor: Math.min(source.maxOverfetchFactor, requested.maxOverfetchFactor),
        maxUnboundedRows: Math.min(source.maxUnboundedRows, requested.maxUnboundedRows),
    };
}

/** A named set bounds a read even without a limit. An AND can only narrow that set. */
export function namedRows(filter: Query["where"], primaryKey: string): number {
    if (filter?.kind === "and") {
        let count = Infinity;
        for (const child of filter.value.expressions) count = Math.min(count, namedRows(child, primaryKey));
        return count;
    }
    const keys = fieldValues(filter, [primaryKey]);
    return keys?.every((key) => typeof key === "string" || (typeof key === "number" && Number.isFinite(key)))
        ? new Set(keys).size
        : Infinity;
}
export function requestedRows(query: Query | undefined, primaryKey: string): number {
    return query?.limit === undefined
        ? namedRows(query?.where, primaryKey)
        : query.limit === 0
          ? 0
          : query.limit + (query.offset ?? 0);
}

/**
 * The most rows a read may fetch when it asks for `asked` rows: its `offset + limit`, or for a
 * read without a limit, the primary keys it names, else `Infinity`.
 */
export function readBudget(limits: ReadLimits, asked: number): number {
    if (asked === Infinity) return limits.maxUnboundedRows;
    if (!(asked > 0)) return 0;
    // A factor such as 1.15 is not exact in binary: 100 * 1.15 is 114.99999999999999.
    const overfetch = Math.floor(asked * limits.maxOverfetchFactor + 1e-9);
    return Math.max(asked, Math.min(overfetch, limits.maxUnboundedRows));
}

/**
 * A read that would fetch more rows than its budget. Not retryable unless `retryable` says so:
 * the query, the data or the limits have to change. Name properties and functions in `reason`,
 * never the values a query compares.
 */
export const readLimitExceeded = (options: {
    readonly operation: string;
    /** What reads, such as "This limited read of Task". */
    readonly subject: string;
    readonly budget: number;
    readonly limits: ReadLimits;
    /** Why it needs more rows than it asks for, and what to change. */
    readonly reason: string;
    readonly retryable?: boolean;
}) =>
    new BackendError({
        operation: options.operation,
        kind: options.retryable ? "Unavailable" : "NotImplemented",
        retryable: options.retryable ?? false,
        message: `${options.subject} would fetch more than ${options.budget} rows (maxOverfetchFactor ${options.limits.maxOverfetchFactor}, maxUnboundedRows ${options.limits.maxUnboundedRows}). ${options.reason}`,
    });

/** JSON has no Infinity: the wire carries none as `null`. */
const orInfinity = (finite: Schema.Codec<number>) =>
    Schema.NullOr(finite).pipe(
        Schema.decodeTo(Schema.Number, {
            decode: SchemaGetter.transform((value: number | null) => value ?? Infinity),
            encode: SchemaGetter.transform((value: number) => (value === Infinity ? null : value)),
        })
    );
/** `ReadLimits` on the wire, such as in a protocol description. */
export const ReadLimitsCodec = Schema.Struct({
    maxOverfetchFactor: orInfinity(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1))),
    maxUnboundedRows: orInfinity(
        Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }))
    ),
});
