import { BackendError } from "@party-stack/ontology-backend";
import { cursorOf, filterOperand } from "@party-stack/ontology-storage";
import { Schema } from "effect";
import { foundryError } from "./foundryErrors.js";
import { all, startAfter, translateFilter, windowSegments } from "./orderedWindow.js";
import type { FoundryObjectPage } from "./foundryObjectSearch.js";
import type { WindowPlan, WindowProperties, WindowResult } from "./orderedWindow.js";
import type { SearchJsonQueryV2, SearchOrderByV2 } from "@osdk/foundry.ontologies";
import type { ObjectTypeDef } from "@party-stack/ontology-spec";
import type { Cursor, Filter, Key } from "@party-stack/ontology-storage";

/**
 * Windows read under `requireBoundedWindows`: at most the window's own rows, or a refusal before
 * any request.
 *
 * - The filter and the cursor must be exact (`inexactWindow`). A superset's rows are checked
 *   here, and nothing says how many of them come before a full window.
 * - Only first pages are read. Foundry fixes a snapshot's page size with its first request and
 *   may ignore the size a continuation asks for, so a continuation could return more rows than
 *   are left to read. A window wider than one page is refused.
 * - A cursor on a string with a character from U+D800 up (every emoji) is refused. Foundry sorts
 *   such strings by UTF-16 code unit but filters ranges by code point, so a range could skip or
 *   repeat rows, and leaving it out reads the rows before the cursor again. The same rows can be
 *   read without a cursor, by a limit that counts the ones before it.
 */

/** The most rows one Foundry page holds. */
export const maxBoundedRows = 10_000;

/** A limited read this adapter cannot bound. Trying again cannot help: the query has to change. */
export const unboundedRead = (objectType: string, reason: string) =>
    new BackendError({
        operation: "foundry.loadSubset",
        kind: "NotImplemented",
        retryable: false,
        message: `requireBoundedWindows does not allow this limited read of ${objectType}. ${reason}`,
    });

/** A character Foundry's sort and its range filters place differently. */
const unrangeable = (value: unknown) => typeof value === "string" && /[\uD800-\uFFFF]/.test(value);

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
    const instead = "Read from the start with a limit that counts the rows before the cursor";
    return index >= 0 || unrangeable(after.key)
        ? `Its cursor's "${name}" holds an emoji or another character from U+D800 up, which Foundry filters and sorts differently. ${instead}, or sort by another property.`
        : `Foundry cannot start exactly after its cursor. ${instead}.`;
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
                : "Remove it, or remove the limit.";
    return `Foundry cannot apply ${subject} in its filter exactly. ${instead}`;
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

/** Asks for one page. `pageToken` is given only after an empty page of the same search. */
export type BoundedSearch = (options: {
    readonly where: SearchJsonQueryV2 | undefined;
    readonly orderBy: SearchOrderByV2;
    readonly limit: number;
    readonly pageToken?: string;
}) => Promise<FoundryObjectPage>;

/**
 * Reads a window `inexactWindow` accepts, and at most `plan.limit` rows in all.
 *
 * Foundry may return a short page while it has more rows. What is left is then read as another
 * first page, from the last row on, rather than as a continuation. Like a window's two segments,
 * these are separate reads: a row that moves between them can come back twice, which fails the
 * read so that it is tried again. After an empty page the continuation is safe, since its page
 * size is what was left to read.
 */
export async function loadBoundedWindow(
    plan: WindowPlan,
    definition: ObjectTypeDef,
    where: Filter | undefined,
    properties: WindowProperties,
    search: BoundedSearch
): Promise<WindowResult> {
    const rows = new Map<unknown, Record<string, unknown>>();
    let requests = 0;
    for (const segment of windowSegments(plan, definition, where)) {
        let after: Cursor | undefined;
        let pageToken: string | undefined;
        // Only empty pages follow continuation tokens. A new keyset request starts a new chain.
        let emptyTokens: Set<string> | undefined;
        while (rows.size < plan.limit) {
            const from = all(segment.where, startAfter(plan, definition, after));
            requests++;
            const page = await search({
                where: translateFilter(from, properties).query,
                orderBy: { fields: segment.fields },
                limit: plan.limit - rows.size,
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
            pageToken = undefined;
            emptyTokens = undefined;
            after = cursorOf(
                { key: last[definition.primaryKey] as Key, value: last },
                { orderBy: plan.order }
            );
            const reason =
                rows.size < plan.limit ? inexactCursor(plan, definition, properties, after) : undefined;
            if (reason) throw unboundedRead(definition.name, reason);
        }
    }
    return { rows: [...rows.values()], requests };
}

const Unsortable = Schema.Struct({ properties: Schema.Array(Schema.String) });
/** The refusal for a sort Foundry rejects, which names the properties it cannot sort by. */
export function unsortableRead(objectType: string, cause: unknown): BackendError | undefined {
    const error = foundryError(cause);
    if (error?.name !== "PropertiesNotSortable") return undefined;
    const named = Schema.is(Unsortable)(error.parameters) ? error.parameters.properties : [];
    const properties = named.length ? named.map((name) => `"${name}"`).join(", ") : "one of its properties";
    return unboundedRead(
        objectType,
        `Foundry cannot sort by ${properties}. Give it the Sortable render hint in Foundry, or sort by another property.`
    );
}
