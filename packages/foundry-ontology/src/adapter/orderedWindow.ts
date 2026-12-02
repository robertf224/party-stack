import { resolveType } from "@party-stack/ontology-spec/utils";
import {
    and,
    cursorOf,
    evaluateQuery,
    field,
    isUndefined,
    not,
    throughCursor,
} from "@party-stack/ontology-storage";
import { analyzeSubsetFilter } from "./subsetFilter.js";
import type { ArrayProperties } from "./subsetFilter.js";
import type { SearchJsonQueryV2, SearchOrderByV2 } from "@osdk/foundry.ontologies";
import type { ObjectTypeDef, OntologyIR } from "@party-stack/ontology-spec";
import type { Filter, Key, Order, Query, Row } from "@party-stack/ontology-storage";

/**
 * Loading an ordered, limited subset as only its window.
 *
 * Foundry can order a search and stop after a number of rows, but its ordering rules are its
 * own: it has no null placement option, and how it collates strings or breaks ties is not
 * part of its contract. A window that Foundry ordered is therefore never trusted as returned.
 * Each one is proven with a second, filter-only request:
 *
 * 1. Ask for the first rows in Foundry's order. A leading order field that may be missing is
 *    read as two filtered segments, missing and present, in the order the query places them,
 *    so Foundry never has to place a missing value itself.
 * 2. Sort those rows locally. If there are fewer than the limit, every search ran out of
 *    rows and they are the whole filtered result.
 * 3. Otherwise ask Foundry which rows match the filter and sort at or before the last one,
 *    stated as a filter (`throughCursor`). If those are exactly the rows of step 1, no other
 *    row belongs in the window, whatever order Foundry used.
 *
 * Step 3 relies only on what filter pushdown already relies on: that Foundry's `eq`, range
 * and `isNull` filters agree with storage's (see `subsetFilter.ts`). Anything that cannot be
 * proven falls back to loading every row the filter matches, which is always correct.
 */

/** Property types whose decoded values storage compares the way Foundry's ranges do. */
const sortable: ReadonlySet<string> = new Set(["string", "integer", "float", "double", "date", "timestamp"]);

export interface WindowPlan {
    /** Rows to return: the query's leading prefix, offset included. */
    readonly limit: number;
    /** The query's order, by which the rows are sorted and compared locally. */
    readonly order: readonly Order[];
    /** The same order for Foundry, ending in the primary key. */
    readonly fields: SearchOrderByV2["fields"];
    /** A leading order field that may be missing, and where the query places missing values. */
    readonly leading?: { readonly name: string; readonly missingFirst: boolean };
    /** Identifies the object type and order, for remembering what Foundry could not serve. */
    readonly signature: string;
}

/** The window to ask Foundry for, or why this query has none. */
export function planWindow(
    ir: OntologyIR,
    definition: ObjectTypeDef,
    query: Query | undefined
): WindowPlan | "unlimited" | "cursor" | "order" {
    if (query?.limit === undefined) return "unlimited";
    if (query.after !== undefined) return "cursor";
    const order = query.orderBy ?? [];
    const fields: SearchOrderByV2["fields"][number][] = [];
    let leading: WindowPlan["leading"];
    let keyed = false;
    for (const [index, term] of order.entries()) {
        const name = term.field.path.length === 1 ? term.field.path[0]! : undefined;
        const property = definition.properties.find((candidate) => candidate.name === name);
        if (!name || !property) return "order";
        let type = resolveType(ir, property.type);
        const optional = type.kind === "optional";
        if (type.kind === "optional") type = resolveType(ir, type.value.type);
        if (!sortable.has(type.kind)) return "order";
        const descending = term.direction === "desc";
        if (index === 0 && optional && name !== definition.primaryKey)
            leading = { name, missingFirst: (term.nulls ?? (descending ? "last" : "first")) === "first" };
        // Nothing after the primary key can change the order.
        if (!keyed) fields.push({ field: name, direction: descending ? "desc" : "asc" });
        keyed ||= name === definition.primaryKey;
    }
    if (!keyed) fields.push({ field: definition.primaryKey, direction: "asc" });
    return {
        limit: (query.offset ?? 0) + query.limit,
        order,
        fields,
        leading,
        signature: JSON.stringify([definition.name, fields, leading]),
    };
}

export type WindowSearch = (options: {
    readonly where: SearchJsonQueryV2 | undefined;
    readonly orderBy?: SearchOrderByV2;
    readonly limit: number;
    /** Only the primary key of each row is needed. */
    readonly keysOnly?: boolean;
}) => Promise<readonly Record<string, unknown>[]>;

export type WindowResult =
    | { readonly rows: readonly Record<string, unknown>[]; readonly requests: number }
    /** Not proven: `filter`, an order value or boundary Foundry's filters cannot state exactly;
     * `mismatch`, Foundry's rows through the boundary were not the rows it returned. */
    | { readonly declined: "filter" | "mismatch"; readonly requests: number };

// UTF-16 order (storage) and code point order (Foundry's ranges) agree against a string that
// has no surrogate or later code unit.
const comparable = (value: unknown) => typeof value !== "string" || !/[\uD800-￿]/.test(value);

/** One attempt at a proven window. Search failures are the caller's to classify. */
export async function loadWindow(
    plan: WindowPlan,
    definition: ObjectTypeDef,
    where: Filter | undefined,
    properties: { readonly arrays: ArrayProperties; readonly nullFree: ReadonlySet<string> },
    search: WindowSearch
): Promise<WindowResult> {
    let requests = 0;
    if (plan.limit === 0) return { rows: [], requests };
    // A filter is sent only if Foundry answers it exactly: a superset would be cut off by
    // the limit before the rows that do not match are dropped.
    const exact = (
        filter: Filter | undefined
    ): { readonly query: SearchJsonQueryV2 | undefined } | undefined => {
        if (!filter) return { query: undefined };
        const translated = analyzeSubsetFilter(filter, properties.arrays, properties.nullFree);
        return translated.predicates.every((predicate) => predicate.execution === "source")
            ? { query: translated.query }
            : undefined;
    };
    const all = (...filters: (Filter | undefined)[]) => {
        const present = filters.filter((filter): filter is Filter => filter !== undefined);
        return present.length > 1 ? and(...present) : present[0];
    };
    const key = definition.primaryKey;
    const segments: { readonly where: Filter | undefined; readonly fields: SearchOrderByV2["fields"] }[] = [];
    if (plan.leading) {
        const missing = isUndefined(field(plan.leading.name));
        const absent = { where: all(where, missing), fields: plan.fields.slice(1) };
        const present = { where: all(where, not(missing)), fields: plan.fields };
        segments.push(...(plan.leading.missingFirst ? [absent, present] : [present, absent]));
    } else segments.push({ where, fields: plan.fields });
    const values: Record<string, unknown>[] = [];
    for (const segment of segments) {
        if (values.length >= plan.limit) break;
        const filter = exact(segment.where);
        if (!filter) return { declined: "filter", requests };
        requests++;
        values.push(
            ...(await search({
                where: filter.query,
                orderBy: { fields: segment.fields },
                limit: plan.limit - values.length,
            }))
        );
    }
    const rows = values.map((value): Row<Record<string, unknown>> => ({ key: value[key] as Key, value }));
    const keys = new Set(rows.map((row) => row.key));
    if (keys.size !== rows.length) return { declined: "mismatch", requests };
    // Fewer rows than asked for: every search ended, so these are all the filter matches.
    if (rows.length < plan.limit) return { rows: values, requests };
    const last = evaluateQuery(rows, { orderBy: plan.order }).at(-1)!;
    const end = cursorOf(last, { orderBy: plan.order });
    // `throughCursor` reads a missing value as undefined, which decoding leaves; and a string
    // boundary must compare the same in both orders.
    if (
        rows.some((row) => plan.order.some((term) => row.value[term.field.path[0]!] === null)) ||
        ![...end.values, end.key].every(comparable)
    )
        return { declined: "filter", requests };
    const through = exact(all(where, throughCursor(plan.order, end, field(key))));
    if (!through) return { declined: "filter", requests };
    requests++;
    const within = await search({ where: through.query, limit: plan.limit + 1, keysOnly: true });
    return within.length === rows.length && within.every((value) => keys.has(value[key] as Key))
        ? { rows: values, requests }
        : { declined: "mismatch", requests };
}
