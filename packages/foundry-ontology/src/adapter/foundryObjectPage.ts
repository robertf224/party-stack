import { BackendError } from "@party-stack/ontology-backend";
import { unwrapValueType } from "@party-stack/ontology-spec/utils";
import { Effect, Redacted, Schema } from "effect";
import { createFoundryCodec } from "./foundryCodec.js";
import { classifyFoundryFailure, foundryErrorName } from "./foundryErrors.js";
import { fetchObjectPage } from "./foundryObjectSearch.js";
import type { SearchJsonQueryV2, SearchOrderByV2 } from "@osdk/foundry.ontologies";
import type { OntologyClient } from "@party-stack/foundry-client";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { Row } from "@party-stack/ontology-storage";

export interface FoundryObjectPageRequest {
    readonly objectType: string;
    /** Property names. The primary key is always included, even for an empty selection. */
    readonly select: readonly string[];
    readonly where?: SearchJsonQueryV2;
    readonly orderBy?: SearchOrderByV2;
    readonly pageSize: number;
    /** On the first page only, retry InvalidPageSize once with this smaller size. */
    readonly fallbackPageSize?: number;
    readonly pageToken?: string;
}

export interface FoundryObjectPage {
    readonly rows: readonly Row<Record<string, unknown>>[];
    /** Preserve this size with the continuation, even for a short or empty page. */
    readonly pageSize: number;
    readonly nextPageToken?: string;
}

const operation = "foundry.loadObjectPage";
const decodeKey = Schema.decodeUnknownSync(Schema.Union([Schema.String, Schema.Finite]));
const scalar = new Set([
    "string",
    "boolean",
    "integer",
    "float",
    "double",
    "date",
    "timestamp",
    "objectReference",
]);
const invalidRequest = (message: string) =>
    new BackendError({ operation, kind: "InvalidRequest", retryable: false, message });
const expired = () =>
    new BackendError({
        operation,
        kind: "ResultExpired",
        retryable: false,
        message: "The Foundry snapshot continuation is no longer usable.",
    });

/**
 * Read one projected snapshot page through the client's authenticated egress.
 * Persist the rows with their next token and page size. Resume with the same
 * projection, filter and order until the token is absent. These partial rows
 * carry no replica coverage and must be stored separately from complete objects.
 */
export function makeFoundryObjectPageReader(client: OntologyClient, ir: OntologyIR) {
    const codec = createFoundryCodec(ir);
    return Effect.fn("Foundry.loadObjectPage")(function* (
        request: FoundryObjectPageRequest
    ): Effect.fn.Return<FoundryObjectPage, BackendError> {
        const { objectType, pageSize, pageToken, fallbackPageSize } = request;
        const definition = ir.objectTypes.find((type) => type.name === objectType);
        if (!definition) return yield* invalidRequest("Unknown Foundry object type.");
        if (!Number.isSafeInteger(pageSize) || pageSize < 1)
            return yield* invalidRequest("Invalid page size.");
        if (pageToken === "") return yield* invalidRequest("Invalid page token.");
        if (
            pageToken === undefined &&
            fallbackPageSize !== undefined &&
            (!Number.isSafeInteger(fallbackPageSize) || fallbackPageSize < 1 || fallbackPageSize >= pageSize)
        )
            return yield* invalidRequest(
                "The fallback page size must be positive and smaller than the page size."
            );
        const fields = new Set([definition.primaryKey, ...request.select]);
        const columns = definition.properties.filter(({ name }) => fields.has(name));
        if (columns.length !== fields.size) return yield* invalidRequest("Unknown Foundry property.");
        const select = [...fields];
        const { page, size } = yield* Effect.tryPromise({
            try: async (signal) => {
                const load = async (size: number) => ({
                    page: await fetchObjectPage(
                        client,
                        objectType,
                        select,
                        { ...request, pageSize: size, signal },
                        operation
                    ),
                    size,
                });
                try {
                    return await load(pageSize);
                } catch (cause) {
                    if (
                        pageToken !== undefined ||
                        fallbackPageSize === undefined ||
                        foundryErrorName(cause) !== "InvalidPageSize"
                    )
                        throw cause;
                    return load(fallbackPageSize);
                }
            },
            catch: (cause) => {
                const name = foundryErrorName(cause);
                return pageToken !== undefined &&
                    (name === "InvalidPageToken" || name === "ConsistentSnapshotError")
                    ? expired()
                    : classifyFoundryFailure(operation, cause);
            },
        });
        if (pageToken !== undefined && pageToken === page.nextPageToken) return yield* expired();
        return yield* Effect.try({
            try: () => {
                if (page.data.length > size) throw new Error("The page exceeded the requested size.");
                // Decode plain projections without building a source locator for every value.
                // Keep full object context for encrypted handles, including nested fields.
                const needsSource = columns.some(({ type }) => !scalar.has(unwrapValueType(ir, type).kind));
                const rows = page.data.map((raw) => {
                    const selected: Record<string, unknown> = Object.create(null);
                    for (const { name, type } of columns) {
                        if (Object.hasOwn(raw, name))
                            selected[name] = needsSource ? raw[name] : codec.decodeValue(type, raw[name]);
                    }
                    const value = needsSource ? codec.decodeObject(objectType, selected) : selected;
                    return { key: decodeKey(value[definition.primaryKey]), value };
                });
                return { rows, pageSize: size, nextPageToken: page.nextPageToken };
            },
            catch: (cause) =>
                new BackendError({
                    operation,
                    kind: "InvalidResponse",
                    message: "Foundry returned an invalid object page.",
                    retryable: false,
                    cause: Redacted.make(cause),
                }),
        });
    });
}
