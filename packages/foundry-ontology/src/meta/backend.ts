import { ActionTypesV2 } from "@osdk/foundry.ontologies";
import {
    objectExecutor,
    makeOntologyBackend,
    BackendError,
    classifyBackendFailure,
    type OntologyBackendService,
} from "@party-stack/ontology-backend";
import { compileObjectSubset, objectSubset } from "@party-stack/ontology-backend/subset";
import { Type } from "@party-stack/ontology-spec";
import metaOntology from "@party-stack/ontology-spec/meta";
import { Effect, Redacted, Schema } from "effect";
import * as AsyncIterable from "../utils/AsyncIterable.js";
import { withRequestSignal } from "../utils/withRequestSignal.js";
import { convertFoundryMetaActionType } from "./convertMetaActionType.js";
import { convertFoundryMetaFunction } from "./convertMetaFunction.js";
import { loadActionTypesByRid, loadActionTypesFullMetadata } from "./loadActions.js";
import { loadActionTypeOmsMetadata } from "./loadActionTypeOmsMetadata.js";
import {
    loadFoundryMetaLinkTypes,
    loadFoundryMetaObjectTypes,
    loadFoundryMetaValueTypes,
} from "./loadEntities.js";
import { getFunctions, listFunctions } from "./loadFunctions.js";
import { planMetaLookup } from "./planMetaLookup.js";
import { actionTypeSearchQuery, planActionTypeWindow, searchActionTypeWindow } from "./searchActionTypes.js";
import type { OntologyClient } from "@party-stack/foundry-client";
import type { ObjectSubset } from "@party-stack/ontology-spec/query/ir";
import type { Query } from "@party-stack/ontology-storage";

const failure = (operation: string, cause: unknown) => classifyBackendFailure(operation, cause);
export function makeFoundryMetadataBackend(options: {
    client: OntologyClient;
    refetchInterval?: number | false;
    requestBudget?: OntologyBackendService["requestBudget"];
    /** Public query metadata does not distinguish a streamed array from an ordinary list. */
    streamingFunctions?: readonly string[];
    /** Action type RIDs explicitly approved for publishing portable submission checks. */
    submissionCriteria?: readonly string[];
}): OntologyBackendService {
    const criteria = new Set(options.submissionCriteria);
    const streams = new Set(options.streamingFunctions);
    const unsupported = (operation: string) =>
        Effect.fail(
            new BackendError({
                operation,
                kind: "NotImplemented",
                message: "Metadata is read-only.",
                retryable: false,
            })
        );
    // Cleared once Foundry's displayName order is seen to disagree with the engine's.
    let foundryOrderMatches = true;
    return makeOntologyBackend({
        ir: metaOntology,
        name: "foundry-metadata",
        requestBudget: options.requestBudget,
        sourceId:
            `foundry-metadata:${options.client.baseUrl}:${options.client.ontologyRid}` +
            (streams.size ? `:streams=${JSON.stringify([...streams].sort())}` : ""),
        supportsIdempotency: false,
        applyAction: () => unsupported("applyAction"),
        executeFunction: () => unsupported("executeFunction"),
        refresh: () => ({ pollIntervalMs: options.refetchInterval ?? false }),
        execute: objectExecutor(
            Effect.fn("FoundryMetadata.loadSubset")(function* (request: ObjectSubset) {
                const subset = yield* compileObjectSubset(metaOntology, request, undefined);
                const type = metaOntology.objectTypes.find((type) => type.name === subset.objectType);
                if (!type)
                    return yield* new BackendError({
                        operation: "loadSubset",
                        kind: "InvalidRequest",
                        message: "Unknown metadata object type.",
                        retryable: false,
                    });
                if (subset.objectType === "Ontology")
                    return {
                        complete: true,
                        rows: [{ key: "ontology", value: { id: "ontology", user: Type.string({}) } }],
                        fulfilledSubset: objectSubset("Ontology"),
                    };
                const candidates = planMetaLookup(subset.query?.where, { name: "name" })?.values;
                const window =
                    subset.objectType === "ActionType" && foundryOrderMatches
                        ? planActionTypeWindow(subset.query)
                        : undefined;
                const loaded = yield* Effect.tryPromise({
                    try: async (
                        signal
                    ): Promise<{ values: object[]; fulfilled?: Query; fetched?: number }> => {
                        const client: OntologyClient = withRequestSignal(options.client, signal);
                        if (candidates?.length === 0) return { values: [] };
                        if (subset.objectType === "ActionType") {
                            const windowed = window
                                ? await searchActionTypeWindow(client, subset.query!, window)
                                : undefined;
                            if (window && !windowed) {
                                foundryOrderMatches = false;
                                console.warn(
                                    "Foundry ordered action types differently from the local engine; " +
                                        "action type searches will load every match."
                                );
                            }
                            const where = subset.query?.where;
                            // ActionType is keyed by name, so the shared planner may add an
                            // overflow probe even though these RIDs bound the entire result.
                            const byRid =
                                !request.page?.offset &&
                                !request.page?.after &&
                                !request.orderBy?.length &&
                                (where?.kind === "eq" || where?.kind === "in")
                                    ? planMetaLookup(where, { id: "id" })?.values
                                    : undefined;
                            const ids =
                                byRid && byRid.length <= (request.page?.limit ?? Infinity)
                                    ? byRid
                                    : undefined;
                            const actions =
                                windowed?.actions ??
                                (ids ? await loadActionTypesByRid(client, ids, signal) : undefined) ??
                                (await AsyncIterable.toArray(
                                    AsyncIterable.fromPagination(
                                        (pageSize, pageToken: string | undefined) =>
                                            ActionTypesV2.search(
                                                client,
                                                client.ontologyRid,
                                                {
                                                    where: actionTypeSearchQuery(subset.query?.where),
                                                    pageSize,
                                                    pageToken,
                                                    fuzziness: { type: "off" },
                                                },
                                                { preview: true }
                                            ),
                                        (page) => page.nextPageToken,
                                        (page) => page.data,
                                        100
                                    )
                                ));
                            // Both reads depend only on the action IDs and API names already returned.
                            const [metadata, oms] = await Promise.all([
                                loadActionTypesFullMetadata(client, actions),
                                loadActionTypeOmsMetadata(
                                    client,
                                    actions.map((action) => action.rid)
                                ),
                            ]);
                            return {
                                values: metadata.map((value) =>
                                    convertFoundryMetaActionType(
                                        value,
                                        oms.get(value.actionType.rid),
                                        criteria.has(value.actionType.rid)
                                    )
                                ),
                                // The leading window, so a later page of the same search is covered too.
                                fulfilled: windowed && {
                                    where: subset.query!.where,
                                    orderBy: subset.query!.orderBy,
                                    limit: window!.size,
                                },
                                fetched: windowed?.fetched,
                            };
                        }
                        if (subset.objectType === "Function") {
                            const types = candidates
                                ? await getFunctions({ client }, candidates)
                                : await listFunctions({ client });
                            return {
                                values: types.map((type) =>
                                    convertFoundryMetaFunction(type, streams.has(type.apiName))
                                ),
                            };
                        }
                        return {
                            values: await (subset.objectType === "ObjectType"
                                ? loadFoundryMetaObjectTypes(client, subset.query?.where)
                                : subset.objectType === "ValueType"
                                  ? loadFoundryMetaValueTypes(client, subset.query?.where)
                                  : loadFoundryMetaLinkTypes(client, subset.query?.where)),
                        };
                    },
                    catch: (cause) => failure("metadata.load", cause),
                });
                const values = loaded.values;
                return {
                    complete: true,
                    fulfilledSubset: objectSubset(
                        subset.objectType,
                        loaded.fulfilled ?? { where: subset.query?.where }
                    ),
                    fetchedRows: loaded.fetched ?? values.length,
                    rows: yield* Effect.try({
                        try: () =>
                            values.map((value) => ({
                                key: Schema.decodeUnknownSync(Schema.Union([Schema.String, Schema.Finite]))(
                                    (value as unknown as Record<string, unknown>)[type.primaryKey]
                                ),
                                value: value as unknown as Record<string, unknown>,
                            })),
                        catch: (cause) =>
                            new BackendError({
                                operation: "metadata.decode",
                                kind: "InvalidResponse",
                                message: "Foundry returned invalid metadata.",
                                retryable: false,
                                cause: Redacted.make(cause),
                            }),
                    }),
                };
            })
        ),
    });
}

export type FoundryMetadataBackendOptions = Parameters<typeof makeFoundryMetadataBackend>[0];
