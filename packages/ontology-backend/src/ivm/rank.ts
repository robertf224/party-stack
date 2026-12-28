import { cursorOf, type Key, type Query } from "@party-stack/ontology-storage";
import { compareCursors, orderedPages, type OrderedPage } from "@party-stack/ontology-storage/query";
import { Effect, Order } from "effect";
import type { QueryState } from "./state.js";
import type { Cursor } from "@party-stack/ontology-storage";

/** After a group or semijoin changes, use its old and new rank to find
 * unchanged rows that crossed a page edge. The tree stores only cursors. */
export const rankChanges = Effect.fnUntraced(function* <A>(
    state: QueryState,
    name: string,
    query: Query,
    before: ReadonlyMap<Key, A>,
    after: ReadonlyMap<Key, A>,
    refresh: readonly Key[],
    position: (row: { key: Key; value: A }, query: Query) => Cursor = cursorOf
) {
    const offset = query.offset ?? 0;
    const changed = new Set([...before.keys(), ...after.keys(), ...refresh]);
    if (!offset && query.limit === undefined) return { changed, removed: new Set<Key>() };
    const roots = state.slot<OrderedPage<Cursor>>("rank");
    const prior = (yield* roots.get([name])).get(name);
    const tree = orderedPages(
        prior,
        Order.make<Cursor>((a, b) => Order.Number(compareCursors(a, b, query), 0)),
        state.slot<OrderedPage<Cursor>>("order")
    );
    const cursors = (values: ReadonlyMap<Key, A>) =>
        Array.from(values, ([key, value]) => position({ key, value }, query));
    const page = () =>
        query.limit === undefined ? tree.slice(0, offset) : tree.slice(offset, offset + query.limit);
    const old = yield* page();
    yield* tree.edit(cursors(before), cursors(after));
    const current = yield* page();
    const next = tree.finish();
    if (next) roots.put(name, next);
    else if (prior) roots.remove(name);
    const left = new Set(old.map((c) => c.key));
    const visible = new Set(current.map((c) => c.key));
    if (query.limit === undefined) {
        // Only an offset: both slices are the *excluded* prefix.
        for (const key of left) if (!visible.has(key)) changed.add(key);
        for (const key of visible) changed.delete(key);
        return { changed, removed: visible };
    }
    for (const key of changed) if (!visible.has(key)) changed.delete(key);
    for (const key of visible) if (!left.delete(key)) changed.add(key);
    return { changed, removed: left };
});
