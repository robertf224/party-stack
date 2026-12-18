import { ActionTypesFullMetadata, ActionTypesV2 } from "@osdk/foundry.ontologies";
import { BackendError } from "@party-stack/ontology-backend";
import {
    applyQuery,
    compareRows,
    eq,
    filterField,
    filterOperand,
    inValues,
} from "@party-stack/ontology-storage/tables";
import { Schema } from "effect";
import { toFoundryActionTypeName, toOntologyActionTypeName } from "../utils/actionTypeName.js";
import { actionObjectFilter } from "./actionObjectFilters.js";
import { convertFoundryMetaActionType } from "./convertMetaActionType.js";
import { loadActionTypesFullMetadata } from "./loadActions.js";
import type {
    ActionTypeFullMetadata,
    ActionTypeSearchJsonQueryV2,
    ActionTypeV2,
    SearchActionTypesRequestV2,
} from "@osdk/foundry.ontologies";
import type { OntologyClient } from "@party-stack/foundry-client";
import type { Filter, Query, Row, Scalar } from "@party-stack/ontology-storage";

/** Split at wildcards and escapes. Each remaining literal run must occur in a match. */
const LIKE_SEPARATORS = /[%_\\]/;

/** Lucene's default English stop set. Foundry drops these words from a `contains` term, so a
 * term made only of them matches nothing, even though `at` is a substring of "Create". */
const STOPWORDS = new Set(
    "a an and are as at be but by for if in into is it no not of on or such that the their then there these they this to was will with".split(
        " "
    )
);

/** Foundry splits a `contains` term into words, drops stopwords, and matches a row when any
 * remaining word appears inside one of its words, ignoring case. A term with at least one
 * remaining word therefore covers every case-insensitive substring match; other terms are
 * kept local. Checked against Foundry's API. */
function containsTerm(term: string): string | undefined {
    const words = term
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean);
    return words.some((word) => !STOPWORDS.has(word)) ? term : undefined;
}

/** A superset prefilter for Foundry's action type search; the engine rechecks every row.
 *
 * `name` is the camelCase form of Foundry's kebab-case API name, and Foundry searches only the
 * kebab form. A case-sensitive term's capitals mark its word boundaries, so `like` converts
 * soundly; `ilike` folds them away (`addassets` cannot become `add-assets`) and stays local. */
export function actionTypeSearchQuery(predicate?: Filter): ActionTypeSearchJsonQueryV2 | undefined {
    if (!predicate) return;
    if (predicate.kind === "and" || predicate.kind === "or") {
        const children = predicate.value.expressions.map(actionTypeSearchQuery);
        if (predicate.kind === "or" && children.some((child) => child === undefined)) return;
        const supported = children.filter((child) => child !== undefined);
        return supported.length === 1
            ? supported[0]
            : supported.length
              ? { type: predicate.kind, value: supported }
              : undefined;
    }
    if (predicate.kind === "in") {
        const left = predicate.value.left;
        const children = inValues(predicate).map((value) => actionTypeSearchQuery(eq(left, value as Scalar)));
        if (children.every((child) => child !== undefined)) return { type: "or", value: children };
        return;
    }
    if (predicate.kind !== "eq" && predicate.kind !== "like" && predicate.kind !== "ilike") return;
    const left = filterOperand(predicate.value.left);
    const right = filterOperand(predicate.value.right);
    const [ref, other] = left?.kind === "field" ? [left, right] : [right, left];
    if (ref?.kind !== "field" || other?.kind !== "literal" || typeof other.value !== "string") return;
    const value = other.value;
    const field = ref.field.path.join(".");
    if (predicate.kind === "eq" && field === "id") return { type: "actionTypeRid", value };
    if (field !== "name" && field !== "displayName") return;
    const type = field === "name" ? ("actionTypeApiName" as const) : ("actionTypeDisplayName" as const);
    if (predicate.kind === "eq")
        return {
            type,
            value: { type: "exact", value: field === "name" ? toFoundryActionTypeName(value) : value },
        };
    if (field === "name" && predicate.kind === "ilike") return;
    const children: ActionTypeSearchJsonQueryV2[] = value
        .split(LIKE_SEPARATORS)
        .map((term) => containsTerm(field === "name" ? toFoundryActionTypeName(term) : term))
        .filter((term) => term !== undefined)
        .map((term) => ({ type, value: { type: "contains", value: term } }));
    return children.length <= 1 ? children[0] : { type: "and", value: children };
}

/** The ActionType fields a search result carries, as `convertFoundryMetaActionType` writes them. */
export function actionTypeSearchFields(actionType: ActionTypeV2) {
    return {
        id: actionType.rid,
        name: toOntologyActionTypeName(actionType.apiName),
        displayName: actionType.displayName ?? actionType.apiName,
    };
}
const SEARCH_FIELDS = new Set(["id", "name", "displayName"]);
const INPUT_FIELDS = new Set([...SEARCH_FIELDS, "inputObjectTypes"]);
const RULE_FIELDS = new Set([
    ...INPUT_FIELDS,
    "createdObjectTypes",
    "updatedObjectTypes",
    "deletedObjectTypes",
]);

/** Include dependencies in predicates such as length(createdObjectTypes) as well as direct reads. */
function readsOnly(node: unknown, fields: ReadonlySet<string>): boolean {
    const field = filterField(node);
    if (field) return field.path.length === 1 && fields.has(field.path[0]!);
    if (node !== null && typeof node === "object")
        return Object.values(node).every((child) => readsOnly(child, fields));
    return true;
}

type Detail = "names" | "inputs" | "rules";

function actionProjection(query: Query, properties: readonly string[]): Detail | undefined {
    const fits = (fields: ReadonlySet<string>) =>
        properties.every((property) => fields.has(property)) && readsOnly(query.where, fields);
    if (fits(SEARCH_FIELDS)) return "names";
    if (fits(INPUT_FIELDS)) return "inputs";
    if (fits(RULE_FIELDS)) return "rules";
}

async function actionSearchWhere(
    client: OntologyClient,
    predicate?: Filter
): Promise<ActionTypeSearchJsonQueryV2 | undefined> {
    const text = actionTypeSearchQuery(predicate);
    const object = await actionObjectFilter(client, predicate);
    return object && text ? { type: "and", value: [object, text] } : (object ?? text);
}

export interface ActionTypeWindow {
    readonly detail: Detail;
    readonly direction: "asc" | "desc";
    /** Leading rows to fulfill: the request's offset plus its limit. */
    readonly size: number;
}

/** Foundry orders by displayName. Live queries can append name as a tie-breaker
 * when the adapter can recheck the filter using search results alone. An unordered
 * query sorts by primary key locally. It and keyset cursors stay on the full scan. */
export function planActionTypeWindow(
    query: Query | undefined,
    properties?: readonly string[]
): ActionTypeWindow | undefined {
    if (query?.limit === undefined || query.after) return;
    const [order, ...rest] = query.orderBy ?? [];
    if (!order || order.field.path.length !== 1 || order.field.path[0] !== "displayName") return;
    if (rest.length > 1 || rest.some(({ field }) => field.path.length !== 1 || field.path[0] !== "name"))
        return;
    // Only finite projections may rely on the extra input and rule fields. A
    // live read first finds the window by name, then enriches its complete rows.
    const detail = properties
        ? actionProjection(query, properties)
        : readsOnly(query.where, SEARCH_FIELDS)
          ? "names"
          : undefined;
    if (!detail) return;
    return { detail, direction: order.direction ?? "asc", size: (query.offset ?? 0) + query.limit };
}

const MAX_PAGE_SIZE = 100;
const MIN_PAGE_SIZE = 10;

// searchFullMetadata omits function-backed actions. Only use it when every match
// must have a declared mutation. Mixed disjunctions still need ordinary search.
function requiresMutation(where?: ActionTypeSearchJsonQueryV2): boolean {
    if (where?.type === "and") return where.value.some(requiresMutation);
    if (where?.type === "or") return where.value.length > 0 && where.value.every(requiresMutation);
    return where?.type === "affectedObjectTypeRid";
}

const summary = Schema.Struct({
    rid: Schema.String,
    apiName: Schema.String,
    displayName: Schema.optional(Schema.String),
    parameters: Schema.Record(Schema.String, Schema.Unknown),
});
const full = Schema.Struct({ actionType: summary, fullLogicRules: Schema.Array(Schema.Unknown) });
const pageOf = (item: typeof summary | typeof full) =>
    Schema.is(Schema.Struct({ data: Schema.Array(item), nextPageToken: Schema.optional(Schema.String) }));
const validSummaries = pageOf(summary);
const validRules = pageOf(full);

function invalidPage() {
    return new BackendError({
        operation: "metadata.searchActionTypes",
        kind: "InvalidResponse",
        message: "Foundry returned an invalid action type page.",
        retryable: false,
    });
}

async function searchPage(client: OntologyClient, request: SearchActionTypesRequestV2, detail: Detail) {
    if (detail === "rules" && requiresMutation(request.where)) {
        const page = await ActionTypesFullMetadata.search(client, client.ontologyRid, request, {
            preview: true,
        });
        if (!validRules(page)) throw invalidPage();
        return page;
    }
    const page = await ActionTypesV2.search(client, client.ontologyRid, request, { preview: true });
    if (!validSummaries(page)) throw invalidPage();
    return detail === "rules"
        ? { ...page, data: await loadActionTypesFullMetadata(client, page.data) }
        : page;
}

function searchFields(entry: ActionTypeV2 | ActionTypeFullMetadata, detail: Detail) {
    if ("actionType" in entry) {
        const { inputObjectTypes, createdObjectTypes, updatedObjectTypes, deletedObjectTypes } =
            convertFoundryMetaActionType(entry);
        return {
            ...actionTypeSearchFields(entry.actionType),
            inputObjectTypes,
            createdObjectTypes,
            updatedObjectTypes,
            deletedObjectTypes,
        };
    }
    const names = actionTypeSearchFields(entry);
    if (detail === "names") return names;
    const { inputObjectTypes } = convertFoundryMetaActionType({ actionType: entry, fullLogicRules: [] });
    return { ...names, inputObjectTypes };
}

interface Candidate extends Row<Record<string, unknown>> {
    readonly action: ActionTypeV2;
}

/** Read through the boundary tie before applying any secondary order and offset.
 * If Foundry's order disagrees with local ordering, the caller retries without a window. */
async function searchPages(
    client: OntologyClient,
    query: Query,
    where: ActionTypeSearchJsonQueryV2 | undefined,
    window: ActionTypeWindow | undefined,
    detail: Detail
): Promise<{ candidates: Candidate[]; fetched: number } | undefined> {
    const candidates: Candidate[] = [];
    let fetched = 0;
    const order: Query = { orderBy: query.orderBy?.slice(0, 1) };
    const visited = new Set<string>();
    let previous: Row<unknown> | undefined;
    let boundary: Row<unknown> | undefined;
    let pageToken: string | undefined;
    for (;;) {
        const page = await searchPage(
            client,
            {
                where,
                orderBy: window ? { field: "actionTypeDisplayName", direction: window.direction } : undefined,
                pageSize: window
                    ? Math.min(MAX_PAGE_SIZE, Math.max(MIN_PAGE_SIZE, window.size - candidates.length + 1))
                    : MAX_PAGE_SIZE,
                pageToken,
                fuzziness: { type: "off" },
            },
            detail
        );
        for (const entry of page.data) {
            fetched++;
            const value = searchFields(entry, detail);
            if (window) {
                // A constant key leaves equal display names in the provider's tie order.
                const row = { key: 0, value };
                if (previous && compareRows(previous, row, order) > 0) return;
                previous = row;
                if (boundary && compareRows(boundary, row, order) !== 0) return { candidates, fetched };
                if (query.where && !applyQuery([row], { where: query.where }).length) continue;
                if (candidates.length + 1 === window.size) boundary = row;
            }
            candidates.push({
                key: value.name,
                value,
                action: "actionType" in entry ? entry.actionType : entry,
            });
        }
        pageToken = page.nextPageToken;
        if (pageToken === undefined) return { candidates, fetched };
        if (visited.has(pageToken))
            throw new BackendError({
                operation: "provider.pagination",
                kind: "InvalidResponse",
                message: "The provider repeated a pagination cursor.",
                retryable: false,
            });
        visited.add(pageToken);
    }
}

/** Share the order check across finite queries and live reads on this backend. */
export function makeActionTypeSearch() {
    let foundryOrderMatches = true;
    return async (client: OntologyClient, query: Query, plan?: ActionTypeWindow) => {
        if (plan?.size === 0) return { candidates: [], fetched: 0, window: plan };
        const where = await actionSearchWhere(client, query.where);
        const detail = plan?.detail ?? "names";
        if (plan && foundryOrderMatches) {
            const result = await searchPages(client, query, where, plan, detail);
            if (result) return { ...result, window: plan };
            foundryOrderMatches = false;
            console.warn(
                "Foundry ordered action types differently from the local engine; " +
                    "action type searches will load every match."
            );
        }
        // An unordered scan has no order assumption to invalidate.
        const result = await searchPages(client, query, where, undefined, detail);
        return { ...result!, window: undefined };
    };
}
