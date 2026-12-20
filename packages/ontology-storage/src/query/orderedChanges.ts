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
        const gone = removed.filter(state.remove);
        const changed: Cursor[] = [];
        for (const row of rows) {
            const { key } = row;
            const previous = state.get(key);
            const cursor = cursorOf(row, query);
            const value = project(row, previous?.value);
            if (previous && !state.compare(previous.cursor, cursor) && equalValues(previous.value, value))
                continue;
            state.set(cursor, value);
            changed.push(cursor);
        }
        const placed = changed.sort(state.compare).map((cursor) => ({
            key: cursor.key,
            value: state.get(cursor.key)!.value,
            after: state.preceding(cursor),
        }));
        return { removed: gone, rows: placed };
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
