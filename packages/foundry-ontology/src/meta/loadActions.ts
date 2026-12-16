import {
    ActionTypesFullMetadata,
    ActionTypesV2,
    type ActionTypeFullMetadata,
    type ActionTypeV2,
} from "@osdk/foundry.ontologies";
import { Schema } from "effect";
import * as AsyncIterable from "../utils/AsyncIterable.js";
import type { OntologyClient } from "@party-stack/foundry-client";

const batchUnavailable = Schema.is(Schema.Struct({ statusCode: Schema.Literals([404, 405, 501]) }));

/** Only an unavailable preview endpoint falls back to search. A successful batch
 * omits missing or inaccessible actions, even when that leaves no results. */
export async function loadActionTypesByRid(
    client: OntologyClient,
    ids: string[],
    signal: AbortSignal
): Promise<ActionTypeV2[] | undefined> {
    try {
        return await AsyncIterable.toArray(
            AsyncIterable.fromBatches(
                ids,
                async (batch) =>
                    (
                        await ActionTypesV2.getByRidBatch(
                            client,
                            client.ontologyRid,
                            { requests: batch.map((actionTypeRid) => ({ actionTypeRid })) },
                            { preview: true }
                        )
                    ).data,
                100
            )
        );
    } catch (cause) {
        if (signal.aborted || !batchUnavailable(cause)) throw cause;
        return undefined;
    }
}

// These 404 for some reason on full metadata calls right now but we don't need them right now.
export function isNotDeclarativeActionType(actionType: ActionTypeV2): boolean {
    return actionType.operations.length === 0;
}

export async function loadActionTypesFullMetadata(
    client: OntologyClient,
    actionTypes: ActionTypeV2[]
): Promise<ActionTypeFullMetadata[]> {
    const declarativeActionTypes = actionTypes.filter(
        (actionType) => !isNotDeclarativeActionType(actionType)
    );
    const fullMetadataByApiName = new Map<string, ActionTypeFullMetadata>();
    const fullMetadata = await AsyncIterable.toArray(
        AsyncIterable.fromBatches(
            declarativeActionTypes,
            async (batch) =>
                (
                    await ActionTypesFullMetadata.getFullMetadataBatch(
                        client,
                        client.ontologyRid,
                        {
                            requests: batch.map((actionType) => ({
                                actionType: actionType.apiName,
                            })),
                        },
                        { preview: true }
                    )
                ).data,
            100
        )
    );
    for (const metadata of fullMetadata) {
        fullMetadataByApiName.set(metadata.actionType.apiName, metadata);
    }

    return actionTypes.map(
        (actionType) =>
            fullMetadataByApiName.get(actionType.apiName) ?? {
                actionType,
                fullLogicRules: [],
            }
    );
}
