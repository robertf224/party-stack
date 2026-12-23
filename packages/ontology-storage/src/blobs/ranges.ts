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

export function hasBlobBytes(record: BlobRecord | undefined, range?: ByteRange): boolean {
    if (range && record && !record.byteKey)
        return record.partialBytes !== undefined && blobSpans(record, range).every((s) => s.part);
    return (
        !!record && (!!record.byteKey || (record.size !== undefined && record.size === record.partialBytes))
    );
}

/** Canonical union of half-open intervals. An omitted length includes future bytes through EOF. */
export function unionRanges(ranges: readonly ByteRange[]): ByteRange[] {
    const result: ByteRange[] = [];
    for (const { offset = 0, length } of [...ranges].sort((a, b) => (a.offset ?? 0) - (b.offset ?? 0))) {
        if (length === 0) continue;
        const previous = result.at(-1);
        const start = previous?.offset ?? 0;
        if (previous && start + (previous.length ?? Infinity) >= offset) {
            const end = Math.max(start + (previous.length ?? Infinity), offset + (length ?? Infinity));
            result[result.length - 1] =
                end === Infinity ? { offset: start } : { offset: start, length: end - start };
        } else result.push(length === undefined ? { offset } : { offset, length });
    }
    return result;
}

/** Intersect the current immutable extents with the union of retained ranges.
 * Only boundaries inside an extent require new backing storage. */
export function trimPlan(record: BlobRecord, ranges: readonly ByteRange[]) {
    const keep: Part[] = [];
    const drop: string[] = [];
    const copy: { source: Part; offset: number; length: number }[] = [];
    const extents = record.byteKey
        ? [{ byteKey: record.byteKey, offset: 0, length: record.size! }]
        : (record.parts ?? []);
    let cursor = 0;
    let freed = 0;
    for (const part of extents) {
        const stop = part.offset + part.length;
        let retained = false;
        while (cursor < ranges.length) {
            const interval = ranges[cursor]!;
            const start = interval.offset ?? 0;
            if (start >= stop) break;
            const end = start + (interval.length ?? Infinity);
            const offset = Math.max(start, part.offset);
            const length = Math.min(stop, end) - offset;
            if (length > 0) {
                if (length === part.length) {
                    keep.push(part);
                    retained = true;
                } else {
                    copy.push({ source: part, offset, length });
                    freed -= length;
                }
            }
            if (end > stop) break;
            cursor++;
        }
        if (!retained) {
            drop.push(part.byteKey);
            freed += part.length;
        }
    }
    return { keep, drop, copy, freed };
}
