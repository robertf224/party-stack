import { ActionTypesFullMetadata, ActionTypesV2 } from "@osdk/foundry.ontologies";
import { BackendError } from "@party-stack/ontology-backend";
import { field, ilike, like, or } from "@party-stack/ontology-storage/tables";
import { Redacted, Schema } from "effect";
import { convertFoundryMetaActionType } from "./convertMetaActionType.js";
import { requestClient } from "./requestClient.js";
import { actionTypeSearchQuery, actionTypeSearchRequest, MAX_PAGE_SIZE } from "./searchActionTypes.js";
import type { ActionTypeSearchJsonQueryV2 } from "@osdk/foundry.ontologies";
import type { OntologyClient } from "@party-stack/foundry-client";
import type { ActionType } from "@party-stack/ontology-spec/meta";

export interface ActionTypePageRequest {
    /** Literal substring of the API name (case sensitive) or display name (case insensitive). */
    readonly text?: string;
    /** Affected objects request logic rules. Input objects keep function-backed actions eligible. */
    readonly object?: {
        readonly rid: string;
        readonly filter: "affectedObjectTypeRid" | "inputObjectTypeRid";
    };
    /** Size of the provider page before local filtering, 1–100. Defaults to 100. */
    readonly pageSize?: number;
    /** Resume only for the same client, search and object filter. */
    readonly pageToken?: string;
}

function prefilter(
    text: string,
    object: ActionTypePageRequest["object"]
): ActionTypeSearchJsonQueryV2 | undefined {
    const scope = object && { type: object.filter, value: object.rid };
    const pattern = `%${text}%`;
    const names = text
        ? actionTypeSearchQuery(or(like(field("name"), pattern), ilike(field("displayName"), pattern)))
        : undefined;
    return scope && names ? { type: "and", value: [scope, names] } : (scope ?? names);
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

/**
 * Read one display-name-ordered page for a picker, independently of replica demand.
 * These previews omit OMS enrichment and include logic only for affected objects.
 * Resolve the selected action through the metadata backend before using it.
 * Even an empty page can have a next token. Discard tokens when the search changes.
 */
export async function readFoundryActionTypePage(
    client: OntologyClient,
    { text = "", object, pageToken, pageSize = MAX_PAGE_SIZE }: ActionTypePageRequest,
    signal?: AbortSignal
): Promise<{ actions: ActionType[]; nextPageToken?: string }> {
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE)
        throw new RangeError(`Action type page size must be between 1 and ${MAX_PAGE_SIZE}.`);
    const scoped = requestClient(client, signal);
    const request = actionTypeSearchRequest(prefilter(text, object), "asc", pageSize, pageToken);
    // The full endpoint silently omits actions whose logic it can't represent.
    const withRules = object?.filter === "affectedObjectTypeRid";
    const search = withRules ? ActionTypesFullMetadata.search : ActionTypesV2.search;
    const page = await search(scoped, client.ontologyRid, request, { preview: true }).catch(
        (cause: unknown) => {
            // The SDK wraps fetch errors, including cancellation. Keep the caller's abort reason.
            signal?.throwIfAborted();
            throw cause;
        }
    );
    signal?.throwIfAborted();
    try {
        const validPage = withRules ? validRules : validSummaries;
        if (!validPage(page) || (pageToken !== undefined && pageToken === page.nextPageToken))
            throw new Error("Invalid page or repeated cursor.");
        const actions: ActionType[] = [];
        const lower = text.toLowerCase();
        for (const entry of page.data) {
            const action = convertFoundryMetaActionType(
                "actionType" in entry ? entry : { actionType: entry, fullLogicRules: [] }
            );
            // Foundry matches individual words and drops stop words. Recheck the literal.
            if (!text || action.name.includes(text) || action.displayName.toLowerCase().includes(lower))
                actions.push(action);
        }
        return { actions, nextPageToken: page.nextPageToken };
    } catch (cause) {
        throw new BackendError({
            operation: "metadata.searchActionTypes",
            kind: "InvalidResponse",
            message: "Foundry returned an invalid action type page.",
            retryable: false,
            cause: Redacted.make(cause),
        });
    }
}
