import { Order } from "effect";
import * as BTree from "../memory/btree.js";
import { compareCursors } from "./evaluate.js";
import type { Cursor, Key, Query } from "../model.js";

/** Point access by source identity, rank access by the full order (including
 * the implicit key). The indexed value need not contain any of the sort fields. */
export function orderedIndex<A>(query: Query) {
    const compare = Order.make<Cursor>((a, b) => Order.Number(compareCursors(a, b, query), 0));
    const entries = new Map<Key, { cursor: Cursor; value: A }>();
    let tree: BTree.BTree<Cursor>;
    return {
        compare,
        get size() {
            return entries.size;
        },
        get: (key: Key) => entries.get(key),
        keys: () => entries.keys(),
        start(ordered: readonly { cursor: Cursor; value: A }[]) {
            entries.clear();
            for (const item of ordered) entries.set(item.cursor.key, item);
            tree = BTree.fromSorted(ordered.map((item) => item.cursor));
        },
        /** Merge a dense batch in one sorted pass. Identity distinguishes a
         * retained cursor from its replacement, even for a value-only edit.
         * Report just the predecessor of each placement in incoming order. */
        merge(changed: readonly { cursor: Cursor; value: A }[], removed: readonly Key[]) {
            for (const key of removed) entries.delete(key);
            for (const entry of changed) entries.set(entry.cursor.key, entry);
            const retained = entries.size === changed.length ? [] : BTree.slice(tree, 0, BTree.size(tree));
            const next: Cursor[] = [];
            let at = 0;
            const take = (until?: Cursor) => {
                while (at < retained.length) {
                    const cursor = retained[at]!;
                    if (until && compare(cursor, until) >= 0) break;
                    if (entries.get(cursor.key)?.cursor === cursor) next.push(cursor);
                    at++;
                }
            };
            const predecessors = changed.map(({ cursor }) => {
                take(cursor);
                const after = next.at(-1)?.key ?? null;
                next.push(cursor);
                return after;
            });
            take();
            tree = BTree.fromSorted(next);
            return predecessors;
        },
        set(cursor: Cursor, value: A) {
            const previous = entries.get(cursor.key);
            if (!previous || compare(previous.cursor, cursor) !== 0) {
                if (previous) tree = BTree.remove(tree, previous.cursor, compare);
                tree = BTree.set(tree, cursor, compare);
                entries.set(cursor.key, { cursor, value });
            } else {
                // merge() recognizes cursors still resident in the tree by identity.
                entries.set(cursor.key, { cursor: previous.cursor, value });
            }
        },
        remove(key: Key) {
            const item = entries.get(key);
            if (!item) return false;
            tree = BTree.remove(tree, item.cursor, compare);
            entries.delete(key);
            return true;
        },
        slice: (from: number, to: number) => BTree.slice(tree, from, to),
        through: (cursor: Cursor) => BTree.rank(tree, (item) => compare(item, cursor), true),
        preceding(cursor: Cursor): Key | null {
            const rank = BTree.rank(tree, (item) => compare(item, cursor));
            return rank === 0 ? null : BTree.slice(tree, rank - 1, rank)[0]!.key;
        },
    };
}
