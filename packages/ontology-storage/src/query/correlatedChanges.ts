import { readField, scalarKey } from "./evaluate.js";
import { orderedChanges } from "./orderedChanges.js";
import type { Field, Key, Query, Row, Scalar } from "../model.js";

/** A lookup is held while at least one parent uses the join key. An edit of
 * a shared child invalidates all those parents, and no unrelated ones. The
 * caller supplies rows after filtering and any per-parent window. */
export function correlatedChanges<A, B>(
    parentField: Field,
    childField: Field,
    order: Query,
    project: (row: Row<A>, previous?: NoInfer<B>) => B
) {
    const partition = () => {
        const children = orderedChanges<A, B>(order, project);
        children.start([]);
        return { parents: new Set<Key>(), children, output: undefined as readonly B[] | undefined };
    };
    type Partition = ReturnType<typeof partition>;
    const partitions = new Map<string, Partition>();
    const parentKeys = new Map<Key, string>();
    const childKey = (row: Row<A>) => scalarKey(readField(row.value, childField));

    /** Update the demand set once per commit. A swap of two parent keys
     * should never release and reacquire a still-referenced partition. */
    const parents = (current: ReadonlyMap<Key, Row<A>>, touched: Iterable<Key>) => {
        const maybeEmpty = new Set<string>();
        const added = new Map<string, Scalar>();
        const removed: string[] = [];
        for (const key of touched) {
            const old = parentKeys.get(key);
            const row = current.get(key);
            const value = row && (readField(row.value, parentField) as Scalar);
            const next = row && scalarKey(value);
            if (old === next) continue;
            if (old !== undefined) {
                partitions.get(old)!.parents.delete(key);
                maybeEmpty.add(old);
                parentKeys.delete(key);
            }
            if (next !== undefined) {
                let group = partitions.get(next);
                if (!group) {
                    group = partition();
                    partitions.set(next, group);
                    added.set(next, value);
                }
                parentKeys.set(key, next);
                group.parents.add(key);
            }
        }
        for (const key of maybeEmpty)
            if (!partitions.get(key)!.parents.size) {
                partitions.delete(key);
                removed.push(key);
            }
        return { added, removed };
    };
    /** The caller can combine distinct scans in any order. Only remove a
     * row from its previous partition, including when both scans changed. */
    const update = (
        current: ReadonlyMap<Key, Row<A>>,
        before: ReadonlyMap<Key, Row<A> | undefined>,
        invalidate: (key: Key) => void
    ) => {
        const edits = new Map<Partition, { rows: Row<A>[]; removed: Key[] }>();
        const edit = (id: string) => {
            const group = partitions.get(id);
            if (!group) return;
            let delta = edits.get(group);
            if (!delta) {
                delta = { rows: [], removed: [] };
                edits.set(group, delta);
            }
            return delta;
        };
        for (const [key, old] of before) {
            const row = current.get(key);
            const prev = old && childKey(old);
            const next = row && childKey(row);
            if (prev !== undefined && prev !== next) edit(prev)?.removed.push(key);
            if (next !== undefined) edit(next)?.rows.push(row!);
        }
        for (const [group, delta] of edits) {
            const changed = group.children.update(delta.rows, delta.removed);
            if (!changed.rows.length && !changed.removed.length) continue;
            group.output = undefined;
            for (const id of group.parents) invalidate(id);
        }
    };
    const replace = (keys: readonly string[], rows: Iterable<Row<A>>, invalidate: (key: Key) => void) => {
        const byKey = new Map<string, Row<A>[]>();
        for (const key of keys) byKey.set(key, []);
        for (const row of rows) byKey.get(childKey(row))?.push(row);
        for (const [key, groupRows] of byKey) {
            const group = partitions.get(key)!;
            const changed = group.children.replace(groupRows);
            if (!changed.rows.length && !changed.removed.length) continue;
            group.output = undefined;
            for (const id of group.parents) invalidate(id);
        }
    };
    const read = (parent: Key) => {
        const group = partitions.get(parentKeys.get(parent)!)!;
        return (group.output ??= group.children.snapshot().rows.map((row) => row.value));
    };
    return {
        parents,
        update,
        replace,
        read,
    };
}
