import { Context, Effect, Schema } from "effect";
import type { ByteInput, ByteSource } from "./bytes.js";

export class BlobStorageError extends Schema.TaggedError<BlobStorageError>()("BlobStorageError", {
    kind: Schema.Literals(["NotFound", "Busy", "Conflict", "Bytes", "InvalidValue"]),
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
}) {}

/** External byte stores need idempotent deletion and immutable keys supplied by storage. */
export interface BlobBytesService {
    readonly read: (key: string) => Effect.Effect<ByteSource | undefined, unknown>;
    /** Optional native slice. Storage supplies a nonempty range within the immutable object's size. */
    readonly readRange?: (
        key: string,
        range: { readonly offset: number; readonly length: number }
    ) => Effect.Effect<ByteSource | undefined, unknown>;
    /** Must consume through EOF, and settle/cancel platform IO before returning or interrupting. */
    readonly write: (key: string, value: ByteInput) => Effect.Effect<void, unknown>;
    readonly delete: (key: string) => Effect.Effect<void, unknown>;
}
export class BlobBytes extends Context.Service<BlobBytes, BlobBytesService>()(
    "@party-stack/ontology-storage/blobs/BlobBytes"
) {}

export const BlobMetadataSchema = Schema.Struct({
    size: Schema.optional(
        Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }))
    ),
    type: Schema.optional(Schema.String),
    name: Schema.optional(Schema.NullOr(Schema.String)),
    dimensions: Schema.optional(
        Schema.NullOr(Schema.Struct({ width: Schema.Number, height: Schema.Number }))
    ),
});
export type BlobMetadata = typeof BlobMetadataSchema.Type;
export const BlobRecordSchema = Schema.Struct({
    ...BlobMetadataSchema.fields,
    id: Schema.String,
    remoteId: Schema.optional(Schema.String),
    state: Schema.Literals(["staged", "cached", "persisted"]),
    byteKey: Schema.optional(Schema.String),
    /** Sorted, disjoint, immutable cache extents. Each byte key stores exactly its extent. */
    parts: Schema.optional(
        Schema.Array(Schema.Struct({ offset: Schema.Int, length: Schema.Int, byteKey: Schema.String }))
    ),
    partialBytes: Schema.optional(Schema.Int),
    writing: Schema.optional(Schema.String),
    createdAt: Schema.Number,
    updatedAt: Schema.Number,
    lastAccessedAt: Schema.Number,
    /** Derived from reverse references; never an independently incremented count. */
    unreferencedAt: Schema.optional(Schema.Number),
    bytesRetained: Schema.optional(Schema.Boolean),
    /** GC proved that every cached extent is protected. Invalidated by a range release or write. */
    rangesTrimmed: Schema.optional(Schema.Boolean),
});
export type BlobRecord = typeof BlobRecordSchema.Type;

export const blobFailure = (kind: BlobStorageError["kind"], message: string, cause?: unknown) =>
    new BlobStorageError({ kind, message, cause });
