import { resolveType } from "@party-stack/ontology-spec/utils";
import { and, evaluateQuery, field, isUndefined, not, throughCursor } from "@party-stack/ontology-storage";
import { analyzeSubsetFilter } from "./subsetFilter.js";
import type { ArrayProperties } from "./subsetFilter.js";
import type { SearchJsonQueryV2, SearchOrderByV2 } from "@osdk/foundry.ontologies";
import type { ObjectTypeDef, OntologyIR } from "@party-stack/ontology-spec";
import type { Cursor, Filter, Order, Query } from "@party-stack/ontology-storage";

/**
 * Loading an ordered, limited subset as only its window, in one request.
 *
 * Foundry's search orders as storage does. Foundry does not document its ordering, so it was
 * measured (December 2026) against two production stacks: full ordered scans of object types
 * with about 3,000, 7,900 and 700 objects, by string, integer and timestamp properties, several
 * of them often missing, in both directions; with and without the primary key as a second
 * field; and limited requests of 1, 37 and 250 rows compared with the full scan's first rows.
 * Every scan agreed with storage's order, every limited request with the scan's prefix:
 *
 * - Strings compare case-sensitively by character code, as storage's lexical order does.
 * - A missing value is the lowest value: first ascending, last descending. Foundry has no
 *   option to place it elsewhere.
 * - Timestamps compare as instants, numbers and dates by value.
 * - Rows that tie on every requested field come back in no particular order, so the primary
 *   key always ends the requested order, and Foundry honours it.
 * - There is no substring match: a `wildcard` or `regex` that starts with a wildcard fails, so
 *   a `like` is sent only as a word prefix, a superset checked locally.
 *
 * So Foundry's first rows are the query's first rows whenever the query places missing values
 * as Foundry does. When the leading field may be missing and the query places those rows the
 * other way, the missing and present rows are read as two filtered segments in the query's
 * order; the second is asked for only if the first does not fill the window. A later field
 * placed the other way cannot be split like that, and is loaded in full.
 *
 * Storage compares strings by UTF-16 code unit and Foundry by code point. They disagree only
 * between a character in U+E000 to U+FFFF and one above U+FFFF (an emoji, say) at the same
 * position: rare enough to accept for ordering. A cursor holding such a character, whose
 * range filter could select different rows, is loaded in full.
 */

/** Property types whose decoded values storage orders the way Foundry does. */
const sortable: ReadonlySet<string> = new Set(["string", "integer", "float", "double", "date", "timestamp"]);

/** Where Foundry places a missing value: it is the lowest value of every order. */
const foundryMissingFirst = (descending: boolean) => !descending;

export interface WindowPlan {
    /** Rows to return: the query's leading prefix, offset included. */
    readonly limit: number;
    /** The query's order, by which the rows are sorted and compared locally. */
    readonly order: readonly Order[];
    /** The same order for Foundry, ending in the primary key. */
    readonly fields: SearchOrderByV2["fields"];
    /** A leading order field that may be missing and that the query places where Foundry does
     * not: its missing and present rows are read apart. */
    readonly split?: { readonly name: string; readonly missingFirst: boolean };
    /** Where the window starts: the rows after this cursor. */
    readonly after?: Cursor;
}

/** The window to ask Foundry for, or why this query has none. */
export function planWindow(
    ir: OntologyIR,
    definition: ObjectTypeDef,
    query: Query | undefined
): WindowPlan | "unlimited" | "order" {
    if (query?.limit === undefined) return "unlimited";
    // An offset counted from a cursor is not a prefix Foundry can be asked for.
    if (query.after !== undefined && query.offset) return "order";
    const order = query.orderBy ?? [];
    const fields: SearchOrderByV2["fields"][number][] = [];
    let split: WindowPlan["split"];
    let keyed = false;
    for (const [index, term] of order.entries()) {
        // Nothing after the primary key can change the order.
        if (keyed) break;
        const name = term.field.path.length === 1 ? term.field.path[0]! : undefined;
        const property = definition.properties.find((candidate) => candidate.name === name);
        if (!name || !property) return "order";
        let type = resolveType(ir, property.type);
        const optional = type.kind === "optional";
        if (type.kind === "optional") type = resolveType(ir, type.value.type);
        if (!sortable.has(type.kind)) return "order";
        const descending = term.direction === "desc";
        const missingFirst = (term.nulls ?? (descending ? "last" : "first")) === "first";
        if (optional && name !== definition.primaryKey && missingFirst !== foundryMissingFirst(descending)) {
            if (index > 0) return "order";
            split = { name, missingFirst };
        }
        fields.push({ field: name, direction: descending ? "desc" : "asc" });
        keyed = name === definition.primaryKey;
    }
    if (!keyed) fields.push({ field: definition.primaryKey, direction: "asc" });
    return {
        limit: (query.offset ?? 0) + query.limit,
        order,
        fields,
        ...(split ? { split } : {}),
        ...(query.after ? { after: query.after } : {}),
    };
}

export type WindowSearch = (options: {
    readonly where: SearchJsonQueryV2 | undefined;
    readonly orderBy?: SearchOrderByV2;
    readonly limit: number;
}) => Promise<readonly Record<string, unknown>[]>;

export type WindowResult =
    | { readonly rows: readonly Record<string, unknown>[]; readonly requests: number }
    /** A cursor holding a string whose range Foundry would compare differently. */
    | { readonly declined: "filter"; readonly requests: number };

// UTF-16 order (storage) and code point order (Foundry's ranges) agree against a string that
// has no surrogate or later code unit.
const comparable = (value: unknown) => typeof value !== "string" || !/[\uD800-￿]/.test(value);

/** Asks Foundry for a window. Search failures are the caller's to classify. */
export async function loadWindow(
    plan: WindowPlan,
    definition: ObjectTypeDef,
    where: Filter | undefined,
    properties: { readonly arrays: ArrayProperties; readonly nullFree: ReadonlySet<string> },
    search: WindowSearch
): Promise<WindowResult> {
    let requests = 0;
    if (plan.limit === 0) return { rows: [], requests };
    const all = (...filters: (Filter | undefined)[]) => {
        const present = filters.filter((filter): filter is Filter => filter !== undefined);
        return present.length > 1 ? and(...present) : present[0];
    };
    const key = definition.primaryKey;
    const after = (order: readonly Order[], row: Record<string, unknown>): Filter | undefined => {
        const cursor: Cursor = {
            values: order.map((term) => row[term.field.path[0]!]) as Cursor["values"],
            key: row[key] as Cursor["key"],
        };
        return [...cursor.values, cursor.key].every(comparable)
            ? not(throughCursor(order, cursor, field(key)))
            : undefined;
    };
    let start: Filter | undefined;
    if (plan.after) {
        if (![...plan.after.values, plan.after.key].every(comparable))
            return { declined: "filter", requests };
        start = not(throughCursor(plan.order, plan.after, field(key)));
    }
    const segments: { readonly where: Filter | undefined; readonly fields: SearchOrderByV2["fields"] }[] = [];
    if (plan.split) {
        const missing = isUndefined(field(plan.split.name));
        const absent = { where: all(where, start, missing), fields: plan.fields.slice(1) };
        const present = { where: all(where, start, not(missing)), fields: plan.fields };
        segments.push(...(plan.split.missingFirst ? [absent, present] : [present, absent]));
    } else segments.push({ where: all(where, start), fields: plan.fields });
    const rows: Record<string, unknown>[] = [];
    for (const segment of segments) {
        // The segment's order as Foundry applies it, missing values lowest, to continue from a row.
        const order: Order[] = segment.fields.map((term) => ({
            field: field(term.field),
            direction: term.direction === "desc" ? "desc" : "asc",
            nulls: term.direction === "desc" ? "last" : "first",
        }));
        let from: Filter | undefined;
        let size = plan.limit - rows.length;
        while (rows.length < plan.limit) {
            const filter = all(segment.where, from);
            const translated = filter
                ? analyzeSubsetFilter(filter, properties.arrays, properties.nullFree)
                : undefined;
            const exact =
                !translated || translated.predicates.every((predicate) => predicate.execution === "source");
            const wanted = plan.limit - rows.length;
            requests++;
            const batch = await search({
                where: translated?.query,
                orderBy: { fields: segment.fields },
                limit: exact ? wanted : size,
            });
            // Foundry answers this filter with a superset: its rows are checked here, and the
            // next rows asked for, twice as many each time, until the window is full.
            const kept = exact
                ? batch
                : batch.filter(
                      (value) =>
                          evaluateQuery([{ key: value[key] as Cursor["key"], value }], {
                              where: segment.where,
                          }).length
                  );
            rows.push(...kept.slice(0, wanted));
            if (exact || batch.length < size) break;
            from = after(order, batch.at(-1)!);
            if (!from) return { declined: "filter", requests };
            size *= 2;
        }
    }
    return { rows, requests };
}
