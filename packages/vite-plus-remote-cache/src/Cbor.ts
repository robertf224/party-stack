import { Effect } from "effect";
import { BadRequest, PayloadTooLarge } from "./Errors.js";
import type { Limits } from "./Limits.js";

/*
 * The protocol's CBOR envelopes: a map of a few known text keys to byte strings. Decoding
 * accepts any valid encoding of that map (definite or indefinite lengths, chunked strings,
 * non-canonical length heads) and nothing else, so depth is at most two and opaque bytes
 * are never decoded. Adapted from the MIT-licensed reference server,
 * voidzero-dev/vite-plus-remote-cache-cloudflare.
 */

export interface FetchRequest {
    readonly key: Uint8Array;
    readonly secondaryKey: Uint8Array;
}

export interface StoreMetadata extends FetchRequest {
    readonly value: Uint8Array;
}

export interface FetchedEntry {
    readonly value: Uint8Array;
    readonly blobId: string | null;
}

/** A fetch match: the key's entries, newest first, or the key its secondary key points to. */
export type Fetched =
    | { readonly kind: "exact"; readonly entries: ReadonlyArray<FetchedEntry> }
    | { readonly kind: "fallback"; readonly key: Uint8Array };

class Malformed {
    constructor(readonly tooLarge: boolean) {}
}

const malformed = (): never => {
    throw new Malformed(false);
};
const tooLarge = (): never => {
    throw new Malformed(true);
};

const BREAK = 0xff;
const fieldName = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

class Decoder {
    private offset = 0;
    constructor(private readonly data: Uint8Array) {}

    private byte(): number {
        return this.data[this.offset++] ?? malformed();
    }

    /** A head of `major` type: its argument, or null for an indefinite length. */
    head(major: number): number | null {
        const first = this.byte();
        if (first >> 5 !== major) malformed();
        const info = first & 31;
        if (info < 24) return info;
        if (info === 31) return null;
        if (info > 27) malformed();
        let length = 0;
        for (let i = 0; i < 2 ** (info - 24); i++) length = length * 256 + this.byte();
        if (!Number.isSafeInteger(length)) tooLarge();
        return length;
    }

    /** A byte (major 2) or text (major 3) string of at most `limit` bytes. */
    string(major: number, limit: number): Uint8Array {
        const length = this.head(major);
        if (length !== null) return this.take(length, limit);
        const chunks: Uint8Array[] = [];
        let size = 0;
        while (this.data[this.offset] !== BREAK) {
            const chunkLength = this.head(major);
            if (chunkLength === null) malformed();
            size += chunkLength!;
            if (size > limit) tooLarge();
            chunks.push(this.take(chunkLength!, limit));
            // Bound bookkeeping even for a long run of empty chunks.
            if (chunks.length > 4096) tooLarge();
        }
        this.offset++;
        return concat(chunks, size);
    }

    private take(size: number, limit: number): Uint8Array {
        if (size > limit) tooLarge();
        if (size > this.data.length - this.offset) malformed();
        const value = this.data.slice(this.offset, this.offset + size);
        this.offset += size;
        return value;
    }

    consumeBreak(): boolean {
        if (this.data[this.offset] !== BREAK) return false;
        this.offset++;
        return true;
    }

    get finished(): boolean {
        return this.offset === this.data.length;
    }
}

export const concat = (chunks: ReadonlyArray<Uint8Array>, size?: number): Uint8Array<ArrayBuffer> => {
    const data = new Uint8Array(size ?? chunks.reduce((total, chunk) => total + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
        data.set(chunk, offset);
        offset += chunk.length;
    }
    return data;
};

const decodeFields = (data: Uint8Array, names: ReadonlyArray<string>, limits: Limits) => {
    const decoder = new Decoder(data);
    const count = decoder.head(5);
    if (count !== null && count !== names.length) malformed();
    const fields = new Map<string, Uint8Array>();
    for (let i = 0; i < names.length; i++) {
        let name: string;
        try {
            name = fieldName.decode(decoder.string(3, 32));
        } catch (error) {
            if (error instanceof Malformed) throw error;
            return malformed();
        }
        if (!names.includes(name) || fields.has(name)) malformed();
        fields.set(name, decoder.string(2, name === "value" ? limits.value : limits.key));
    }
    if ((count === null && !decoder.consumeBreak()) || !decoder.finished) malformed();
    return fields;
};

const decodeWith = <A>(what: string, decode: () => A): Effect.Effect<A, BadRequest | PayloadTooLarge> =>
    Effect.try({
        try: decode,
        catch: (error) =>
            error instanceof Malformed && error.tooLarge
                ? new PayloadTooLarge({ message: `The ${what} exceeds a size limit.` })
                : new BadRequest({ message: `The ${what} is not a valid CBOR envelope.` }),
    });

export const decodeFetchRequest = (data: Uint8Array, limits: Limits) =>
    decodeWith("fetch request", (): FetchRequest => {
        const fields = decodeFields(data, ["key", "secondary_key"], limits);
        return { key: fields.get("key")!, secondaryKey: fields.get("secondary_key")! };
    });

export const decodeStoreMetadata = (data: Uint8Array, limits: Limits) =>
    decodeWith("store metadata", (): StoreMetadata => {
        const fields = decodeFields(data, ["key", "secondary_key", "value"], limits);
        return {
            key: fields.get("key")!,
            secondaryKey: fields.get("secondary_key")!,
            value: fields.get("value")!,
        };
    });

const head = (major: number, length: number): Uint8Array => {
    if (length < 24) return Uint8Array.of((major << 5) | length);
    if (length <= 0xff) return Uint8Array.of((major << 5) | 24, length);
    if (length <= 0xffff) return Uint8Array.of((major << 5) | 25, length >> 8, length & 0xff);
    return Uint8Array.of(
        (major << 5) | 26,
        length >>> 24,
        (length >>> 16) & 0xff,
        (length >>> 8) & 0xff,
        length & 0xff
    );
};

type Value = string | Uint8Array | null | ReadonlyArray<Value> | { readonly [key: string]: Value };

const encodeInto = (chunks: Uint8Array[], value: Value): void => {
    if (value === null) chunks.push(Uint8Array.of(0xf6));
    else if (typeof value === "string") {
        const bytes = new TextEncoder().encode(value);
        chunks.push(head(3, bytes.length), bytes);
    } else if (value instanceof Uint8Array) chunks.push(head(2, value.length), value);
    else if (Array.isArray(value)) {
        chunks.push(head(4, value.length));
        for (const item of value as ReadonlyArray<Value>) encodeInto(chunks, item);
    } else {
        const entries = Object.entries(value);
        chunks.push(head(5, entries.length));
        for (const [key, item] of entries) {
            encodeInto(chunks, key);
            encodeInto(chunks, item);
        }
    }
};

/** Encodes text, byte strings, null, arrays and maps with definite lengths. */
export const encode = (value: Value): Uint8Array<ArrayBuffer> => {
    const chunks: Uint8Array[] = [];
    encodeInto(chunks, value);
    return concat(chunks);
};

export const encodeFetched = (fetched: Fetched): Uint8Array<ArrayBuffer> =>
    fetched.kind === "exact"
        ? encode({
              kind: "exact",
              entries: fetched.entries.map((entry) => ({ value: entry.value, blob_id: entry.blobId })),
          })
        : encode({ kind: "fallback", key: fetched.key });

export const encodeStored = (blobId: string | null): Uint8Array<ArrayBuffer> => encode({ blob_id: blobId });
