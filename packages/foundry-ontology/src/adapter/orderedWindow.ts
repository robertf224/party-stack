import { resolveType } from "@party-stack/ontology-spec/utils";
import {
    and,
    cursorOf,
    evaluateQuery,
    field,
    filterOperand,
    isUndefined,
    not,
    throughCursor,
} from "@party-stack/ontology-storage";
import { analyzeSubsetFilter } from "./subsetFilter.js";
import type { StructFields } from "./structFields.js";
import type { ArrayProperties } from "./subsetFilter.js";
import type { SearchJsonQueryV2, SearchOrderByV2 } from "@osdk/foundry.ontologies";
import type { ObjectTypeDef, OntologyIR } from "@party-stack/ontology-spec";
import type { Cursor, Filter, Key, Order, Query } from "@party-stack/ontology-storage";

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
 * order; the second is asked for only if the first does not fill the window and the filter can
 * match a missing value (a `like` or comparison on the field cannot). A later field
 * placed the other way cannot be split like that, and is loaded in full.
 *
 * Foundry's ordering compares strings by UTF-16 code unit, as storage does, including an emoji
 * against a character in U+E000 to U+FFFF (measured with crafted values). Its string range
 * filters compare by code point instead, so a cursor bound holding a character at U+D800 or
 * later is not sent (`subsetFilter.ts`); the window is then read as for a superset filter.
 *
 * That is how a read with no row budget goes (`ReadLimits` of `Infinity`). Under a budget,
 * `boundedWindow.ts` reads windows instead, and never more rows than the budget allows.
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

/** Why Foundry cannot serve a limited query's order, and what to change. */
export interface UnplannedOrder {
    readonly reason: string;
}

/** The window to ask Foundry for, or why this query has none. */
export function planWindow(
    ir: OntologyIR,
    definition: ObjectTypeDef,
    query: Query | undefined
): WindowPlan | "unlimited" | UnplannedOrder {
    if (query?.limit === undefined) return "unlimited";
    // An offset counted from a cursor is not a prefix Foundry can be asked for.
    if (query.after !== undefined && query.offset)
        return { reason: "It counts an offset from a cursor. Use one or the other." };
    const order = query.orderBy ?? [];
    const fields: SearchOrderByV2["fields"][number][] = [];
    let split: WindowPlan["split"];
    let keyed = false;
    for (const [index, term] of order.entries()) {
        // Nothing after the primary key can change the order.
        if (keyed) break;
        const name = term.field.path.length === 1 ? term.field.path[0]! : undefined;
        const property = definition.properties.find((candidate) => candidate.name === name);
        if (!name || !property)
            return {
                reason: `It sorts by "${term.field.path.join(".")}". Foundry sorts only by top-level properties.`,
            };
        let type = resolveType(ir, property.type);
        const optional = type.kind === "optional";
        if (type.kind === "optional") type = resolveType(ir, type.value.type);
        if (!sortable.has(type.kind))
            return {
                reason: `It sorts by "${name}" (${type.kind}). Sort by a string, number, date or timestamp.`,
            };
        const descending = term.direction === "desc";
        const missingFirst = (term.nulls ?? (descending ? "last" : "first")) === "first";
        if (optional && name !== definition.primaryKey && missingFirst !== foundryMissingFirst(descending)) {
            if (index > 0) {
                const place = missingFirst ? "last" : "first";
                return {
                    reason: `It places rows missing "${name}" ${missingFirst ? "first" : "last"}, which Foundry can do only for the first sort. Use nulls: "${place}" for it.`,
                };
            }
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

export interface WindowResult {
    /** The window's rows; with `scannedThrough`, rows of a looser filter that may not match. */
    readonly rows: readonly Record<string, unknown>[];
    readonly requests: number;
    /** Set when Foundry could only apply a looser filter and its page came back full: the rows
     * were read in the query's order as far as this row (see `BackendSnapshot.scannedThrough`). */
    readonly scannedThrough?: Cursor;
}

/** What the filter translation knows about an object type's properties. */
export interface WindowProperties {
    readonly arrays: ArrayProperties;
    readonly nullFree: ReadonlySet<string>;
    readonly structs?: StructFields;
}

/** The filters that are given, combined. */
export const all = (...filters: (Filter | undefined)[]) => {
    const present = filters.filter((filter): filter is Filter => filter !== undefined);
    return present.length > 1 ? and(...present) : present[0];
};
/** The rows after a cursor, as a filter. */
export const startAfter = (plan: WindowPlan, definition: ObjectTypeDef, after: Cursor | undefined) =>
    after ? not(throughCursor(plan.order, after, field(definition.primaryKey))) : undefined;

/** The filtered and ordered searches that hold a window's rows, in the query's order. */
export function windowSegments(
    plan: WindowPlan,
    definition: ObjectTypeDef,
    where: Filter | undefined
): readonly { readonly where: Filter | undefined; readonly fields: SearchOrderByV2["fields"] }[] {
    const start = startAfter(plan, definition, plan.after);
    // No missing value can match: the present rows are the whole window.
    if (!plan.split || requiresPresent(where, plan.split.name))
        return [{ where: all(where, start), fields: plan.fields }];
    const missing = isUndefined(field(plan.split.name));
    const absent = { where: all(where, start, missing), fields: plan.fields.slice(1) };
    const present = { where: all(where, start, not(missing)), fields: plan.fields };
    return plan.split.missingFirst ? [absent, present] : [present, absent];
}
/** A filter for Foundry, and whether it returns exactly the rows that match. */
export const translateFilter = (where: Filter | undefined, properties: WindowProperties) => {
    const translated =
        where && analyzeSubsetFilter(where, properties.arrays, properties.nullFree, properties.structs);
    return {
        query: translated?.query,
        exact: !translated || translated.predicates.every((predicate) => predicate.execution === "source"),
    };
};

/** Asks Foundry for a window, one request per segment. Search failures are the caller's to classify. */
export async function loadWindow(
    plan: WindowPlan,
    definition: ObjectTypeDef,
    where: Filter | undefined,
    properties: WindowProperties,
    search: WindowSearch
): Promise<WindowResult> {
    let requests = 0;
    if (plan.limit === 0) return { rows: [], requests };
    const key = definition.primaryKey;
    const rows: Record<string, unknown>[] = [];
    let matched = 0;
    for (const segment of windowSegments(plan, definition, where)) {
        if (matched >= plan.limit) break;
        const { query, exact } = translateFilter(segment.where, properties);
        const wanted = plan.limit - matched;
        requests++;
        const batch = await search({
            where: query,
            orderBy: { fields: segment.fields },
            limit: wanted,
        });
        rows.push(...batch);
        if (exact) {
            matched += batch.length;
            continue;
        }
        // Foundry answered a looser filter: its rows are checked by the consumer. A full page
        // may have more matches after it; the consumer asks again from its last row.
        if (batch.length === wanted)
            return {
                rows,
                requests,
                scannedThrough: cursorOf(
                    { key: batch.at(-1)![key] as Key, value: batch.at(-1)! },
                    { orderBy: plan.order }
                ),
            };
        matched += batch.filter(
            (value) => evaluateQuery([{ key: value[key] as Key, value }], { where: segment.where }).length
        ).length;
    }
    return { rows, requests };
}

/** Whether every row `filter` matches has a value for the top-level property `name`: it compares
 * the property with a value by `like`, equality, `>` or `>=` (a missing value orders below every
 * value, so `<` is left out), or requires it present (`not` equal to undefined or null), in every
 * branch of an `or` or some term of an `and`. */
export function requiresPresent(filter: Filter | undefined, name: string): boolean {
    if (!filter) return false;
    const isProperty = (operand: ReturnType<typeof filterOperand>) =>
        operand?.kind === "field" && operand.field.path.length === 1 && operand.field.path[0] === name;
    switch (filter.kind) {
        case "and":
            return filter.value.expressions.some((child) => requiresPresent(child as Filter, name));
        case "or":
            return (
                filter.value.expressions.length > 0 &&
                filter.value.expressions.every((child) => requiresPresent(child as Filter, name))
            );
        case "not": {
            const inner = filter.value.expression as Filter;
            if (inner.kind !== "eq") return false;
            const left = filterOperand(inner.value.left);
            const right = filterOperand(inner.value.right);
            const [property, other] = isProperty(left) ? [left, right] : [right, left];
            return isProperty(property) && other?.kind === "literal" && other.value == null;
        }
        case "eq":
        case "gt":
        case "gte":
        case "like":
        case "ilike": {
            const left = filterOperand(filter.value.left);
            const right = filterOperand(filter.value.right);
            const [property, other] = isProperty(left) ? [left, right] : [right, left];
            return isProperty(property) && other?.kind === "literal" && other.value != null;
        }
        default:
            return false;
    }
}
