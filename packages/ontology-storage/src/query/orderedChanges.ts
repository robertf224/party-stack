import { equalValues } from "@party-stack/ontology-spec/query/ir";
import { cursorOf } from "./evaluate.js";
import { orderedIndex } from "./orderedIndex.js";
import type { Cursor, Key, Query, Row } from "../model.js";

/** Apply removals first, then place these rows in order. null means the head.
 * The predecessor is an identity, so editing a title doesn't renumber a list. */
export interface OrderedRow<A> extends Row<A> {
    readonly after: Key | null;
}
export interface OrderedChanges<A> {
    readonly rows: readonly OrderedRow<A>[];
    readonly removed: readonly Key[];
}

/** Incrementally order keyed inputs that already satisfy their filter and window.
 * Keep the sort tuple separate from the projected value. Two equal projections
 * may reorder, and an edit to a non-selected field may leave both unchanged. */
export function orderedChanges<A, B>(query: Query, project: (row: Row<A>, previous?: NoInfer<B>) => B) {
    const state = orderedIndex<B>(query);

    // Initial inputs are sorted by the reader. Load in linear time.
    const start = (rows: readonly Row<A>[]): OrderedChanges<B> => {
        const initial: OrderedRow<B>[] = [];
        let after: Key | null = null;
        state.start(
            rows.map((row) => {
                const value = project(row);
                initial.push({ key: row.key, value, after });
                after = row.key;
                return { cursor: cursorOf(row, query), value };
            })
        );
        return { rows: initial, removed: [] };
    };
    const update = (rows: readonly Row<A>[], removed: readonly Key[]): OrderedChanges<B> => {
        const gone = removed.length ? new Set(removed.filter((key) => state.get(key))) : undefined;
        const deleted = gone ? [...gone] : [];
        const changed: { cursor: Cursor; value: B }[] = [];
        for (const row of rows) {
            const { key } = row;
            const previous = gone?.has(key) ? undefined : state.get(key);
            const cursor = cursorOf(row, query);
            const value = project(row, previous?.value);
            if (previous && !state.compare(previous.cursor, cursor) && equalValues(previous.value, value))
                continue;
            changed.push({ cursor, value });
        }
        changed.sort((a, b) => state.compare(a.cursor, b.cursor));
        // Decide from the actual output edits. A full refresh can be an
        // exact no-op. Sparse edits seek into the tree, while bulk imports
        // and reorders can replace it without resetting any subscriber.
        const work = changed.length + deleted.length;
        const dense = work >= 64 && work * 10 >= state.size;
        const predecessors = dense ? state.merge(changed, deleted) : undefined;
        if (!dense) {
            for (const key of deleted) state.remove(key);
            for (const { cursor, value } of changed) state.set(cursor, value);
        }
        const placed = changed.map(({ cursor, value }, i) => ({
            key: cursor.key,
            value,
            after: predecessors ? predecessors[i]! : state.preceding(cursor),
        }));
        return { removed: deleted, rows: placed };
    };
    /** Diff a replacement in a bounded window, without publishing a second reset. */
    const replace = (rows: readonly Row<A>[]) => {
        const retained = new Set(rows.map((r) => r.key));
        return update(
            rows,
            [...state.keys()].filter((key) => !retained.has(key))
        );
    };
    return {
        start,
        update,
        replace,
        through: state.through,
        snapshot: (): OrderedChanges<B> => {
            let after: Key | null = null;
            const rows = state.slice(0, state.size).map(({ key }) => {
                const row: OrderedRow<B> = { key, value: state.get(key)!.value, after };
                after = key;
                return row;
            });
            return { rows, removed: [] };
        },
        get size() {
            return state.size;
        },
    };
}
