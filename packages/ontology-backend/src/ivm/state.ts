import { eq, field, type Key, type Row } from "@party-stack/ontology-storage";
import { Table, transactionMode, type TablesService } from "@party-stack/ontology-storage/tables";
import { Effect } from "effect";
import { BackendError, classifyBackendFailure } from "../errors.js";

interface Position {
    readonly contract: string;
    readonly generation: string;
    readonly at: number;
}

interface RecordValue {
    readonly scope: string;
    readonly bucket: string;
    readonly key: Key;
    readonly value: unknown;
}

// One set of physical tables regardless of the number of sleeping plans.
// The first index handles ownership and deletion, the second selective reads
// such as "this group's contributions" and "this join key's children".
const positions = Table.make<Position>({ name: "party-stack:ivm:positions" });
const records = Table.make<RecordValue>({ name: "party-stack:ivm:records" });
const scopeField = field("scope");
const bucketField = field("bucket");
const clear = (tables: TablesService, scope: string) =>
    Effect.gen(function* () {
        for (;;) {
            const rows = yield* tables.query(records, { where: eq(scopeField, scope), limit: 1024 });
            if (tables.deleteMany && rows.length)
                yield* tables.deleteMany(
                    records,
                    rows.map((row) => row.key)
                );
            else for (const row of rows) yield* tables.delete(records, row.key);
            if (rows.length < 1024) return;
        }
    });

export const forgetQueryState = (tables: TablesService, scope: string) =>
    Effect.gen(function* () {
        if (!(yield* tables.get(positions, scope, { forUpdate: true }))) return;
        yield* clear(tables, scope);
        yield* tables.delete(positions, scope);
    });

export interface StateBinding {
    /** Unique to this instance and consumer. Retire it with its owner. */
    readonly scope: string;
    /** Definition, principal, bound inputs and query. A mismatch reboots this plan. */
    readonly contract: string;
    readonly tables: TablesService;
}
const failure = (error: unknown) => classifyBackendFailure("query.state", error);

/** Reads are from the SAME snapshot as the input. Mutations are staged until
 * the consumer commits its delivery records or workflow continuation. Never
 * publish a cursor in memory. A rolled-back write needs no cache repairs. */
export const queryState = Effect.fnUntraced(function* (binding: StateBinding, reset: boolean, at: number) {
    const { scope, contract, tables } = binding;
    const previous = yield* tables.get(positions, scope).pipe(Effect.mapError(failure));
    const first = reset || !previous || previous.contract !== contract || previous.at > at;
    const pending = new Map<string, RecordValue | undefined>();
    function slot<A>(operator: string) {
        const id = (key: Key) => JSON.stringify([scope, operator, key]);
        const partition = (name: Key) => JSON.stringify([scope, operator, name]);
        // Most operators need the prior committed position. Downstream
        // operators can explicitly read the staged edits from this tick.
        const get = (keys: readonly Key[]) =>
            first || !keys.length
                ? Effect.succeed(new Map<Key, A>())
                : tables.getMany(records, keys.map(id)).pipe(
                      Effect.map((rows) => new Map(rows.map((r) => [r.value.key, r.value.value as A]))),
                      Effect.mapError(failure)
                  );
        const current = (keys: readonly Key[]) =>
            Effect.map(get(keys.filter((k) => !pending.has(id(k)))), (items) => {
                for (const key of keys) {
                    const change = pending.get(id(key));
                    if (change) items.set(key, change.value as A);
                }
                return items;
            });
        return {
            get,
            current,
            scan: (name: Key = "") =>
                first
                    ? Effect.succeed<readonly Row<A>[]>([])
                    : tables.query(records, { where: eq(bucketField, partition(name)) }).pipe(
                          Effect.map((rows) =>
                              rows.map((r) => ({ key: r.value.key, value: r.value.value as A }))
                          ),
                          Effect.mapError(failure)
                      ),
            put: (key: Key, value: A, bucket: Key = "") => {
                pending.set(id(key), { scope, bucket: partition(bucket), key, value });
            },
            remove: (key: Key) => {
                pending.set(id(key), undefined);
            },
        };
    }
    const generation = crypto.randomUUID();
    const save = Effect.gen(function* () {
        const check = yield* tables.get(positions, scope, { forUpdate: true });
        if (check?.generation !== previous?.generation)
            return yield* new BackendError({
                operation: "query.state",
                kind: "Unavailable",
                retryable: true,
                message: "The query advanced concurrently.",
            });
        if (!previous) {
            yield* tables.ensureIndex(records, { name: "scope", field: scopeField });
            yield* tables.ensureIndex(records, { name: "bucket", field: bucketField });
        } else if (first) yield* clear(tables, scope);
        const deleted: string[] = [];
        let inserted: Row<RecordValue>[] = [];
        for (const [key, value] of pending) {
            if (!value) deleted.push(key);
            else inserted.push({ key, value });
            if (inserted.length === 1024) {
                yield* tables.putMany(records, inserted);
                inserted = [];
            }
        }
        if (deleted.length && tables.deleteMany) yield* tables.deleteMany(records, deleted);
        else for (const key of deleted) yield* tables.delete(records, key);
        if (inserted.length) yield* tables.putMany(records, inserted);
        yield* tables.put(positions, scope, { contract, generation, at });
    });
    const commit = Effect.flatMap(transactionMode(tables), (mode) =>
        mode ? save : tables.withTransaction(save)
    );
    return {
        first,
        generation,
        priorGeneration: previous?.generation,
        previous: first ? undefined : previous.at,
        slot,
        commit,
    };
});
export type QueryState = Effect.Success<ReturnType<typeof queryState>>;
