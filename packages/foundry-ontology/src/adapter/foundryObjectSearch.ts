import { OntologyObjectSets } from "@osdk/foundry.ontologies";
import { BackendError } from "@party-stack/ontology-backend";
import { Schema, Redacted } from "effect";
import * as AsyncIterable from "../utils/AsyncIterable.js";
import type { ObjectSet, SearchJsonQueryV2, SearchOrderByV2 } from "@osdk/foundry.ontologies";
import type { OntologyClient } from "@party-stack/foundry-client";

const Page = Schema.Struct({
    data: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
    nextPageToken: Schema.optional(Schema.NonEmptyString),
});
const decodePage = Schema.decodeUnknownSync(Page);
const invalidResponse = (cause: unknown, operation = "foundry.loadSubset") =>
    new BackendError({
        operation,
        kind: "InvalidResponse",
        message: "Foundry returned an invalid object page.",
        retryable: false,
        cause: Redacted.make(cause),
    });

/** One object type's objects, filtered: the object set the object-set endpoints load and aggregate. */
export const filteredObjectSet = (objectType: string, where?: SearchJsonQueryV2): ObjectSet =>
    where ? { type: "filter", objectSet: { type: "base", objectType }, where } : { type: "base", objectType };

/** Shared provider request for collecting searches and resumable object pages. */
export async function fetchObjectPage(
    client: OntologyClient,
    objectType: string,
    select: string[],
    options: {
        readonly where?: SearchJsonQueryV2;
        readonly orderBy?: SearchOrderByV2;
        readonly pageSize: number;
        readonly pageToken?: string;
        readonly signal?: AbortSignal;
    },
    operation: string
) {
    const { signal } = options;
    signal?.throwIfAborted();
    const requestClient = signal
        ? {
              ...client,
              fetch: (input: RequestInfo | URL, init?: RequestInit) =>
                  client.fetch(input, {
                      ...init,
                      signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
                  }),
          }
        : client;
    const result = await OntologyObjectSets.load(requestClient, client.ontologyRid, {
        objectSet: filteredObjectSet(objectType, options.where),
        snapshot: true,
        excludeRid: true,
        select,
        selectV2: [],
        pageSize: options.pageSize,
        pageToken: options.pageToken,
        ...(options.orderBy ? { orderBy: options.orderBy } : {}),
    });
    signal?.throwIfAborted();
    try {
        return decodePage(result);
    } catch (cause) {
        throw invalidResponse(cause, operation);
    }
}

/**
 * Shared HTTP/pagination path. Callers translate their query syntax before searching. Reads the
 * object-set endpoint, which takes the search endpoint's filter as a filtered object set and also
 * composes sets (search-around, intersections, derived properties).
 */
export async function searchFoundryObjects(
    client: OntologyClient,
    objectType: string,
    selectedProperties: string[],
    options: {
        readonly where?: SearchJsonQueryV2;
        readonly orderBy?: SearchOrderByV2;
        readonly offset?: number;
        readonly limit?: number;
        readonly signal?: AbortSignal;
    },
    decodeObject: (object: Record<string, unknown>) => Record<string, unknown> = (object) => object
): Promise<Record<string, unknown>[]> {
    options.signal?.throwIfAborted();
    const offset = Math.max(0, Math.trunc(options.offset ?? 0));
    const limit = options.limit === undefined ? undefined : Math.max(0, Math.trunc(options.limit));
    if (limit === 0 || (options.where?.type === "in" && options.where.value.length === 0)) return [];
    const results = await AsyncIterable.toArray(
        AsyncIterable.fromPagination(
            (pageSize, pageToken: string | undefined) =>
                fetchObjectPage(
                    client,
                    objectType,
                    selectedProperties,
                    { ...options, pageSize, pageToken },
                    "foundry.loadSubset"
                ),
            (page) => page.nextPageToken,
            (page) => page.data,
            10_000,
            limit === undefined ? undefined : offset + limit
        )
    );
    options.signal?.throwIfAborted();
    try {
        return results.slice(offset, limit === undefined ? undefined : offset + limit).map(decodeObject);
    } catch (cause) {
        throw invalidResponse(cause);
    }
}

/** One page of a search, and the token for its continuation when Foundry has more rows. */
export interface FoundryObjectPage {
    readonly rows: readonly Record<string, unknown>[];
    readonly nextPageToken?: string;
}

/** Reads one page and never continues on its own. A page larger than it asks for is an error. */
export async function searchFoundryObjectPage(
    client: OntologyClient,
    objectType: string,
    select: string[],
    options: {
        readonly where?: SearchJsonQueryV2;
        readonly orderBy?: SearchOrderByV2;
        readonly limit: number;
        readonly pageToken?: string;
        readonly signal: AbortSignal;
    },
    decodeObject: (object: Record<string, unknown>) => Record<string, unknown>
): Promise<FoundryObjectPage> {
    const { limit } = options;
    const page = await fetchObjectPage(
        client,
        objectType,
        select,
        { ...options, pageSize: limit },
        "foundry.loadSubset"
    );
    try {
        if (page.data.length > limit)
            throw new Error(`Foundry returned ${page.data.length} rows for a page of ${limit}.`);
        return { rows: page.data.map(decodeObject), nextPageToken: page.nextPageToken };
    } catch (cause) {
        throw invalidResponse(cause);
    }
}
