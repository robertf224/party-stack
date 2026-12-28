import { afterCursor, compileFilter, cursorOf } from "./evaluate.js";
import { orderedIndex } from "./orderedIndex.js";
import type { Cursor, Key, Query, Row } from "../model.js";

/** Retain a sorted prefix, including rows masked by an offset. Rows past a
 * full prefix are unknown. A write can move a row across either boundary.
 * To close a gap read only the deficit strictly past the OLD last row,
 * from the same revision as the writes, before committing the change. */
export function windowChanges<A>(query: Query) {
    const offset = query.offset ?? 0;
    const limit =
        query.limit === 0
            ? 0
            : query.limit === undefined
              ? Infinity
              : Math.min(Number.MAX_SAFE_INTEGER, offset + query.limit);
    let scan: Query =
        offset === 0
            ? query
            : {
                  ...query,
                  offset: undefined,
                  limit: limit === Infinity ? undefined : limit,
              };
    let matches = compileFilter(query.where);
    // Only the predicate may change. The caller must include every key
    // crossing between the previous and the new predicate in this update.
    const rebind = (where: Query["where"]) => {
        if (scan.where === where) return;
        scan = { ...scan, where };
        matches = compileFilter(where);
    };
    const index = orderedIndex<Row<A>>(scan);
    const skipped = () => new Set(index.slice(0, offset).map((cursor) => cursor.key));
    let hidden = new Set<Key>();
    const restore = (ordered: readonly { cursor: Cursor; value: Row<A> }[]) => {
        index.start(ordered);
        hidden = skipped();
    };
    const start = (rows: readonly Row<A>[]) => {
        restore(rows.map((row) => ({ cursor: cursorOf(row, scan), value: row })));
        return offset ? rows.slice(offset) : rows;
    };
    const update = (changes: readonly { key: Key; value?: A }[], verifiedThrough?: Cursor) => {
        const end =
            verifiedThrough ?? (limit && index.size === limit ? index.slice(limit - 1, limit)[0] : undefined);
        const candidates = new Map<Key, boolean>();
        const touch = (key: Key) => {
            if (!candidates.has(key)) candidates.set(key, !hidden.has(key) && index.get(key) !== undefined);
        };
        const add = (row: Row<A>) => {
            touch(row.key);
            index.set(cursorOf(row, scan), row);
        };
        if (limit)
            for (const { key, value } of changes) {
                if (index.get(key)) {
                    touch(key);
                    index.remove(key);
                }
                if (value === undefined || !matches(value)) continue;
                const row = { key, value };
                if (!afterCursor(row, scan)) continue;
                if (end && index.compare(cursorOf(row, scan), end) > 0) continue;
                add(row);
            }
        if (index.size > limit)
            for (const { key } of index.slice(limit, index.size)) {
                touch(key);
                index.remove(key);
            }
        const refill =
            end && index.size < limit ? { ...scan, after: end, limit: limit - index.size } : undefined;
        return {
            refill,
            finish(extra: readonly Row<A>[]) {
                for (const row of extra) add(row);
                if (offset && candidates.size) {
                    const next = skipped();
                    // Include unchanged keys that crossed the offset.
                    for (const key of hidden) if (!next.has(key)) touch(key);
                    for (const key of next) if (!hidden.has(key)) touch(key);
                    hidden = next;
                }
                const rows: Row<A>[] = [];
                const removed: Key[] = [];
                for (const [key, wasVisible] of candidates) {
                    const current = index.get(key);
                    if (current && !hidden.has(key)) rows.push(current.value);
                    else if (wasVisible) removed.push(key);
                }
                return { rows, removed };
            },
        };
    };
    // A durable reader can restore cursors without copying row payloads.
    // It fetches any previously hidden rows that enter the result on demand.
    return {
        get scan() {
            return scan;
        },
        start,
        update,
        restore,
        rebind,
        position: (key: Key) => index.get(key)?.cursor,
    };
}
