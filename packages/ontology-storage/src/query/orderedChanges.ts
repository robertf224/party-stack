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

type State<A> = ReturnType<typeof orderedIndex<A>>;

/** Rank a complete input, for example locally maintained groups. A batch
 * touching n identities can only move an untouched row by n places.
 * Capture the rows near both page boundaries before mutating the tree.
 * On bulk changes a single traversal of the old and new pages costs less. */
function rankedPage<A>(state: State<A>, offset: number, limit: number) {
    const end = offset + limit;
    const slice = () => state.slice(offset, Math.min(end, state.size));
    const within = (position: number) => position >= offset && position < end;
    const rank = (cursor: Cursor) => state.through(cursor) - 1;
    const prepare = (changed: readonly { cursor: Cursor }[], deleted: readonly Key[]) => {
        const edits = new Set(changed.map(({ cursor }) => cursor.key));
        const width = changed.length + deleted.length;
        const full = width * 4 >= Math.min(state.size, limit);
        const old = new Set<Key>();
        const candidates = new Set<Key>();
        if (full) {
            for (const { key } of slice()) old.add(key);
        } else {
            for (const key of edits) candidates.add(key);
            for (const key of deleted) candidates.add(key);
            for (const edge of [offset, end]) {
                if (!edge || edge > state.size + width) continue;
                for (const { key } of state.slice(
                    Math.max(0, edge - width),
                    Math.min(edge + width, state.size)
                ))
                    candidates.add(key);
            }
            for (const key of candidates) {
                const prior = state.get(key);
                if (prior && within(rank(prior.cursor))) old.add(key);
            }
        }
        return (): OrderedChanges<A> => {
            const rows: OrderedRow<A>[] = [];
            if (full) {
                let after: Key | null = null;
                for (const { key } of slice()) {
                    if (!old.delete(key) || edits.has(key))
                        rows.push({ key, value: state.get(key)!.value, after });
                    after = key;
                }
            } else {
                const placed = [];
                for (const key of candidates) {
                    const current = state.get(key);
                    if (!current) continue;
                    const position = rank(current.cursor);
                    if (!within(position)) continue;
                    if (!old.delete(key) || edits.has(key))
                        placed.push({ position, key, value: current.value, cursor: current.cursor });
                }
                placed.sort((a, b) => a.position - b.position);
                for (const { position, key, value, cursor } of placed)
                    rows.push({ key, value, after: position === offset ? null : state.preceding(cursor) });
            }
            return { removed: [...old], rows };
        };
    };
    return { within, slice, prepare };
}

/** Incrementally order keyed inputs that already satisfy their filter and window.
 * Keep the sort tuple separate from the projected value. Two equal projections
 * may reorder, and an edit to a non-selected field may leave both unchanged. */
export function orderedChanges<A, B>(
    query: Query,
    project: (row: Row<A>, previous?: NoInfer<B>) => B,
    // Omit when the reader has already applied the window. Supply the
    // output page for a complete input ranked after a local operator.
    page?: Pick<Query, "offset" | "limit">,
    // Durable operators keep only the order tuple for non-projected fields.
    positionOf: (row: Row<A>, query: Query) => Cursor = cursorOf
) {
    const state = orderedIndex<B>(query);
    const ranked =
        page && (page.limit !== undefined || page.offset)
            ? rankedPage(state, page.offset ?? 0, page.limit ?? Infinity)
            : undefined;

    // Initial inputs are sorted by the reader. Load in linear time.
    const start = (rows: readonly Row<A>[]): OrderedChanges<B> => {
        const initial: OrderedRow<B>[] = [];
        let after: Key | null = null;
        state.start(
            rows.map((row, position) => {
                const value = project(row);
                if (!ranked || ranked.within(position)) {
                    initial.push({ key: row.key, value, after });
                    after = row.key;
                }
                return { cursor: positionOf(row, query), value };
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
            const cursor = positionOf(row, query);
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
        if (!work) return { rows: [], removed: [] };
        const finish = ranked?.prepare(changed, deleted);
        const dense = work >= 64 && work * 10 >= state.size;
        const predecessors = dense ? state.merge(changed, deleted) : undefined;
        if (!dense) {
            for (const key of deleted) state.remove(key);
            for (const { cursor, value } of changed) state.set(cursor, value);
        }
        if (finish) return finish();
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
            const rows = (ranked?.slice() ?? state.slice(0, state.size)).map(({ key }) => {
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
