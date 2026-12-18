import { makeOntologyBackend } from "@party-stack/ontology-backend";
import {
    BackendError,
    classifyBackendFailure,
    type OntologyBackendService,
} from "@party-stack/ontology-backend";
import { compileObjectSubset, objectSubset } from "@party-stack/ontology-backend/subset";
import metaOntology from "@party-stack/ontology-spec/meta";
import { applyQuery } from "@party-stack/ontology-storage/tables";
import { Effect, Redacted, Schema } from "effect";
import { foundryContext } from "../context.js";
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
import { requestClient } from "./requestClient.js";
import { makeActionTypeSearch, planActionTypeWindow } from "./searchActionTypes.js";
import type { OntologyClient } from "@party-stack/foundry-client";
import type { ObjectSubset } from "@party-stack/ontology-spec/query/ir";
import type { Query } from "@party-stack/ontology-storage";

const failure = (operation: string, cause: unknown) => classifyBackendFailure(operation, cause);
export function makeFoundryMetadataBackend(options: {
    client: OntologyClient;
    refetchInterval?: number | false;
}): OntologyBackendService {
    const unsupported = (operation: string) =>
        Effect.fail(
            new BackendError({
                operation,
                kind: "NotImplemented",
                message: "Metadata is read-only.",
                retryable: false,
            })
        );
    const search = makeActionTypeSearch();
    return makeOntologyBackend({
        ir: metaOntology,
        name: "foundry-metadata",
        sourceId: `foundry-metadata:${options.client.baseUrl}:${options.client.ontologyRid}`,
        supportsIdempotency: false,
        applyAction: () => unsupported("applyAction"),
        executeFunction: () => unsupported("executeFunction"),
        refresh: () => ({ pollIntervalMs: options.refetchInterval ?? false }),
        // Only finite queries can consume partial rows. Replica demand and pins always
        // go through loadSubset and receive fully enriched action definitions.
        loadProjection: (objectType, query, properties) => {
            if (objectType !== "ActionType") return Effect.succeed(undefined);
            const window = planActionTypeWindow(query, properties);
            if (!window) return Effect.succeed(undefined);
            return Effect.tryPromise({
                try: async (signal) => {
                    const { candidates } = await search(requestClient(options.client, signal), query, window);
                    return applyQuery(candidates, query);
                },
                catch: (cause) => failure("metadata.searchActionTypes", cause),
            });
        },
        loadSubset: Effect.fn("FoundryMetadata.loadSubset")(function* (request: ObjectSubset) {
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
                    rows: [{ key: "ontology", value: { id: "ontology", context: foundryContext } }],
                    fulfilledSubset: objectSubset("Ontology"),
                };
            const candidates = planMetaLookup(subset.query?.where, { name: "name" })?.values;
            const loaded = yield* Effect.tryPromise({
                try: async (signal): Promise<{ values: object[]; fulfilled?: Query; fetched?: number }> => {
                    const client = requestClient(options.client, signal);
                    if (candidates?.length === 0) return { values: [] };
                    if (subset.objectType === "ActionType") {
                        const where = subset.query?.where;
                        const ids =
                            !request.page &&
                            !request.orderBy?.length &&
                            (where?.kind === "eq" || where?.kind === "in")
                                ? planMetaLookup(where, { id: "id" })?.values
                                : undefined;
                        const byRid = ids ? await loadActionTypesByRid(client, ids, signal) : undefined;
                        const result = byRid
                            ? undefined
                            : await search(client, subset.query ?? {}, planActionTypeWindow(subset.query));
                        const actions = byRid ?? result!.candidates.map(({ action }) => action);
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
                                convertFoundryMetaActionType(value, oms.get(value.actionType.rid))
                            ),
                            // The leading window, so a later page of the same search is covered too.
                            fulfilled: result?.window && {
                                where: subset.query?.where,
                                orderBy: subset.query?.orderBy,
                                limit: result.window.size,
                            },
                            fetched: result?.fetched,
                        };
                    }
                    if (subset.objectType === "Function") {
                        const types = candidates
                            ? await getFunctions({ client }, candidates)
                            : await listFunctions({ client });
                        return { values: types.map(convertFoundryMetaFunction) };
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
        }),
    });
}

export type FoundryMetadataBackendOptions = Parameters<typeof makeFoundryMetadataBackend>[0];
