import { readField, scalarKey } from "./evaluate.js";
import type { Field, Key, Row } from "../model.js";

interface Input {
    readonly current: ReadonlyMap<Key, Row<unknown>>;
    readonly before: ReadonlyMap<Key, Row<unknown> | undefined>;
}

/** Maintain an equality semijoin over two already-filtered inputs.
 * A missing parent field means the join uses the parent primary key.
 * In that common case there is no reverse index or per-parent set. */
export function existenceChanges(parent: Field | undefined, child: Field, offset = 0) {
    const enough = (n: number) => n > offset;
    const owners = new Map<Key, Set<Key>>();
    const counts = new Map<Key, number>();
    const parentKey = (row: Row<unknown>) => (parent ? scalarKey(readField(row.value, parent)) : row.key);
    const childKey = (row: Row<unknown>) => {
        const value = readField(row.value, child);
        if (parent) return scalarKey(value);
        return typeof value === "string" || typeof value === "number" ? value : undefined;
    };
    const addOwner = (key: Key, id: Key) => {
        let ids = owners.get(key);
        if (!ids) owners.set(key, (ids = new Set()));
        ids.add(id);
    };
    function start(parents: Input, children: Input) {
        if (parent) for (const row of parents.current.values()) addOwner(parentKey(row), row.key);
        for (const row of children.current.values()) {
            const key = childKey(row);
            if (key !== undefined) counts.set(key, (counts.get(key) ?? 0) + 1);
        }
    }
    function update(parents: Input, children: Input, dirty: Set<Key>) {
        // Parent edits already invalidate their own row. Update the reverse
        // index first, so a key swap need not fan out to its former owners.
        if (parent)
            for (const [id, prior] of parents.before) {
                const row = parents.current.get(id);
                const before = prior && parentKey(prior);
                const after = row && parentKey(row);
                if (before === after) continue;
                if (before !== undefined) {
                    const group = owners.get(before)!;
                    group.delete(id);
                    if (!group.size) owners.delete(before);
                }
                if (after !== undefined) addOwner(after, id);
            }
        // Consolidate all moves in this transaction. Replacing the only
        // match by a different one leaves the existence predicate unchanged.
        const changes = new Map<Key, number>();
        for (const [id, prior] of children.before) {
            const row = children.current.get(id);
            const before = prior && childKey(prior);
            const after = row && childKey(row);
            if (before === after) continue;
            if (before !== undefined) changes.set(before, (changes.get(before) ?? 0) - 1);
            if (after !== undefined) changes.set(after, (changes.get(after) ?? 0) + 1);
        }
        for (const [key, change] of changes) {
            if (!change) continue;
            const before = counts.get(key) ?? 0;
            const after = before + change;
            if (after) counts.set(key, after);
            else counts.delete(key);
            if (enough(before) === enough(after)) continue;
            if (!parent) dirty.add(key);
            else for (const id of owners.get(key) ?? []) dirty.add(id);
        }
    }
    return { start, update, has: (row: Row<unknown>) => enough(counts.get(parentKey(row)) ?? 0) };
}
