import {
    and,
    cursorOf,
    eq,
    inArray,
    type Key,
    type Field,
    type Scalar,
    type Query,
    type Cursor,
} from "@party-stack/ontology-storage";
import {
    compareCursors,
    correlationBatchSize,
    orderedPages,
    readField,
    scalarKey,
    type OrderedPage,
} from "@party-stack/ontology-storage/query";
import { Effect, Order } from "effect";
import { readKeys } from "./selection.js";
import { selectChanges } from "./selection.js";
import type { QueryReader } from "../query.js";
import type { Entity, SourceRow } from "./queryInput.js";
import type { QueryState } from "./state.js";

export interface Link {
    objectType: string;
    filter?: Query;
    parent?: Field;
    foreign: Field;
    include?: {
        name: string;
        project: (row: Entity) => Entity;
        many: boolean;
    };
    negative?: boolean;
}

interface Partition {
    value: Scalar;
    /** Number of retained parents, independent of how many are on a page. */
    owners: number;
    count: number;
    order?: OrderedPage<Cursor>;
}
interface Contribution {
    group: string;
    cursor?: Cursor;
}
interface Change {
    value: Scalar;
    owners: number;
    deleted: Map<Key, Contribution>;
    added: Map<Key, Contribution>;
}
export interface Parent {
    cursor: Cursor;
    joins: Scalar[];
    visible: boolean;
}

/** Materialize equality partitions only while a parent uses the join key.
 * Store identities and order keys. Child payloads are read through the
 * current principal only for outputs we will actually deliver. */
export const partitions = Effect.fnUntraced(function* (
    reader: QueryReader,
    state: QueryState,
    link: Link,
    ordinal: number,
    before: ReadonlyMap<Key, Parent>,
    after: ReadonlyMap<Key, Parent>,
    writes: readonly Key[],
    invalidate: Set<Key>
) {
    const { parent, foreign, objectType, include, filter = {} } = link;
    const { offset = 0, limit, ...scan } = filter;
    const groups = state.slot<Partition>("partition" + ordinal);
    const children = state.slot<Contribution>("child" + ordinal);
    const owners = state.slot<true>("parent" + ordinal);
    const pages = state.slot<OrderedPage<Cursor>>("children" + ordinal);
    const order = Order.make<Cursor>((a, b) => Order.Number(compareCursors(a, b, filter), 0));
    const changes = new Map<string, Change>();
    function edit(id: string, value: Scalar) {
        let entry = changes.get(id);
        if (!entry) changes.set(id, (entry = { value, owners: 0, deleted: new Map(), added: new Map() }));
        return entry;
    }
    for (const [key, row] of before) {
        const value = row.joins[ordinal];
        const id = scalarKey(value);
        edit(id, value).owners--;
        if (parent) owners.remove(key);
    }
    for (const [key, row] of after) {
        const value = row.joins[ordinal];
        const id = scalarKey(value);
        edit(id, value).owners++;
        if (parent) owners.put(key, true, id);
    }
    const insert = (row: SourceRow, initial = false) => {
        const value = readField(row.value, foreign) as Scalar;
        const group = scalarKey(value);
        const update = initial ? changes.get(group) : edit(group, value);
        if (!update) return;
        update.added.set(row.key, { group, cursor: include ? cursorOf(row, filter) : undefined });
    };
    if (writes.length && !state.first) {
        const old = yield* children.get(writes);
        for (const [key, child] of old) edit(child.group, undefined).deleted.set(key, child);
        const delta = yield* selectChanges(
            reader,
            state,
            { objectType, query: scan },
            writes,
            "childInput" + ordinal
        );
        for (const row of delta.rows) insert(row);
    }
    const prior = yield* groups.get([...changes.keys()]);
    const fresh: Scalar[] = [];
    for (const [group, change] of changes) {
        if (!prior.has(group) && change.owners > 0) fresh.push(change.value);
    }
    // Batch *new* partitions, without disturbing existing ones. Per-parent
    // limits apply to the ordered collection, never to this combined scan.
    for (let start = 0; start < fresh.length; start += correlationBatchSize) {
        const values = fresh.slice(start, start + correlationBatchSize);
        const selected = values.length === 1 ? eq(foreign, values[0]) : inArray(foreign, values);
        const where = scan.where ? and(selected, scan.where) : selected;
        for (const row of yield* reader.loadSubset(objectType, { ...scan, where })) insert(row, true);
    }
    const next = new Map<string, Partition>();
    // Retire all old identities first. A child can move from a retiring
    // partition to a newly populated one in the very same commit.
    for (const [id, change] of changes) {
        const old = prior.get(id);
        if (!old) continue;
        if (!old.owners) throw new Error("Invalid persisted partition");
        if (old.owners + change.owners === 0) {
            groups.remove(id);
            for (const row of yield* children.scan(id)) children.remove(row.key);
            if (old.order?.kind === "branch") for (const row of yield* pages.scan(id)) pages.remove(row.key);
        } else for (const key of change.deleted.keys()) children.remove(key);
    }
    for (const [id, change] of changes) {
        const old = prior.get(id);
        const refs = (old?.owners ?? 0) + change.owners;
        if (!refs) continue;
        const deleted = old ? [...change.deleted.values()] : [];
        const added = [...change.added.values()];
        const count = (old?.count ?? 0) + added.length - deleted.length;
        let root = old?.order;
        for (const [key, value] of change.added) children.put(key, value, id);
        if (include && (deleted.length || added.length)) {
            const tree = orderedPages(root, order, {
                ...pages,
                put: (key, value) => pages.put(key, value, id),
            });
            yield* tree.edit(
                deleted.map((v) => v.cursor!),
                added.map((v) => v.cursor!)
            );
            root = tree.finish();
        }
        const partition = { owners: refs, count, order: root, value: old ? old.value : change.value };
        groups.put(id, partition);
        next.set(id, partition);
        if (!old || !(include ? deleted.length || added.length : old.count > offset !== count > offset))
            continue;
        if (parent) {
            for (const row of yield* owners.scan(id)) invalidate.add(row.key);
        } else {
            // The parent key is the primary key. The deleted record carries
            // its prior group even when no new value supplied the join key.
            const value = old.value;
            if (typeof value === "string" || typeof value === "number") invalidate.add(value);
        }
    }
    const token = (p: Parent) => scalarKey(p.joins[ordinal]);
    const load = Effect.fnUntraced(function* (parents: readonly Parent[]) {
        const ids = new Set(parents.map(token));
        const snapshot = yield* groups.get([...ids].filter((id) => !next.has(id)));
        for (const id of ids) {
            const entry = snapshot.get(id);
            if (entry) next.set(id, entry);
        }
        return ids;
    });
    const matches = (p: Parent) => (next.get(token(p))?.count ?? 0) > offset !== !!link.negative;
    const project = Effect.fnUntraced(function* (parents: readonly Parent[]) {
        if (!include) return;
        const parts = yield* load(parents);
        const lists = new Map<string, Key[]>();
        const keys = new Set<Key>();
        for (const id of parts) {
            const group = next.get(id)!;
            const tree = orderedPages(group.order, order, { ...pages, get: pages.current });
            const entries = yield* tree.slice(offset, limit === undefined ? tree.size : offset + limit);
            lists.set(
                id,
                entries.map((entry) => entry.key)
            );
            for (const entry of entries) keys.add(entry.key);
        }
        const fresh = yield* readKeys(reader, objectType, [...keys]);
        const byId = new Map(fresh.map((row) => [row.key, include.project(row.value)]));
        const results = new Map<string, unknown>();
        for (const [id, ids] of lists) {
            const values = ids.map((key) => byId.get(key));
            results.set(id, include.many ? values : values[0]);
        }
        return (output: Entity, p: Parent) => {
            output[include.name] = results.get(token(p));
        };
    });
    return { load, matches, project };
});
