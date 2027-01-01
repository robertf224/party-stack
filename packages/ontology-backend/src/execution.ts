import {
    aggregateExpressionKinds,
    equalValues,
    field,
    selectField,
    sub,
} from "@party-stack/ontology-spec/query/ir";
import { rowBinding } from "@party-stack/ontology-storage";
import { Effect, Schema } from "effect";
import { BackendError } from "./errors.js";
import { objectDocument } from "./queryPlanner.js";
import type { BackendSnapshot } from "./index.js";
import type { ReadLimits } from "./readLimits.js";
import type { QueryDocument } from "@party-stack/ontology-spec";
import type { ObjectSubset } from "@party-stack/ontology-spec/query/ir";
import type { AggregateQuery, AggregateResult, Key } from "@party-stack/ontology-storage";

const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown));
export interface QuerySettings {
    readonly inputs?: Record<string, unknown>;
    readonly readLimits?: ReadLimits;
    /** Request evidence for one independent object projection. Projected data
     * without evidence can answer a query but cannot populate a replica. */
    readonly coverage?: boolean;
    /** Provider allowance after spending on earlier candidate pages. */
    readonly maxRows?: number;
}
export interface QueryResult {
    readonly data: Record<string, unknown>;
    /** Keys correspond one-to-one with data.rows. The payload occurs once on
     * the wire. An explicit incomplete result never proves an absence. */
    readonly coverage?: Omit<BackendSnapshot, "rows"> & { readonly keys: readonly Key[] };
}
export type BackendQuery = (
    document: QueryDocument,
    settings?: QuerySettings
) => Effect.Effect<QueryResult, BackendError>;

const invalid = (message: string) =>
    new BackendError({
        operation: "query",
        kind: "InvalidResponse",
        message,
        retryable: false,
    });

/** The inverse of objectDocument. The provider's filter may be broader than
 * the request. The planner applies residuals before exposing projected answers. */
export function objectResult(snapshot: BackendSnapshot, columns?: readonly string[]): QueryResult {
    const { rows, ...coverage } = snapshot;
    return {
        data: { rows: rows.map(({ value }) => (columns ? value : { value })) },
        coverage: { ...coverage, keys: rows.map(({ key }) => key) },
    };
}

export function objectSnapshot(
    result: QueryResult,
    columns?: readonly string[],
    primaryKey?: string
): Effect.Effect<BackendSnapshot, BackendError> {
    const rows: unknown = result?.data?.rows;
    const { keys, ...evidence } = result?.coverage ?? {};
    if (
        !Array.isArray(rows) ||
        (result.coverage !== undefined &&
            (typeof result.coverage?.complete !== "boolean" ||
                !Array.isArray(keys) ||
                keys.length !== rows.length)) ||
        (!result.coverage && !primaryKey)
    )
        return Effect.fail(invalid("Missing or inconsistent object coverage."));
    const objects: Array<BackendSnapshot["rows"][number]> = [];
    for (let i = 0; i < rows.length; i++) {
        const row: unknown = rows[i];
        const value = columns ? row : isRecord(row) ? row.value : undefined;
        if (!isRecord(value)) return Effect.fail(invalid("Missing object value."));
        const key = keys ? keys[i] : primaryKey && value[primaryKey];
        if (
            (typeof key !== "string" && (typeof key !== "number" || !Number.isFinite(key))) ||
            (primaryKey && primaryKey in value && value[primaryKey] !== key)
        )
            return Effect.fail(invalid("Missing or inconsistent object key."));
        objects.push({ key, value });
    }
    return Effect.succeed({ complete: true, ...evidence, rows: objects });
}

/** Only the replication and planning layers consume object coverage. */
export function readObjects(
    backend: { readonly execute: BackendQuery },
    subset: ObjectSubset,
    options?: Pick<QuerySettings, "readLimits">
) {
    return backend
        .execute(objectDocument(subset), { ...options, coverage: true })
        .pipe(Effect.flatMap((result) => objectSnapshot(result)));
}
export const queryData = (
    backend: { readonly execute: BackendQuery },
    document: QueryDocument,
    settings?: Pick<QuerySettings, "readLimits" | "inputs">
) => backend.execute(document, settings).pipe(Effect.map((result) => result.data));

/** Lowering has already resolved captured values. Use the same document
 * for a capability probe and execution, including aggregate fragments. */
export const aggregateDocument = (objectType: string, query: AggregateQuery): QueryDocument => ({
    select: [
        sub("rows", {
            from: { source: { objectType }, binding: rowBinding },
            ...(query.where ? { where: query.where } : {}),
            groupBy: { binding: "group", keys: [...query.keys] },
            accuracy: query.accuracy,
            select: [
                ...query.keys.map(({ name }) => selectField(name, field("group", name))),
                ...query.measures.map(({ name, expression }) => selectField(name, expression)),
            ],
        }),
    ],
});

const aggregates: ReadonlySet<string> = new Set(aggregateExpressionKinds);
/** Match only the shape a storage aggregate can implement in full. Order,
 * paging, computed projections and correlations stay in the shared planner. */
export function aggregateRead(document: QueryDocument) {
    const root = document.select[0];
    if (document.select.length !== 1 || root?.kind !== "sub") return;
    const { from, groupBy, where, select, accuracy } = root.value.query;
    const objectType = from.source.objectType;
    if (!objectType || !groupBy) return;
    const measures: Array<AggregateQuery["measures"][number]> = [];
    for (const item of select.slice(groupBy.keys.length)) {
        if (item.kind !== "field" || !aggregates.has(item.value.expression.kind)) return;
        measures.push({ name: item.value.name, expression: item.value.expression });
    }
    const query: AggregateQuery = {
        ...(where ? { where } : {}),
        keys: groupBy.keys,
        measures,
        accuracy: accuracy ?? "exact",
    };
    if (!equalValues(document, aggregateDocument(objectType, query))) return;
    return { objectType, query };
}

export function aggregateResult(
    query: AggregateQuery,
    result: AggregateResult
): Effect.Effect<QueryResult, BackendError> {
    if (query.accuracy === "exact" && (result.approximate || result.truncated))
        return Effect.fail(invalid("An exact aggregate returned an estimate."));
    return Effect.succeed({ data: { rows: query.accuracy === "exact" ? result.rows : result } });
}
export function aggregateSnapshot(
    query: AggregateQuery,
    result: QueryResult
): Effect.Effect<AggregateResult, BackendError> {
    const value = result.data.rows;
    if (query.accuracy === "approximate") {
        if (
            isRecord(value) &&
            Array.isArray(value.rows) &&
            value.rows.every(isRecord) &&
            typeof value.approximate === "boolean" &&
            typeof value.truncated === "boolean"
        )
            return Effect.succeed({
                rows: value.rows,
                approximate: value.approximate,
                truncated: value.truncated,
            });
    } else if (Array.isArray(value) && value.every(isRecord)) {
        return Effect.succeed({ rows: value, approximate: false, truncated: false });
    }
    return Effect.fail(invalid("Invalid aggregate result."));
}
