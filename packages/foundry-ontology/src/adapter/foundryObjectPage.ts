import { BackendError } from "@party-stack/ontology-backend";
import { unwrapValueType } from "@party-stack/ontology-spec/utils";
import { Effect, Redacted, Schema } from "effect";
import { classifyFoundryFailure, foundryErrorName } from "./foundryErrors.js";
import { fetchObjectPage } from "./foundryObjectSearch.js";
import type { FoundryCodec } from "./foundryCodec.js";
import type { FoundryOntologyBackendOptions } from "./makeFoundryOntologyBackend.js";
import type { SearchJsonQueryV2, SearchOrderByV2 } from "@osdk/foundry.ontologies";
import type { Row } from "@party-stack/ontology-storage";

const Cursor = Schema.Struct({
    pageToken: Schema.NonEmptyString,
    pageSize: Schema.Int.check(Schema.isGreaterThan(0)),
});
const isCursor = Schema.is(Cursor);

/** Save the provider token and the accepted page size together, including after a size retry. */
export type FoundrySnapshotCursor = typeof Cursor.Type;

export interface FoundrySnapshotPageRequest {
    readonly objectType: string;
    /** Property names. The primary key is always included, even for an empty selection. */
    readonly select: readonly string[];
    readonly where?: SearchJsonQueryV2;
    readonly orderBy?: SearchOrderByV2;
    /** Requested initial size. Resuming always uses the size in the cursor. */
    readonly pageSize: number;
    /** On the first page only, retry InvalidPageSize once with this smaller size. */
    readonly fallbackPageSize?: number;
    readonly cursor?: FoundrySnapshotCursor;
}

export interface FoundrySnapshotPage {
    readonly rows: readonly Row<Record<string, unknown>>[];
    /** Only the absence of a continuation signals the end of this snapshot. */
    readonly nextCursor?: FoundrySnapshotCursor;
}

const operation = "foundry.readSnapshotPage";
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
 * Persist the rows with their cursor. Resume with the same projection, filter
 * and order until the cursor is absent. These partial rows
 * carry no replica coverage and must be stored separately from complete objects.
 */
export function makeSnapshotPageReader(
    { client, ir, users }: FoundryOntologyBackendOptions,
    codec: FoundryCodec
) {
    return Effect.fn("Foundry.readSnapshotPage")(function* (
        request: FoundrySnapshotPageRequest
    ): Effect.fn.Return<FoundrySnapshotPage, BackendError> {
        const { objectType, cursor, fallbackPageSize, where, orderBy } = request;
        const definition = ir.objectTypes.find((type) => type.name === objectType);
        if (!definition) return yield* invalidRequest("Unknown Foundry object type.");
        if (objectType === users?.objectType)
            return yield* new BackendError({
                operation,
                kind: "NotImplemented",
                retryable: false,
                message: "The integrated user directory does not support Foundry object snapshots.",
            });
        if (cursor !== undefined && !isCursor(cursor))
            return yield* invalidRequest("Invalid snapshot cursor.");
        const pageToken = cursor?.pageToken;
        const pageSize = cursor?.pageSize ?? request.pageSize;
        if (!Number.isSafeInteger(pageSize) || pageSize < 1)
            return yield* invalidRequest("Invalid page size.");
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
                        { where, orderBy, pageSize: size, pageToken, signal },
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
                const nextCursor =
                    page.nextPageToken === undefined
                        ? undefined
                        : { pageToken: page.nextPageToken, pageSize: size };
                return { rows, nextCursor };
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
