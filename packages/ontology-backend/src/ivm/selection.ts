import { field, inArray, type Cursor, type Key, type Query } from "@party-stack/ontology-storage";
import {
    afterCursor,
    compareCursors,
    compileFilter,
    windowChanges,
} from "@party-stack/ontology-storage/query";
import { Effect } from "effect";
import { requiredFields } from "../readFields.js";
import type { QueryReader } from "../query.js";
import type { CompiledSubset } from "../subset.js";
import type { Entity, SourceRow } from "./queryInput.js";
import type { QueryState } from "./state.js";

export interface SelectionDelta {
    readonly rows: readonly SourceRow[];
    readonly removed: readonly Key[];
}

/** Dirty keys carry no row contents. Always load from the receiving
 * reader, including after a policy change or waking a cold instance. */
export function readKeys(
    reader: QueryReader,
    objectType: string,
    keys: readonly Key[],
    columns?: readonly string[]
) {
    const pk = reader.ir.objectTypes.find((t) => t.name === objectType)!.primaryKey;
    return keys.length
        ? reader.loadSubset(objectType, { where: inArray(field(pk), [...keys]) }, columns)
        : Effect.succeed<SourceRow[]>([]);
}

export const selectChanges = Effect.fnUntraced(function* (
    reader: QueryReader,
    state: QueryState,
    { objectType, query = {} }: CompiledSubset,
    keys: readonly Key[],
    slot: string
) {
    if (query.limit !== undefined || query.offset)
        return yield* ranked(reader, state, objectType, query, keys, slot);
    return yield* readMembership(reader, { objectType, query }, state.first, keys);
});

/** Membership has no delivery order. An unbounded scan needs no sort
 * index or copy of a document. Missing, hidden and filtered keys all leave.
 * Resident and durable groups share this read and column projection. */
export const readMembership = Effect.fnUntraced(function* (
    reader: QueryReader,
    { objectType, query = {} }: CompiledSubset,
    first: boolean,
    keys: readonly Key[],
    retain?: readonly string[]
) {
    if (!first && !keys.length) return { rows: [], removed: [] };
    const select = retain && [
        ...new Set([
            reader.ir.objectTypes.find((t) => t.name === objectType)!.primaryKey,
            ...retain,
            ...requiredFields(query.where),
        ]),
    ];
    if (first) return { rows: yield* reader.loadSubset(objectType, query, select), removed: [] };
    const affected = new Set(keys);
    const matches = compileFilter(query.where);
    const rows = (yield* readKeys(reader, objectType, keys, select)).filter((row) => {
        if (!matches(row.value) || !afterCursor(row, query)) return false;
        affected.delete(row.key);
        return true;
    });
    return { rows, removed: [...affected] };
});

const ranked = Effect.fnUntraced(function* (
    reader: QueryReader,
    state: QueryState,
    objectType: string,
    query: Query,
    keys: readonly Key[],
    slot: string
) {
    const saved = state.slot<Cursor>(slot);
    const window = windowChanges<Entity | undefined>(query);
    if (state.first) {
        const raw = yield* reader.loadSubset(objectType, window.scan);
        const rows = window.start(raw);
        for (const { key } of raw) saved.put(key, window.position(key)!);
        return { rows: rows as readonly SourceRow[], removed: [] };
    }
    if (!keys.length) return { rows: [], removed: [] };
    const cursors = (yield* saved.scan()).map(({ value }) => value);
    cursors.sort((a, b) => compareCursors(a, b, window.scan));
    window.restore(cursors.map((cursor) => ({ cursor, value: { key: cursor.key, value: undefined } })));
    const found = new Map((yield* readKeys(reader, objectType, keys)).map((row) => [row.key, row]));
    const delta = window.update(keys.map((key) => found.get(key) ?? { key }));
    const extra = delta.refill ? yield* reader.loadSubset(objectType, delta.refill) : [];
    const { rows, removed } = delta.finish(extra);
    // A previously unseen edit may push an unchanged tail off the page.
    // Write only the changed cursors, including the hidden offset prefix.
    const previous = new Map(cursors.map((c) => [c.key, c]));
    for (const key of new Set([...previous.keys(), ...keys, ...extra.map((r) => r.key)])) {
        const current = window.position(key);
        if (current === previous.get(key)) continue;
        if (current) saved.put(key, current);
        else saved.remove(key);
    }
    const visible: SourceRow[] = [];
    const missing: Key[] = [];
    for (const { key, value } of rows) {
        if (value === undefined) missing.push(key);
        else visible.push({ key, value });
    }
    if (missing.length) visible.push(...(yield* readKeys(reader, objectType, missing)));
    return { rows: visible, removed };
});
