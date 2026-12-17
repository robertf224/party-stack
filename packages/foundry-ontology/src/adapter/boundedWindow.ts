import { BackendError } from "@party-stack/ontology-backend";
import { cursorOf, evaluateQuery, filterOperand } from "@party-stack/ontology-storage";
import { Schema } from "effect";
import { foundryError } from "./foundryErrors.js";
import { all, startAfter, translateFilter, windowSegments } from "./orderedWindow.js";
import type { FoundryObjectPage } from "./foundryObjectSearch.js";
import type { UnplannedOrder, WindowPlan, WindowProperties, WindowResult } from "./orderedWindow.js";
import type { SearchJsonQueryV2, SearchOrderByV2 } from "@osdk/foundry.ontologies";
import type { ObjectTypeDef } from "@party-stack/ontology-spec";
import type { Cursor, Filter, Key } from "@party-stack/ontology-storage";

/**
 * Reads under a row budget (`ReadLimits`): a window's rows, or every row a filter matches, with
 * at most one row more than the budget fetched, or a failure that says why it needs more.
 *
 * - A filter Foundry can only approximate, such as `ilike`, a cursor it cannot apply exactly, or
 *   a sort it cannot serve is answered from more rows than the read asks for, within the budget.
 *   An unsupported sort reads every row the filter matches, by primary key, and storage sorts them.
 * - Foundry fixes a search's page size with its first request and may ignore the size a
 *   continuation asks for, so a continuation could return more rows than are left in the budget.
 *   After a nonempty page the rest is read as another first page, from its last row on. After an
 *   empty page, the continuation is safe: its page size is what was left to read.
 * - A string with a character from U+D800 up (every emoji) is sorted by UTF-16 code unit but
 *   filtered by code point, so a page cannot start exactly after a row holding one in its sort.
 *   That search then continues by token, if a whole page of the size it first asked for fits.
 */

/** The most rows one Foundry page holds. */
export const maxPageRows = 10_000;

/** A character Foundry's sort and its range filters place differently. */
const unrangeable = (value: unknown) => typeof value === "string" && /[\uD800-￿]/.test(value);

/** Why Foundry cannot start after a cursor, and what to change; undefined when it can. */
export function inexactCursor(
    plan: WindowPlan,
    definition: ObjectTypeDef,
    properties: WindowProperties,
    after: Cursor | undefined
): string | undefined {
    if (!after || translateFilter(startAfter(plan, definition, after), properties).exact) return undefined;
    const index = plan.order.findIndex((_, index) => unrangeable(after.values[index]));
    const name = plan.order[index]?.field.path[0] ?? definition.primaryKey;
    return index >= 0 || unrangeable(after.key)
        ? `A cursor on "${name}" holds an emoji or another character from U+D800 up, which Foundry filters and sorts differently, so it reads the rows before it again. Sort by another property, or lower the limit.`
        : "Foundry cannot start exactly after its cursor, so it reads the rows before it again.";
}

/**
 * Why Foundry cannot return exactly a window's rows, and what to change; undefined when it can.
 * Names properties and operators, never the values compared.
 */
export function inexactWindow(
    plan: WindowPlan,
    definition: ObjectTypeDef,
    where: Filter | undefined,
    properties: WindowProperties
): string | undefined {
    const condition = where && inexactCondition(where, properties);
    if (!condition) return inexactCursor(plan, definition, properties, plan.after);
    const operands =
        "left" in condition.value
            ? [filterOperand(condition.value.left), filterOperand(condition.value.right)]
            : [];
    const path = operands
        .map((operand) => (operand && "field" in operand ? operand.field.path.join(".") : undefined))
        .find((name) => name !== undefined);
    const subject = path ? `${condition.kind} on "${path}"` : "a condition";
    const instead =
        path && properties.structs?.get(path)?.exact === false
            ? "Give that struct field the Selectable render hint in Foundry."
            : operands.some((operand) => operand?.kind === "literal" && unrangeable(operand.value))
              ? "Its value holds an emoji or another character from U+D800 up. Compare with a value that has none."
              : condition.kind === "like" || condition.kind === "ilike"
                ? 'Use a case-sensitive prefix, such as like "abc%".'
                : "Remove it, or narrow the rest of the filter.";
    return `Foundry cannot apply ${subject} in its filter exactly, so it reads rows that may not match. ${instead}`;
}

/** The smallest condition that is not exact by itself, or the whole when only together. */
function inexactCondition(filter: Filter, properties: WindowProperties): Filter | undefined {
    if (translateFilter(filter, properties).exact) return undefined;
    const children =
        filter.kind === "and" || filter.kind === "or"
            ? filter.value.expressions
            : filter.kind === "not"
              ? [filter.value.expression]
              : [];
    for (const child of children) {
        const found = inexactCondition(child as Filter, properties);
        if (found) return found;
    }
    return filter;
}

/** Asks for one page. `pageToken` continues the search that returned it. */
export type BoundedSearch = (options: {
    readonly where: SearchJsonQueryV2 | undefined;
    readonly orderBy: SearchOrderByV2;
    readonly limit: number;
    readonly pageToken?: string;
}) => Promise<FoundryObjectPage>;

/**
 * Reads the rows of `plan` (its window, or with a limit of Infinity every row `where` matches)
 * fetching at most `budget + 1` rows, and fails with `exceeded` when it would need more. A filter
 * Foundry can only approximate is read as far as the window's rows: the consumer drops the rest.
 *
 * The pages are separate searches, as a window's segments are: a row that moves between them can
 * come back twice, which fails the read so that it is tried again.
 */
export async function loadBudgetedWindow(
    plan: WindowPlan,
    definition: ObjectTypeDef,
    where: Filter | undefined,
    properties: WindowProperties,
    search: BoundedSearch,
    budget: number,
    exceeded: (reason?: string) => BackendError
): Promise<WindowResult> {
    const rows = new Map<unknown, Record<string, unknown>>();
    const left = () => budget + 1 - rows.size;
    let requests = 0;
    let matched = 0;
    // The rows read up to the window's last match: a page can go on past it.
    let filled: number | undefined;
    for (const segment of windowSegments(plan, definition, where)) {
        if (matched >= plan.limit) break;
        const { exact } = translateFilter(segment.where, properties);
        let after: Cursor | undefined;
        let pageToken: string | undefined;
        // The page size of the search a token continues, and the last first page's.
        let size = 0;
        let previous = 0;
        // Only empty pages follow continuation tokens in a keyset search; a new search starts a
        // new chain.
        let emptyTokens: Set<string> | undefined;
        while (matched < plan.limit) {
            if (pageToken === undefined) {
                if (left() <= 0) throw exceeded();
                // An approximate filter's matches are not known until they are read: ask for the
                // rows still wanted, then twice as many as last time.
                const wanted = exact ? plan.limit - matched : Math.max(plan.limit - matched, previous * 2);
                size = previous = Math.min(maxPageRows, left(), wanted);
            } else if (size > left()) throw exceeded();
            requests++;
            const page = await search({
                where: translateFilter(all(segment.where, startAfter(plan, definition, after)), properties)
                    .query,
                orderBy: { fields: segment.fields },
                limit: size,
                ...(pageToken === undefined ? {} : { pageToken }),
            });
            for (const row of page.rows) {
                const key = row[definition.primaryKey];
                if (rows.has(key))
                    throw new BackendError({
                        operation: "foundry.loadSubset",
                        kind: "Unavailable",
                        retryable: true,
                        message: `${definition.name} rows changed while they were being read.`,
                    });
                rows.set(key, row);
                if (
                    exact ||
                    evaluateQuery([{ key: key as Key, value: row }], { where: segment.where }).length
                )
                    if (++matched === plan.limit) filled = rows.size;
            }
            if (page.nextPageToken === undefined) break;
            const last = page.rows.at(-1);
            if (!last) {
                emptyTokens ??= new Set();
                if (emptyTokens.has(page.nextPageToken))
                    throw new BackendError({
                        operation: "foundry.loadSubset",
                        kind: "InvalidResponse",
                        retryable: false,
                        message: "Foundry repeated a pagination cursor.",
                    });
                emptyTokens.add(page.nextPageToken);
                pageToken = page.nextPageToken;
                continue;
            }
            emptyTokens = undefined;
            if (matched >= plan.limit) break;
            const cursor = cursorOf(
                { key: last[definition.primaryKey] as Key, value: last },
                { orderBy: plan.order }
            );
            const reason = inexactCursor(plan, definition, properties, cursor);
            if (!reason) {
                after = cursor;
                pageToken = undefined;
                continue;
            }
            // Foundry can go on with this search, but returns as many rows as it first asked for.
            if (size > left()) throw exceeded(reason);
            pageToken = page.nextPageToken;
        }
    }
    if ((filled ?? rows.size) > budget) throw exceeded();
    return { rows: [...rows.values()], requests };
}

/** A budgeted read's rows: a window Foundry sorted, or every row the filter matches. */
export interface BudgetedResult extends WindowResult {
    /** The window, when Foundry sorted it. */
    readonly window?: WindowPlan;
    /** The properties Foundry would not sort by, when it rejected the window's sort. */
    readonly unsortable?: string;
}

/**
 * Reads a query within its budget: its window, when Foundry can sort it, or else every row its
 * filter matches, by primary key, for storage to sort and window. `read` fails with the reason
 * it is given, which says why the read needs more rows than it asks for.
 */
export async function readWithinBudget(
    planned: WindowPlan | "unlimited" | UnplannedOrder,
    primaryKey: string,
    read: (window: WindowPlan, reason: string) => Promise<WindowResult>,
    inexact: (window: WindowPlan) => string | undefined
): Promise<BudgetedResult> {
    const everything: WindowPlan = {
        limit: Infinity,
        order: [],
        fields: [{ field: primaryKey, direction: "asc" }],
    };
    if (planned === "unlimited")
        return read(
            everything,
            "It has no limit. Add one with a sort Foundry can serve, filter by primary key, or narrow the filter."
        );
    if ("reason" in planned)
        return read(everything, `${planned.reason} Every row its filter matches is read to sort them.`);
    try {
        const loaded = await read(
            planned,
            inexact(planned) ?? "Foundry returned more rows than it was asked for."
        );
        return { ...loaded, window: planned };
    } catch (cause) {
        const unsortable = unsortableProperties(cause);
        if (unsortable === undefined) throw cause;
        const loaded = await read(
            everything,
            `Foundry cannot sort by ${unsortable}, so every row its filter matches is read to sort them. Give it the Sortable render hint in Foundry, or sort by another property.`
        );
        // The rejected request is one too.
        return { ...loaded, requests: loaded.requests + 1, unsortable };
    }
}

const Unsortable = Schema.Struct({ properties: Schema.Array(Schema.String) });
/** The properties a sort Foundry rejects names, when it rejected one. */
export function unsortableProperties(cause: unknown): string | undefined {
    const error = foundryError(cause);
    if (error?.name !== "PropertiesNotSortable") return undefined;
    const named = Schema.is(Unsortable)(error.parameters) ? error.parameters.properties : [];
    return named.length ? named.map((name) => `"${name}"`).join(", ") : "one of its properties";
}
