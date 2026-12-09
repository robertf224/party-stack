import { OntologyObjectSets } from "@osdk/foundry.ontologies";
import { resolveType } from "@party-stack/ontology-spec/utils";
import { and, eq, field as storageField, not, rebindFilter, rowBinding } from "@party-stack/ontology-storage";
import { scalarKey, timeBucketValue } from "@party-stack/ontology-storage/query";
import { Temporal } from "temporal-polyfill";
import { foundryErrorName } from "./foundryErrors.js";
import { filteredObjectSet } from "./foundryObjectSearch.js";
import { exactSubsetFilter, arrayProperties, nullFreeProperties } from "./subsetFilter.js";
import type {
    AggregateObjectSetRequestV2,
    AggregateObjectsResponseV2,
    AggregationGroupByV2,
    AggregationV2,
    PropertyIdentifier,
    SearchJsonQueryV2,
    TimeUnit,
} from "@osdk/foundry.ontologies";
import type { OntologyClient } from "@party-stack/foundry-client";
import type { Expression, ObjectTypeDef, OntologyIR, TypeDef } from "@party-stack/ontology-spec";
import type { AggregateSnapshot, AggregateSubset } from "@party-stack/ontology-spec/query/ir";
import type { Filter } from "@party-stack/ontology-storage";

/** A grouped query part Foundry's aggregate endpoint cannot answer exactly as asked. */
export class FoundryAggregateUnsupported extends Error {
    override readonly name = "FoundryAggregateUnsupported";
}
const unsupported = (message: string): never => {
    throw new FoundryAggregateUnsupported(message);
};

/** Foundry caps each grouping; groups past it are reported as excluded items. */
const MAX_GROUPS = 10_000;
/** Calendar buckets in a local time zone become explicit ranges; this bounds how many. */
const MAX_RANGES = 2_000;
const fixedUnits: Partial<Record<string, TimeUnit>> = {
    millisecond: "MILLISECONDS",
    second: "SECONDS",
    minute: "MINUTES",
    hour: "HOURS",
};
const fixedMilliseconds: Partial<Record<string, number>> = {
    millisecond: 1,
    second: 1_000,
    minute: 60_000,
    hour: 3_600_000,
};
const calendarUnits: Partial<Record<string, TimeUnit>> = {
    day: "DAYS",
    week: "WEEKS",
    month: "MONTHS",
    year: "YEARS",
};
const tag = (value: unknown) =>
    typeof value === "object" && value !== null
        ? (Reflect.get(value, Symbol.toStringTag) as unknown)
        : undefined;
const isoInstant = /\d{4}-\d{2}-\d{2}T[^\s/]+?(?:Z|[+-]\d{2}:?\d{2})/;
const isoDate = /\d{4}-\d{2}-\d{2}/;
const literal = (e: Expression | undefined) =>
    e?.kind === "literal" ? (e.value as { readonly value?: unknown }).value : undefined;
const fieldPath = (e: Expression) =>
    e.kind === "getAt" && e.value.source.kind === "localReference" && e.value.source.value.name === rowBinding
        ? e.value.path
        : undefined;
/** A property, or a field of a struct property, that Foundry groups or measures. `key` is its path
 * joined with `.`, which is also how Foundry names it in a group. */
interface Target {
    readonly key: string;
    readonly path: readonly string[];
    readonly on: { readonly field: string } | { readonly propertyIdentifier: PropertyIdentifier };
}
const targetOf = (e: Expression | undefined, what: string): Target => {
    const path = e && fieldPath(e);
    if (path?.length === 1) return { key: path[0]!, path, on: { field: path[0]! } };
    if (path?.length === 2)
        return {
            key: path.join("."),
            path,
            on: {
                propertyIdentifier: {
                    type: "structField",
                    propertyApiName: path[0]!,
                    structFieldApiName: path[1]!,
                },
            },
        };
    return unsupported(`Foundry aggregates ${what} by a property or a struct field only.`);
};

/** The literal bounds a top-level conjunction places on one property: `[from, to)`. */
function bounds(where: Filter | undefined, key: string): { from?: unknown; to?: unknown } {
    const found: { from?: unknown; to?: unknown } = {};
    const visit = (e: Filter) => {
        if (e.kind === "and") return e.value.expressions.forEach(visit);
        if (!["gte", "gt", "lt", "lte"].includes(e.kind) || !("left" in e.value)) return;
        const { left, right } = e.value as { left: Expression; right: Expression };
        const [path, value, flipped] = fieldPath(left)
            ? [fieldPath(left), literal(right), false]
            : [fieldPath(right), literal(left), true];
        if (path?.join(".") !== key || value == null) return;
        const lower = (e.kind === "gte" || e.kind === "gt") !== flipped;
        if (lower) found.from = value;
        else found.to = value;
    };
    if (where) visit(where);
    return found;
}
/** Epoch milliseconds of a timestamp or date value, for range bounds and matching. */
const epochMs = (value: unknown): number | undefined => {
    if (typeof value === "number") return value;
    if (value instanceof Date) return value.getTime();
    if (tag(value) === "Temporal.Instant")
        return Temporal.Instant.from(String(value as string)).epochMilliseconds;
    if (tag(value) === "Temporal.PlainDate")
        return Temporal.PlainDate.from(String(value as string)).toZonedDateTime("UTC").epochMilliseconds;
    if (typeof value === "string") {
        const instant = isoInstant.exec(value)?.[0];
        if (instant) return Temporal.Instant.from(instant).epochMilliseconds;
        const date = isoDate.exec(value)?.[0];
        if (date) return Temporal.PlainDate.from(date).toZonedDateTime("UTC").epochMilliseconds;
    }
    return undefined;
};

interface Grouping {
    readonly name: string;
    /** The grouped property's key in Foundry's groups. */
    readonly key: string;
    readonly groupBy: AggregationGroupByV2;
    /** Group value from Foundry to the key's value. */
    readonly decode: (raw: unknown) => unknown;
}
interface Metric {
    readonly name: string;
    readonly aggregation: AggregationV2;
    /** Rows this metric reads beyond the subset's filter. */
    readonly filter?: Filter;
    readonly decode: (raw: unknown) => unknown;
    readonly empty: unknown;
}

export interface FoundryAggregateOptions {
    readonly client: OntologyClient;
    readonly ir: OntologyIR;
    readonly definition: ObjectTypeDef;
    readonly decodeValue: (type: TypeDef, value: unknown) => unknown;
    readonly signal?: AbortSignal;
}

/**
 * Answer an aggregate subset with Foundry's aggregate endpoint, or throw
 * `FoundryAggregateUnsupported`. Each distinct measure filter is one request, joined on the
 * group keys; the unfiltered request lists the groups.
 */
export async function aggregateFoundryObjects(
    options: FoundryAggregateOptions,
    subset: AggregateSubset
): Promise<AggregateSnapshot> {
    const { ir, definition } = options;
    const exact = subset.accuracy === "exact";
    const local = (e: Expression) => rebindFilter(e, rowBinding, subset.from.binding);
    const where = subset.where && local(subset.where);
    const arrays = arrayProperties(ir, definition);
    const nullFree = nullFreeProperties(ir, definition);
    const translate = (filter: Filter | undefined) =>
        exactSubsetFilter(filter, arrays, nullFree) ??
        unsupported("Foundry cannot filter these rows exactly for an aggregate.");
    const base = translate(where).query;
    const present = (type: TypeDef) => {
        const resolved = resolveType(ir, type);
        return resolved.kind === "optional" ? resolveType(ir, resolved.value.type) : resolved;
    };
    const typeOf = ({ path }: Target): TypeDef => {
        const property =
            definition.properties.find((p) => p.name === path[0]) ??
            unsupported(`Unknown property ${path[0]}.`);
        if (path.length === 1) return property.type;
        const struct = present(property.type);
        const field =
            struct.kind === "struct" ? struct.value.fields.find((f) => f.name === path[1]) : undefined;
        return field?.type ?? unsupported(`Unknown struct field ${path.join(".")}.`);
    };
    const kindOf = (target: Target) => present(typeOf(target)).kind;
    // Foundry reports a timestamp metric as epoch milliseconds or as an ISO string.
    const decodeAs = (target: Target) => (raw: unknown) => {
        if (raw == null) return undefined;
        const kind = kindOf(target);
        if (kind === "timestamp" && typeof raw === "number")
            return Temporal.Instant.fromEpochMilliseconds(raw);
        return options.decodeValue(typeOf(target), raw);
    };

    const groupings: Grouping[] = subset.keys.map((key) => {
        const e = local(key.expression);
        if (e.kind !== "timeBucket") {
            const target = targetOf(e, "groups");
            return {
                name: key.name,
                key: target.key,
                groupBy: {
                    type: "exact",
                    ...target.on,
                    maxGroupCount: MAX_GROUPS,
                    includeNullValues: true,
                },
                decode: decodeAs(target),
            };
        }
        const target = targetOf(e.value.expression, "time buckets");
        const kind = kindOf(target);
        if (kind !== "timestamp" && kind !== "date")
            unsupported("Time buckets need a timestamp or date property.");
        const step = e.value.step ?? 1;
        const zone = literal(e.value.timeZone) ?? "UTC";
        const timeZone =
            typeof zone === "string" ? zone : unsupported("A bucket time zone must be a literal.");
        const bucket = (value: unknown) =>
            timeBucketValue(value, { unit: e.value.unit, step, timeZone, origin: literal(e.value.origin) });
        const fixedUnit = fixedUnits[e.value.unit];
        if (fixedUnit) {
            const size = fixedMilliseconds[e.value.unit]! * step;
            const origin = epochMs(literal(e.value.origin) ?? 0) ?? 0;
            // Foundry's fixed intervals start at the Unix epoch.
            if (origin % size !== 0) unsupported("Foundry buckets fixed intervals from the Unix epoch only.");
            return {
                name: key.name,
                key: target.key,
                groupBy: { type: "duration", ...target.on, unit: fixedUnit, value: step },
                decode: (raw) => (raw == null ? undefined : bucket(decodeAs(target)(raw))),
            };
        }
        // Foundry's calendar intervals are UTC days, Monday weeks, months and years, one at a time.
        if ((timeZone === "UTC" || kind === "date") && step === 1)
            return {
                name: key.name,
                key: target.key,
                groupBy: { type: "duration", ...target.on, unit: calendarUnits[e.value.unit]!, value: 1 },
                decode: (raw) => (raw == null ? undefined : bucket(decodeAs(target)(raw))),
            };
        // Other calendars become one range per bucket, over the window the filter bounds.
        const { from, to } = bounds(where, target.key);
        if (from == null || to == null)
            unsupported("Local calendar buckets need the query to bound their property on both sides.");
        const advance = (start: unknown) =>
            bucket(
                kind === "date"
                    ? Temporal.PlainDate.from(String(start as string)).add({ [`${e.value.unit}s`]: step })
                    : Temporal.Instant.from(String(start as string))
                          .toZonedDateTimeISO(timeZone)
                          .add({ [`${e.value.unit}s`]: step })
                          .toInstant()
            );
        const ranges: { start: unknown; end: unknown }[] = [];
        const last = epochMs(to)!;
        for (let start = bucket(from); epochMs(start)! < last; start = advance(start)) {
            if (ranges.length >= MAX_RANGES)
                unsupported("Too many calendar buckets for one Foundry request.");
            ranges.push({ start, end: advance(start) });
        }
        const encode = (value: unknown) => String(value as string);
        return {
            name: key.name,
            key: target.key,
            groupBy: {
                type: "ranges",
                ...target.on,
                ranges: ranges.map((range) => ({
                    startValue: encode(range.start),
                    endValue: encode(range.end),
                })),
            },
            decode: (raw) => {
                const startValue =
                    typeof raw === "object" && raw !== null && "startValue" in raw ? raw.startValue : raw;
                const at = epochMs(startValue);
                return at === undefined
                    ? undefined
                    : ranges.find((range) => epochMs(range.start) === at)?.start;
            },
        };
    });
    if (new Set(groupings.map((g) => g.key)).size < groupings.length)
        unsupported("Foundry groups by each property once per request.");

    const metrics: Metric[] = subset.measures.map((measure) => {
        const e = local(measure.expression);
        const number = (raw: unknown) => (raw == null ? undefined : Number(raw));
        switch (e.kind) {
            case "count": {
                if (e.value.distinct) {
                    const target = targetOf(e.value.expression, "distinct counts");
                    return {
                        name: measure.name,
                        aggregation: { type: "exactDistinct", ...target.on, name: measure.name },
                        filter: e.value.where,
                        decode: number,
                        empty: 0,
                    };
                }
                // COUNT(expression) counts the rows where it is present.
                const present = e.value.expression
                    ? not(eq(storageField(...targetOf(e.value.expression, "counts").path), undefined))
                    : undefined;
                const filter =
                    present && e.value.where ? and(e.value.where, present) : (present ?? e.value.where);
                return {
                    name: measure.name,
                    aggregation: { type: "count", name: measure.name },
                    filter,
                    decode: number,
                    empty: 0,
                };
            }
            case "sum":
            case "avg":
            case "min":
            case "max": {
                const target = targetOf(e.value.expression, e.kind);
                return {
                    name: measure.name,
                    aggregation: { type: e.kind, ...target.on, name: measure.name },
                    filter: e.value.where,
                    decode: e.kind === "min" || e.kind === "max" ? decodeAs(target) : number,
                    empty: undefined,
                };
            }
            case "percentile": {
                if (exact) unsupported("Foundry computes percentiles only approximately.");
                const target = targetOf(e.value.expression, "percentiles");
                return {
                    name: measure.name,
                    aggregation: {
                        type: "approximatePercentile",
                        ...target.on,
                        name: measure.name,
                        approximatePercentile: e.value.fraction * 100,
                    },
                    filter: e.value.where,
                    decode: number,
                    empty: undefined,
                };
            }
            default:
                return unsupported(`Unsupported aggregate ${e.kind}.`);
        }
    });

    // One request per distinct filter; the unfiltered one always runs, to list every group.
    const requests = new Map<string, { filter?: SearchJsonQueryV2; metrics: Metric[] }>([
        ["", { metrics: [] }],
    ]);
    for (const metric of metrics) {
        const id = metric.filter ? JSON.stringify(metric.filter) : "";
        const request = requests.get(id) ?? { filter: translate(metric.filter).query, metrics: [] };
        request.metrics.push(metric);
        requests.set(id, request);
    }
    // Each group's row count tells a real group from an empty interval bucket. An unfiltered count
    // the query already asks for is that count; otherwise the first request adds one.
    const rowCount = requests.get("")!.metrics.find((m) => m.aggregation.type === "count");
    const groupsMetric = rowCount?.name ?? "__groups";
    const run = async (request: { filter?: SearchJsonQueryV2; metrics: Metric[] }, primary: boolean) => {
        const filters = [base, request.filter].filter((q): q is SearchJsonQueryV2 => q !== undefined);
        const aggregation = [
            ...request.metrics.map((m) => m.aggregation),
            ...(primary && !rowCount ? [{ type: "count", name: groupsMetric } as const] : []),
        ];
        const body = (aggregations: AggregationV2[]): AggregateObjectSetRequestV2 => ({
            aggregation: aggregations,
            objectSet: filteredObjectSet(
                definition.name,
                filters.length
                    ? filters.length === 1
                        ? filters[0]
                        : { type: "and", value: filters }
                    : undefined
            ),
            groupBy: groupings.map((g) => g.groupBy),
            accuracy: exact ? "REQUIRE_ACCURATE" : "ALLOW_APPROXIMATE",
        });
        const send = (aggregations: AggregationV2[]) =>
            OntologyObjectSets.aggregate(
                options.signal
                    ? {
                          ...options.client,
                          fetch: (input: RequestInfo | URL, init?: RequestInit) =>
                              options.client.fetch(input, { ...init, signal: options.signal }),
                      }
                    : options.client,
                options.client.ontologyRid,
                body(aggregations)
            );
        try {
            return { response: await send(aggregation), estimatedDistinct: false };
        } catch (cause) {
            // Some Foundry stores reject exact distinct counts; estimate them when allowed.
            const distinct = aggregation.some((a) => a.type === "exactDistinct");
            if (exact || !distinct || foundryErrorName(cause) === undefined) throw cause;
            const estimated = aggregation.map((a) =>
                a.type === "exactDistinct" ? ({ ...a, type: "approximateDistinct" } as AggregationV2) : a
            );
            return { response: await send(estimated), estimatedDistinct: true };
        }
    };
    const entries = [...requests.values()];
    const responses = await Promise.all(entries.map((request, i) => run(request, i === 0)));

    const keyOf = (group: Record<string, unknown>) =>
        JSON.stringify(groupings.map((g) => scalarKey(g.decode(group[g.key]))));
    const rows = new Map<string, Record<string, unknown>>();
    for (const item of responses[0]!.response.data) {
        // Foundry's interval groupings include empty buckets; a group exists only if rows do.
        if (Number(item.metrics.find((m) => m.name === groupsMetric)?.value ?? 1) === 0) continue;
        const row: Record<string, unknown> = {};
        for (const g of groupings) row[g.name] = g.decode(item.group[g.key]);
        for (const metric of metrics) row[metric.name] = metric.empty;
        rows.set(keyOf(item.group), row);
    }
    entries.forEach((request, i) => {
        for (const item of responses[i]!.response.data) {
            const row = rows.get(keyOf(item.group));
            if (!row) continue;
            for (const metric of request.metrics) {
                const value = item.metrics.find((m) => m.name === metric.name)?.value;
                row[metric.name] = value == null ? metric.empty : metric.decode(value);
            }
        }
    });
    // Without keys there is exactly one group, even when Foundry reports none.
    if (!groupings.length && !rows.size)
        rows.set("[]", Object.fromEntries(metrics.map((m) => [m.name, m.empty])));
    const approximate = responses.some(
        ({ response, estimatedDistinct }) =>
            estimatedDistinct || (response as AggregateObjectsResponseV2).accuracy === "APPROXIMATE"
    );
    const truncated = responses.some(({ response }) => (response.excludedItems ?? 0) > 0);
    return { rows: [...rows.values()], approximate, truncated };
}
