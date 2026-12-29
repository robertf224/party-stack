import {
    durableView,
    forgetQueryState,
    type LiveQueryBatch,
    type QueryReader,
    type QueryWrites,
} from "@party-stack/ontology-backend/query";
import { cursorOf, evaluateQuery, type Key, type Query, type Row } from "@party-stack/ontology-storage";
import { digestBytesSync } from "@party-stack/ontology-storage/blobs";
import { getVisibleMany, loadVisible, type Overlay } from "@party-stack/ontology-storage/overlay";
import { afterCursor, compileFilter, windowChanges } from "@party-stack/ontology-storage/query";
import {
    Table,
    type ReadTransaction,
    type TablesService,
    type Transaction,
} from "@party-stack/ontology-storage/tables";
import { Effect } from "effect";
import type { ReplicaRowsBatch, VisibleCommit } from "./visible.js";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";

type Value = Record<string, unknown>;
export interface ReplicaHead {
    readonly sourceId: string;
    readonly revision: number;
    readonly visibleRevision?: number;
    /** Stop writing history after the last recoverable view has expired. */
    readonly trackThrough?: number;
}

interface Position {
    readonly binding: string;
    readonly revision: number;
}
interface Checkpoint extends Position {
    readonly keys: readonly Key[];
}
interface Input {
    readonly revision: number;
    readonly touched: readonly (readonly [string, Key])[];
}

// Both tables are bounded rings. A collision or an oversized input loses a
// cache hit, never a row. No slot is an identity. Always compare the binding.
const retained = 128;
const slots = 64;
const maxKeys = 4096;
const codec = Table.make<unknown>({ name: "query-binding" });
const encoder = new TextEncoder();
const fingerprint = (value: unknown) => digestBytesSync(encoder.encode(codec.encode(value)));

export function queryCache(tables: TablesService, name: (part: string) => string, head: Table<ReplicaHead>) {
    const checkpoints = Table.make<Checkpoint>({ name: name("query-membership-v1") });
    const history = Table.make<Input>({ name: name("query-input-v1") });

    // A fixed number of replaceable operator slots per replica, each fenced by
    // its entire input identity, including schema, source generation and user.
    const operators = Table.make<Position>({ name: name("query-operators-v1") });
    const address = (slot: Key) => name("query-operators:" + slot);
    const retire = Effect.fnUntraced(function* (tx: Transaction, through?: number) {
        for (const row of yield* tx.query(operators)) {
            if (through !== undefined && row.value.revision >= through) continue;
            yield* forgetQueryState(tables, address(row.key));
            yield* tx.delete(operators, row.key);
        }
    });
    const replay = Effect.fnUntraced(function* (
        tx: ReadTransaction,
        saved: Position | undefined,
        binding: string,
        revision: number
    ) {
        if (
            !saved ||
            saved.binding !== binding ||
            saved.revision > revision ||
            revision - saved.revision > retained
        )
            return;
        const positions = Array.from({ length: revision - saved.revision }, (_, i) => saved.revision + i + 1);
        if (!positions.length) return [];
        const inputs = yield* tx.getMany(
            history,
            positions.map((n) => n % retained)
        );
        const found = new Map(inputs.map((entry) => [entry.value.revision, entry.value]));
        const result: Input[] = [];
        for (const position of positions) {
            const input = found.get(position);
            if (!input) return;
            result.push(input);
        }
        return result;
    });
    const retain = Effect.fnUntraced(function* (tx: Transaction, current: ReplicaHead, revision: number) {
        const trackThrough = revision + retained;
        if ((current.trackThrough ?? 0) < trackThrough)
            yield* tx.put(head, "head", { ...current, trackThrough });
    });

    /** Run INSIDE the transaction that advances visibleRevision. Recording only
     * identities means replay never reintroduces revoked values, secret inputs,
     * or stale attachment data. Several changes to one key may be coalesced. */
    const record = Effect.fnUntraced(function* (
        tx: Transaction,
        previous: ReplicaHead | undefined,
        revision: number,
        delta: Pick<VisibleCommit, "changes" | "reset">
    ) {
        const until = previous?.trackThrough;
        if (until === undefined || revision === previous?.visibleRevision) return until;
        const input: Input = {
            revision,
            touched: delta.changes.map(({ objectType, key }) => [objectType, key]),
        };
        if (delta.reset || revision > until || encoder.encode(history.encode(input)).length > 32 * 1024) {
            yield* retire(tx);
            yield* tx.clear(history);
            yield* tx.clear(checkpoints);
            return undefined;
        }
        if (revision % retained === 0) yield* retire(tx, revision - retained);
        yield* tx.put(history, revision % retained, input);
        return until;
    });

    /** A binding is local to the storage owner, source, definition, context,
     * compiled predicate and order. Projections can share this input. */
    const open = (identity: string, objectType: string, query: Query = {}, sourceId: string) => {
        const binding = fingerprint([identity, objectType, query]);
        const slot = parseInt(binding.slice(0, 8), 16) % slots;
        let lastSaved: number | undefined;
        let keys: Set<Key> | undefined;
        const restore = Effect.fnUntraced(function* (
            tx: ReadTransaction,
            view: Overlay<Value>,
            revision: number
        ) {
            const saved = yield* tx.get(checkpoints, slot);
            const edits = yield* replay(tx, saved, binding, revision);
            if (!saved || !edits) return;
            const changed = new Set<Key>();
            for (const input of edits) {
                for (const [type, key] of input.touched) if (type === objectType) changed.add(key);
                if (changed.size > maxKeys) return;
            }
            const untouched = saved.keys.filter((key) => !changed.has(key));
            const values = yield* getVisibleMany(tx, view, [...untouched, ...changed]);
            const stable: Row<Value>[] = [];
            for (const key of untouched) {
                const value = values.get(key);
                if (!value) return; // an eviction or storage reset requires fresh membership
                stable.push({ key, value });
            }
            const edited = [...changed].map((key) => ({ key, value: values.get(key) }));
            const order = { orderBy: query.orderBy };
            let rows: Row<Value>[];
            if (query.limit !== undefined && saved.keys.length === query.limit && edited.length) {
                // Everything through the *last unchanged* member was observed.
                // That remains true when the old last row moved or was deleted.
                // New rows can fill holes. Seek just the remaining deficit.
                if (!stable.length) return;
                const sorted = evaluateQuery(stable, order);
                const window = windowChanges<Value>(query);
                window.start(sorted);
                const step = window.update(edited, cursorOf(sorted.at(-1)!, query));
                const extra = step.refill ? yield* loadVisible(tx, view, step.refill) : [];
                const delta = step.finish(extra);
                const removed = new Set(delta.removed);
                rows = evaluateQuery(
                    [...stable.filter((row) => !removed.has(row.key)), ...delta.rows],
                    order
                );
            } else {
                // The previous view held all matches. Re-evaluate only touched
                // keys. Re-read stable members by identity for this consumer.
                const matches = compileFilter(query.where);
                for (const { key, value } of edited)
                    if (value !== undefined && matches(value) && afterCursor({ key, value }, query))
                        stable.push({ key, value });
                rows = evaluateQuery(stable, { ...order, limit: query.limit });
            }
            lastSaved = saved.revision;
            return rows;
        });

        // Save membership and the exact input position together. While a view
        // is hot, the short log covers changes between periodic checkpoints.
        // A delayed writer cannot overwrite a newer checkpoint or bind the
        // rows from a retired source to its successor.
        const advance = Effect.fnUntraced(function* (batch: ReplicaRowsBatch) {
            if (batch.reset)
                keys = batch.rows.length > maxKeys ? undefined : new Set(batch.rows.map((row) => row.key));
            else if (keys) {
                for (const key of batch.removed) keys.delete(key);
                for (const row of batch.rows) keys.add(row.key);
                if (keys.size > maxKeys) keys = undefined;
            }
            if (!keys || (lastSaved !== undefined && batch.revision - lastSaved < retained / 2)) return;
            const next: Checkpoint = { revision: batch.revision, binding, keys: [...keys] };
            if (encoder.encode(checkpoints.encode(next)).length > 64 * 1024) {
                keys = undefined;
                return;
            }
            const saved = yield* tables.transaction((tx) =>
                Effect.gen(function* () {
                    const current = yield* tx.get(head, "head");
                    if (
                        !current ||
                        current.sourceId !== sourceId ||
                        (current.visibleRevision ?? 0) !== batch.revision
                    )
                        return false;
                    yield* tx.put(checkpoints, slot, next);
                    yield* retain(tx, current, batch.revision);
                    return true;
                })
            );
            if (saved) lastSaved = batch.revision;
        });
        return { restore, advance };
    };
    /** Commit operator state and the exact visible input cursor together. No
     * proxy or upstream reads are possible in this storage transaction. Cache
     * writes use the raw owner and never advance a visible revision. */
    function operator<E>(
        identity: string,
        sourceId: string,
        source: { ir: OntologyIR; context?: Record<string, unknown> },
        document: QueryDocument,
        inputs: Record<string, unknown> | undefined,
        reader: (tx: ReadTransaction) => QueryReader,
        admit: Effect.Effect<void, E>
    ) {
        const binding = fingerprint([identity, document, inputs]);
        const slot = parseInt(binding.slice(0, 8), 16) % 8;
        const maintain = durableView(source, document, inputs, {
            tables,
            scope: address(slot),
            contract: binding,
        });
        return tables.transaction((tx) =>
            Effect.gen(function* () {
                yield* admit;
                const current = yield* tx.get(head, "head", { forUpdate: true });
                if (!current || current.sourceId !== sourceId) return;
                const revision = current.visibleRevision ?? 0;
                const saved = yield* tx.get(operators, slot);
                const history = yield* replay(tx, saved, binding, revision);
                const writes: QueryWrites | null = history
                    ? history.flatMap((input) =>
                          input.touched.map(([objectType, key]) => ({ objectType, key }))
                      )
                    : null;
                const tick = yield* maintain(reader(tx), writes);
                if (!tick) return;
                yield* tick.commit;
                yield* tx.put(operators, slot, { binding, revision });
                yield* retain(tx, current, revision);
                return { batch: { ...tick.batch, revision }, next: tick.next };
            })
        );
    }
    // Result coverage is deliberately separate from scan membership. A
    // confirmed group can be shown offline, but cannot supply a single key
    // for an object query. Never store a local sequence as a provider cursor.
    type SavedAnswer = { binding: string; roots: LiveQueryBatch["roots"] };
    const answers = Table.make<SavedAnswer>({ name: name("query-answer-v1") });
    const result = (owner: string, key: string, sourceId: string) => {
        const binding = fingerprint([owner, key]);
        const slot = parseInt(binding.slice(0, 8), 16) % 16;
        const read = tables.read((tx) =>
            Effect.gen(function* () {
                if ((yield* tx.get(head, "head"))?.sourceId !== sourceId) return;
                const record = yield* tx.get(answers, slot);
                if (record?.binding === binding) return record.roots;
            })
        );
        const write = (roots: SavedAnswer["roots"] | undefined, current: () => boolean) =>
            tables.transaction((tx) =>
                Effect.gen(function* () {
                    if (
                        (yield* tx.get(head, "head", { forUpdate: true }))?.sourceId !== sourceId ||
                        !current()
                    )
                        return;
                    const value = roots && { binding, roots };
                    if (value && encoder.encode(answers.encode(value)).length <= 64 * 1024) {
                        yield* tx.put(answers, slot, value);
                    } else if ((yield* tx.get(answers, slot))?.binding === binding) {
                        // A refused, incomplete, or oversized answer must also
                        // supersede an older result that did fit this slot.
                        yield* tx.delete(answers, slot);
                    }
                })
            );
        return { read, write };
    };
    return { record, open, operator, result };
}
export const queryBinding = (identity: unknown) => fingerprint(identity);
