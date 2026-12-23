import type { ByteRange } from "./bytes.js";
import type { BlobRecord } from "./model.js";

type Part = NonNullable<BlobRecord["parts"]>[number];
export type BlobSpan = { offset: number; length?: number; part?: Part };

/** Split a request into cached extents and holes. Only the final hole may be open-ended. */
export function blobSpans(
    record: Pick<BlobRecord, "parts" | "size">,
    { offset = 0, length }: ByteRange = {}
): BlobSpan[] {
    const spans: BlobSpan[] = [];
    const end = Math.min(record.size ?? Infinity, length === undefined ? Infinity : offset + length);
    let cursor = offset;
    for (const part of record.parts ?? []) {
        if (cursor >= end || part.offset >= end) break;
        const stop = Math.min(end, part.offset + part.length);
        if (stop <= cursor) continue;
        if (part.offset > cursor) {
            spans.push({ offset: cursor, length: part.offset - cursor });
            cursor = part.offset;
        }
        spans.push({ offset: cursor, length: stop - cursor, part });
        cursor = stop;
    }
    if (cursor < end) spans.push({ offset: cursor, length: end === Infinity ? undefined : end - cursor });
    return spans;
}

export function hasBlobBytes(record: BlobRecord | undefined): boolean {
    return (
        !!record && (!!record.byteKey || (record.size !== undefined && record.size === record.partialBytes))
    );
}
