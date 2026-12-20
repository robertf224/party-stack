import { equalValues } from "@party-stack/ontology-spec/query/ir";
import { Stream } from "effect";
import { complete, sameProgress, type QueryProgress } from "./queryProgress.js";
import type { Key } from "@party-stack/ontology-storage";
import type { OrderedChanges, OrderedRow } from "@party-stack/ontology-storage/query";

type Value = Record<string, unknown>;
export type LiveQueryChange =
    | ({ readonly kind: "rows" } & OrderedChanges<Value>)
    | { readonly kind: "value"; readonly value: unknown };

/** A single consistent update, keyed by the document's result names.
 * Start with an empty result on reset. For each rows root remove keys first,
 * then place the changed rows in the supplied order after their predecessors.
 * A null predecessor is the head. Unmentioned roots/rows keep their values.
 * A value root replaces an indivisible result (including opaque remote output).
 * Empty updates advance a local revision without changing any results. */
export type LiveQueryBatch = QueryProgress & {
    readonly revision?: number;
    readonly reset: boolean;
    readonly roots: Readonly<Record<string, LiveQueryChange>>;
};

/** Snapshot-backed paths can recover identity from the evaluator without
 * requiring a primary key in the user's projection. Never guess identity from
 * a field called "id" or from a remote result's array indices. */
export function resultChanges() {
    let previous: Value | undefined;
    const rows = new Map<string, Map<Key, { at: number; value: Value }>>();
    return (
        value: Value,
        identities?: WeakMap<object, readonly Key[]>,
        revision?: number,
        progress: QueryProgress = complete
    ): LiveQueryBatch => {
        const roots: Record<string, LiveQueryChange> = Object.create(null);
        const reset =
            previous === undefined || Object.keys(previous).some((name) => !Object.hasOwn(value, name));
        if (reset) rows.clear();
        for (const [name, result] of Object.entries(value)) {
            const keys = Array.isArray(result) ? identities?.get(result) : undefined;
            if (!keys) {
                if (
                    reset ||
                    rows.delete(name) ||
                    !Object.hasOwn(previous!, name) ||
                    !equalValues(result, previous![name])
                )
                    roots[name] = { kind: "value", value: result };
                continue;
            }
            const last = rows.get(name);
            const current = new Map<Key, { at: number; value: Value }>();
            const updates: OrderedRow<Value>[] = [];
            let kept = -1;
            let after: Key | null = null;
            // Keep any increasing subsequence of unmodified rows. Every
            // other row can be inserted at its final predecessor in one pass.
            for (const [at, key] of keys.entries()) {
                const before = last?.get(key);
                const next = (result as Value[])[at]!;
                if (before && before.at > kept && equalValues(before.value, next)) kept = before.at;
                else updates.push({ key, value: next, after });
                current.set(key, { at, value: next });
                after = key;
            }
            const removed = last ? [...last.keys()].filter((key) => !current.has(key)) : [];
            if (!last || updates.length || removed.length)
                roots[name] = { kind: "rows", rows: updates, removed };
            rows.set(name, current);
        }
        previous = value;
        return { ...progress, reset, roots, ...(revision === undefined ? {} : { revision }) };
    };
}

type Entry = { previous: Key | null; next: Key | null; value: Value };
/** A consumer can apply changes in O(number of edits), and only pay for an
 * immutable array when a snapshot is requested. Unchanged roots are shared. */
function list() {
    const entries = new Map<Key, Entry>();
    let first: Key | null = null;
    let cached: readonly Value[] | undefined;
    const remove = (key: Key) => {
        const prior = entries.get(key);
        if (!prior) return;
        if (prior.previous === null) first = prior.next;
        else entries.get(prior.previous)!.next = prior.next;
        if (prior.next !== null) entries.get(prior.next)!.previous = prior.previous;
        entries.delete(key);
    };
    return {
        apply(update: OrderedChanges<Value>) {
            let changed = false;
            for (const key of update.removed) {
                if (!entries.has(key)) continue;
                changed = true;
                remove(key);
            }
            for (const { key, after, value } of update.rows) {
                // A fragment can change while the row passed to its parent
                // stays identical. Test the CURRENT position: a preceding
                // placement in this batch might already have moved it.
                const previous = entries.get(key);
                if (previous && previous.value === value && previous.previous === after) continue;
                changed = true;
                remove(key);
                const next = after === null ? first : entries.get(after)!.next;
                if (after === null) first = key;
                else entries.get(after)!.next = key;
                if (next !== null) entries.get(next)!.previous = key;
                entries.set(key, { previous: after, next, value });
            }
            if (changed) cached = undefined;
            return changed;
        },
        read() {
            if (cached) return cached;
            const values: Value[] = [];
            for (let key = first; key !== null;) {
                const entry = entries.get(key)!;
                values.push(entry.value);
                key = entry.next;
            }
            return (cached = values);
        },
    };
}

/** One materialization per consumer, not per replica. Applying an empty
 * progress batch preserves the identity of the previous snapshot. */
export function queryMaterializer() {
    const roots = new Map<
        string,
        { read: () => unknown; apply?: (update: OrderedChanges<Value>) => boolean }
    >();
    let snapshot: Value | undefined;
    let last: (QueryProgress & { readonly data: Value }) | undefined;
    return {
        apply(batch: Pick<LiveQueryBatch, "reset" | "roots" | "revision">) {
            if (batch.reset) {
                roots.clear();
                snapshot = undefined;
            }
            for (const [name, root] of Object.entries(batch.roots)) {
                if (root.kind === "value") roots.set(name, { read: () => root.value });
                else {
                    const previous = roots.get(name);
                    const target = previous?.apply ? previous : list();
                    if (!target.apply!(root) && previous === target) continue;
                    roots.set(name, target);
                }
                snapshot = undefined;
            }
        },
        /** Advance a renderable snapshot. Return the same object on an empty
         * update unless the proof of progress changed. */
        update(batch: LiveQueryBatch): QueryProgress & { readonly data: Value } {
            this.apply(batch);
            const data = this.read();
            if (last && last.data === data && sameProgress(last, batch)) return last;
            const result: QueryProgress & { readonly data: Value } =
                batch.completeness === "prefix"
                    ? { data, completeness: batch.completeness, prefixLength: batch.prefixLength }
                    : { data, completeness: batch.completeness };
            last = result;
            return result;
        },
        read(): Value {
            return (snapshot ??= Object.fromEntries([...roots].map(([name, root]) => [name, root.read()])));
        },
    };
}

/** Observe data and its proof independently. A confirmation can change
 * progress without changing the identity of the materialized data. */
export const querySnapshots = <E, R>(changes: Stream.Stream<LiveQueryBatch, E, R>) =>
    Stream.suspend(() => {
        const state = queryMaterializer();
        return changes.pipe(
            Stream.map((batch) => state.update(batch)),
            Stream.changesWith((a, b) => a === b)
        );
    });

export const materializeQuery = <E, R>(changes: Stream.Stream<LiveQueryBatch, E, R>) =>
    querySnapshots(changes).pipe(
        Stream.map((result) => result.data),
        Stream.changesWith((a, b) => a === b)
    );
