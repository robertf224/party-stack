import { BackendError } from "@party-stack/ontology-backend";
import { unwrapValueType } from "@party-stack/ontology-spec/utils";
import { digestBytesSync } from "@party-stack/ontology-storage/blobs";
import { Effect, Predicate, Redacted, Schema } from "effect";
import { classifyFoundryFailure, foundryErrorName } from "./foundryErrors.js";
import { fetchObjectPage } from "./foundryObjectSearch.js";
import type { FoundryCodec } from "./foundryCodec.js";
import type { FoundryOntologyBackendOptions } from "./makeFoundryOntologyBackend.js";
import type { SearchJsonQueryV2, SearchOrderByV2 } from "@osdk/foundry.ontologies";
import type { TypeDef } from "@party-stack/ontology-spec";
import type { Row } from "@party-stack/ontology-storage";

export interface FoundrySnapshotPageRequest {
    readonly objectType: string;
    /** Property names, in any order. The primary key is always included, even for an empty selection. */
    readonly select: readonly string[];
    readonly where?: SearchJsonQueryV2;
    /** Relevance order can repeat or skip objects between pages. Order by fields, or omit it. */
    readonly orderBy?: SearchOrderByV2;
    /** The most rows in a page. A resumed snapshot keeps the size it started with. */
    readonly pageSize: number;
    /** A saved `nextCursor`, to continue that snapshot. Omit it to start a new one. */
    readonly cursor?: string;
}

export interface FoundrySnapshotPage {
    readonly rows: readonly Row<Record<string, unknown>>[];
    /**
     * Opaque text that continues this query against this source, also after a restart. It holds
     * Foundry's page token, so store it as carefully as the rows. Only its absence means the
     * snapshot is complete: a short or empty page can still have one.
     */
    readonly nextCursor?: string;
}

/** Reads selected properties of a Foundry object type from one snapshot, a page at a time. */
export interface FoundrySnapshotReader {
    /**
     * Commit each page's rows together with its `nextCursor`, or with a completion marker when it
     * has none. Without the marker, a finished download looks like one that never started.
     *
     * Fails with `ResultExpired` when the cursor's snapshot can't be continued: discard its rows
     * and start again without a cursor. Fails with `InvalidRequest`, before any request, when the
     * cursor is malformed or belongs to a different query or source.
     */
    readonly readSnapshotPage: (
        request: FoundrySnapshotPageRequest
    ) => Effect.Effect<FoundrySnapshotPage, BackendError>;
}

const operation = "foundry.readSnapshotPage";
const invalidRequest = (message: string) =>
    new BackendError({ operation, kind: "InvalidRequest", retryable: false, message });
const invalidPage = (message: string, cause?: unknown) =>
    new BackendError({
        operation,
        kind: "InvalidResponse",
        retryable: false,
        message,
        cause: cause === undefined ? undefined : Redacted.make(cause),
    });
const expired = (cause?: unknown) =>
    new BackendError({
        operation,
        kind: "ResultExpired",
        retryable: false,
        message: "This Foundry snapshot can't be continued. Start a new one.",
        cause: cause === undefined ? undefined : Redacted.make(cause),
    });

const PageSize = Schema.Int.check(Schema.isGreaterThan(0));
const isPageSize = Schema.is(PageSize);

/** Raise this when an older cursor must not be continued. Saved ones then fail as expired. */
const cursorVersion = 1;
const cursorText = <S extends Schema.Codec<unknown, unknown>>(schema: S) =>
    Schema.StringFromBase64Url.pipe(Schema.decodeTo(Schema.fromJsonString(schema)));
const CursorVersion = cursorText(Schema.Struct({ version: Schema.Int }));
const Cursor = cursorText(
    Schema.Struct({
        version: Schema.Literal(cursorVersion),
        query: Schema.String,
        pageSize: PageSize,
        pageToken: Schema.NonEmptyString,
    })
);
const encodeCursor = Schema.encodeSync(Cursor);

/** Checks a saved cursor against the query it should continue, without a request. */
const decodeCursor = Effect.fnUntraced(function* (
    cursor: string,
    query: string
): Effect.fn.Return<typeof Cursor.Type, BackendError> {
    const malformed = () => invalidRequest("Invalid snapshot cursor.");
    const { version } = yield* Schema.decodeUnknownEffect(CursorVersion)(cursor).pipe(
        Effect.mapError(malformed)
    );
    if (version !== cursorVersion) return yield* expired();
    const saved = yield* Schema.decodeUnknownEffect(Cursor)(cursor).pipe(Effect.mapError(malformed));
    if (saved.query !== query)
        return yield* invalidRequest("This snapshot cursor belongs to a different query or source.");
    return saved;
});

/**
 * Identifies a query by the JSON Foundry receives, whatever order its fields were written in.
 * A digest keeps the source and filter values out of the cursor.
 */
const queryDigest = (query: {
    readonly source: string;
    readonly objectType: string;
    readonly select: readonly string[];
    readonly where?: SearchJsonQueryV2;
    readonly orderBy?: SearchOrderByV2;
}) => {
    const canonical = JSON.stringify(query, (_, value: unknown) =>
        Predicate.isObject(value)
            ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
            : value
    );
    return digestBytesSync(new TextEncoder().encode(canonical));
};

const decodeKey = Schema.decodeUnknownSync(Schema.Union([Schema.String, Schema.Finite]));
/**
 * The codec converts numeric text with `Number`, which reads "" as 0 and rounds a long past 2^53
 * onto another object's key. Those rows would overwrite each other, so fail the page instead.
 */
const exactKey = (kind: TypeDef["kind"], raw: unknown, decoded: unknown) => {
    if (kind === "string" && !Predicate.isString(decoded))
        throw invalidPage("Foundry returned a non-string key for a string property.");
    const exact =
        kind === "integer"
            ? Number.isSafeInteger(decoded) && (!Predicate.isString(raw) || raw === String(decoded))
            : kind === "float" || kind === "double"
              ? !Predicate.isString(raw) || raw.trim() !== ""
              : true;
    if (!exact) throw invalidPage("Foundry returned an object key that isn't an exact number.");
    return decodeKey(decoded);
};

const pageFailure = (cause: unknown, resumed: boolean) => {
    const name = foundryErrorName(cause);
    if (resumed && (name === "InvalidPageToken" || name === "ConsistentSnapshotError")) return expired(cause);
    // The snapshot went stale before its first page. Nothing depends on it yet, so ask for another.
    if (name === "ConsistentSnapshotError")
        return new BackendError({
            operation,
            kind: "Unavailable",
            retryable: true,
            message: "The Foundry snapshot went stale before its first page. Try again.",
            cause: Redacted.make(cause),
        });
    // Starting over would stop at the same place, so this is not an expired snapshot.
    if (name === "ObjectsExceededLimit")
        return new BackendError({
            operation,
            kind: "InvalidRequest",
            retryable: false,
            message:
                "Foundry returns at most 10,000 objects per query for this object type, which uses Object Storage V1. Narrow the filter and start a new snapshot.",
            cause: Redacted.make(cause),
        });
    return classifyFoundryFailure(operation, cause);
};

/** Its partial rows carry no replica coverage, so callers store them apart from complete objects. */
export function makeSnapshotPageReader(
    { client, ir, users }: FoundryOntologyBackendOptions,
    codec: FoundryCodec,
    sourceId: string
): FoundrySnapshotReader["readSnapshotPage"] {
    return Effect.fn("Foundry.readSnapshotPage")(function* (
        request: FoundrySnapshotPageRequest
    ): Effect.fn.Return<FoundrySnapshotPage, BackendError> {
        const { objectType, where, orderBy } = request;
        const definition = ir.objectTypes.find((type) => type.name === objectType);
        if (!definition) return yield* invalidRequest("Unknown Foundry object type.");
        if (objectType === users?.objectType)
            return yield* new BackendError({
                operation,
                kind: "NotImplemented",
                retryable: false,
                message: "The integrated user directory does not support Foundry object snapshots.",
            });
        if (!isPageSize(request.pageSize)) return yield* invalidRequest("Invalid page size.");
        // Sorted, so every page of a snapshot sends the same request.
        const select = [...new Set([definition.primaryKey, ...request.select])].sort();
        const properties = new Map(definition.properties.map(({ name, type }) => [name, type]));
        if (!select.every((name) => properties.has(name)))
            return yield* invalidRequest("Unknown Foundry property.");
        const query = yield* Effect.try({
            try: () => queryDigest({ source: sourceId, objectType, select, where, orderBy }),
            catch: () => invalidRequest("The Foundry filter or order can't be sent as JSON."),
        });
        const saved = request.cursor === undefined ? undefined : yield* decodeCursor(request.cursor, query);
        const pageSize = saved?.pageSize ?? request.pageSize;
        const page = yield* Effect.tryPromise({
            try: (signal) =>
                fetchObjectPage(
                    client,
                    objectType,
                    select,
                    { where, orderBy, pageSize, pageToken: saved?.pageToken, signal },
                    operation
                ),
            catch: (cause) => pageFailure(cause, saved !== undefined),
        });
        const pageToken = page.nextPageToken;
        if (pageToken !== undefined && pageToken === saved?.pageToken) return yield* expired();
        return yield* Effect.try({
            try: () => {
                if (page.data.length > pageSize) throw new Error("The page exceeded the requested size.");
                const keyKind = unwrapValueType(ir, properties.get(definition.primaryKey)!).kind;
                const keys = new Set<string | number>();
                const rows = page.data.map((raw) => {
                    const value = codec.decodeObject(
                        objectType,
                        Object.fromEntries(
                            select.filter((name) => Object.hasOwn(raw, name)).map((name) => [name, raw[name]])
                        )
                    );
                    const key = exactKey(keyKind, raw[definition.primaryKey], value[definition.primaryKey]);
                    if (keys.has(key)) throw invalidPage("Foundry repeated an object key within a page.");
                    keys.add(key);
                    return { key, value };
                });
                return {
                    rows,
                    nextCursor:
                        pageToken === undefined
                            ? undefined
                            : encodeCursor({ version: cursorVersion, query, pageSize, pageToken }),
                };
            },
            catch: (cause) =>
                cause instanceof BackendError
                    ? cause
                    : invalidPage("Foundry returned an invalid object page.", cause),
        });
    });
}
