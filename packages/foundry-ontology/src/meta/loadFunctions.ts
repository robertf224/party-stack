import { QueryTypes, type QueryTypeV2 } from "@osdk/foundry.ontologies";
import * as AsyncIterable from "../utils/AsyncIterable.js";
import type { OntologyClient } from "@party-stack/foundry-client";

export async function listFunctionTypes(opts: { client: OntologyClient }): Promise<QueryTypeV2[]> {
    return AsyncIterable.toArray(
        AsyncIterable.fromPagination(
            (pageSize, pageToken: string | undefined) =>
                QueryTypes.list(opts.client, opts.client.ontologyRid, {
                    pageSize,
                    pageToken,
                }),
            (page) => page.nextPageToken,
            (page) => page.data,
            100
        )
    );
}

/** The named function types that exist: a name Foundry does not know (`QueryNotFound`) finds
 * nothing, as a lookup of a missing object or action type does. */
export async function getFunctionTypes(
    opts: { client: OntologyClient },
    names: string[]
): Promise<QueryTypeV2[]> {
    const uniqueNames = Array.from(new Set(names));
    if (uniqueNames.length === 0) return [];
    const found = await Promise.all(
        uniqueNames.map((name) =>
            QueryTypes.get(opts.client, opts.client.ontologyRid, name).catch((cause: unknown) => {
                if ((cause as { errorName?: unknown } | undefined)?.errorName === "QueryNotFound")
                    return undefined;
                throw cause;
            })
        )
    );
    return found.filter((type): type is QueryTypeV2 => type !== undefined);
}
