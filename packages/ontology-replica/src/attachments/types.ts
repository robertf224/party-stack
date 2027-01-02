import type { ByteRange } from "@party-stack/ontology-storage/blobs";

export interface PartialBlobMetadata {
    size?: number;
    type?: string;
    name?: string | null;
    dimensions?: BlobDimensions | null;
}

export interface BlobDimensions {
    width: number;
    height: number;
}

export interface BlobReadOptions {
    range?: ByteRange;
    signal?: AbortSignal;
    meta?: Record<string, unknown>;
}

export type BlobMetadataField = keyof PartialBlobMetadata;

export interface BlobMetadataOptions extends Omit<BlobReadOptions, "range"> {
    /** Queries may read cached bytes and ask for metadata or bounded headers,
     * but only an explicit file read should fall back to buffering the body. */
    readThrough?: "cache" | "metadata" | "content";
    select?: readonly BlobMetadataField[];
}
