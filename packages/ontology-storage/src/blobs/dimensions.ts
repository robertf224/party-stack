import { Effect } from "effect";
import { imageDimensionsFromStream } from "image-dimensions";
import type { BlobMetadata } from "./model.js";
type BlobDimensions = NonNullable<BlobMetadata["dimensions"]>;

export async function measureBlobDimensions(blob: Blob): Promise<BlobDimensions> {
    const dimensions = await imageDimensionsFromStream(blob.stream());
    if (!dimensions) throw new Error("Unsupported image header.");
    return { width: dimensions.width, height: dimensions.height };
}

export const isMovie = (type?: string) => type === "video/mp4" || type === "video/quicktime";

/** ISO BMFF track header display dimensions. Skip mdat by size, regardless of
 * whether moov precedes the frames. Bound reads even on malicious atom chains. */
export const movieDimensions = Effect.fnUntraced(function* <E>(
    read: (offset: number, length: number) => Effect.Effect<Uint8Array | undefined, E>
) {
    let window = new Uint8Array(0) as Uint8Array;
    let start = 0;
    let remaining = 16;
    const view = Effect.fnUntraced(function* (offset: number, length: number) {
        if (offset < start || offset + length > start + window.length) {
            if (!Number.isSafeInteger(offset + length) || remaining-- <= 0) return;
            const next = yield* read(offset, 4096);
            if (!next || next.length < length) return;
            start = offset;
            window = next;
        }
        return new DataView(window.buffer, window.byteOffset + offset - start, length);
    });
    type Box = { body: number; end: number; kind: string };
    const box = Effect.fnUntraced(function* (offset: number, limit: number) {
        if (limit - offset < 8) return;
        const h = yield* view(offset, 8);
        if (!h) return;
        const kind = String.fromCharCode(h.getUint8(4), h.getUint8(5), h.getUint8(6), h.getUint8(7));
        let size = h.getUint32(0);
        let header = 8;
        if (size === 1) {
            const extended = yield* view(offset, 16);
            if (!extended) return;
            size = Number(extended.getBigUint64(8));
            header = 16;
        } else if (size === 0) size = limit - offset;
        if (size < header || !Number.isSafeInteger(offset + size) || offset + size > limit) return;
        return { kind, body: offset + header, end: offset + size };
    });
    const stack: { cursor: number; end: number; track?: { video?: boolean; dimensions?: BlobDimensions } }[] =
        [{ cursor: 0, end: Number.MAX_SAFE_INTEGER }];
    for (let n = 0; n < 512 && stack.length; n++) {
        const level = stack[stack.length - 1]!;
        if (level.cursor === level.end) {
            stack.pop();
            continue;
        }
        const atom: Box | undefined = yield* box(level.cursor, level.end);
        if (!atom) return;
        level.cursor = atom.end;
        const { kind, body, end } = atom;
        const track = level.track;
        if (
            (kind === "moov" && stack.length === 1) ||
            (kind === "trak" && stack.length === 2) ||
            (kind === "mdia" && stack.length === 3)
        ) {
            stack.push({ cursor: body, end, track: kind === "trak" ? {} : track });
        } else if (track && kind === "hdlr" && stack.length === 4 && end - body >= 12) {
            const handler = yield* view(body, 12);
            if (!handler) return;
            track.video = handler.getUint32(8) === 0x76696465; // vide
        } else if (track && kind === "tkhd" && stack.length === 3 && end - body >= 84) {
            const version = (yield* view(body, 1))?.getUint8(0);
            if (version !== 0 && version !== 1) continue;
            const widthAt = version === 1 ? 88 : 76;
            if (end - body < widthAt + 8) return;
            const data = yield* view(body, widthAt + 8);
            if (!data) return;
            const width = Math.round(data.getUint32(widthAt) / 65536);
            const height = Math.round(data.getUint32(widthAt + 4) / 65536);
            const matrix = widthAt - 36;
            const rotated =
                data.getInt32(matrix) === 0 &&
                data.getInt32(matrix + 16) === 0 &&
                data.getInt32(matrix + 4) !== 0 &&
                data.getInt32(matrix + 12) !== 0;
            if (width && height)
                track.dimensions = rotated ? { width: height, height: width } : { width, height };
        }
        if (track?.video && track.dimensions) return track.dimensions;
    }
});

/** Probe a bounded header, using a local extent or a native byte range when possible. */
export const probeDimensions = Effect.fnUntraced(function* <E>(
    type: string | undefined,
    get: (offset: number, length: number) => Effect.Effect<Blob | undefined, E>
) {
    if (isMovie(type))
        return yield* movieDimensions((offset, length) =>
            get(offset, length).pipe(
                Effect.flatMap((blob) =>
                    blob
                        ? Effect.promise(async () => new Uint8Array(await blob.arrayBuffer()))
                        : Effect.succeed(undefined)
                )
            )
        );
    for (const length of [4096, 65536, 1048576]) {
        const prefix = yield* get(0, length);
        if (!prefix) return;
        const measured = yield* Effect.tryPromise(() => measureBlobDimensions(prefix)).pipe(Effect.option);
        if (measured._tag === "Some") return measured.value;
        if (prefix.size < length) break;
    }
});
