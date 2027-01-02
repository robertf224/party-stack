import type { ByteRange, AttachmentSlice } from "./slice.js";
import type { attachment } from "./utils/values.js";
import type { Effect, Scope, Stream } from "effect";

/** Lazy bytes. A range reports its own length and, if known, the file length. */
export interface ByteSource {
    readonly totalSize?: number;
    readonly stream: Stream.Stream<Uint8Array, unknown>;
    readonly size?: number;
    readonly type: string;
    readonly name?: string;
}
export interface ReadableByteInput {
    readonly stream: ReadableStream<Uint8Array>;
    readonly size?: number;
    readonly type?: string;
    readonly name?: string;
}
export type ByteInput = Blob | ByteSource;
export type AttachmentInfo = {
    readonly size?: number;
    readonly type?: string;
    readonly name?: string;
    readonly dimensions?: { readonly width: number; readonly height: number };
};
export type AttachmentRead = attachment | AttachmentSlice;
export type AttachmentSelect = { readonly select?: readonly (keyof AttachmentInfo)[] };
export type AttachmentOpen = { readonly range?: ByteRange };

/** A handle identifies immutable bytes. Its current source row authorizes a read.
 * Streams belong to the invocation. Use blob only for small results. */
export interface AttachmentReader {
    metadata(value: attachment, options?: AttachmentSelect): Promise<AttachmentInfo>;
    open(value: AttachmentRead, options?: AttachmentOpen): Promise<ByteSource>;
    blob(value: AttachmentRead, options?: AttachmentOpen): Promise<Blob>;
}

export interface EffectAttachmentReader<E = unknown> {
    metadata(value: attachment, options?: AttachmentSelect): Effect.Effect<AttachmentInfo, E>;
    open(value: AttachmentRead, options?: AttachmentOpen): Effect.Effect<ByteSource, E, Scope.Scope>;
    blob(value: AttachmentRead, options?: AttachmentOpen): Effect.Effect<Blob, E>;
}

export interface ActionAttachments extends AttachmentReader {
    /** Stage fresh bytes for this action. Storing the result in a committed
     * object retains it. An abandoned upload becomes eligible for collection. */
    create<const T extends string>(
        input: (ByteInput | ReadableByteInput) & { readonly type: T }
    ): Promise<attachment<T>>;
    create(input: ByteInput | ReadableByteInput): Promise<attachment>;
}
