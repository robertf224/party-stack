import { field, inArray, type Key } from "@party-stack/ontology-storage";
import { windowChanges } from "@party-stack/ontology-storage/query";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect } from "effect";
import { complete } from "../queryProgress.js";
import { planIncremental } from "./plan.js";
import { QueryInput, type Entity, type Roots, type SourceRow } from "./queryInput.js";
import type { BackendError } from "../errors.js";
import type { QueryReader } from "../query.js";
import type { LiveQueryBatch } from "../queryChanges.js";
import type { CompiledSubset } from "../subset.js";
import type { BoundedInput, InputSource } from "./inputPlan.js";
import type { QueryDocument } from "@party-stack/ontology-spec";

/** A writer discloses only identities. Values always come from the consumer's
 * own snapshot, including when refilling a ranked window. */
export type QueryWrites = readonly { readonly objectType: string; readonly key: Key }[];
export const mergeWrites = (a: QueryWrites | null | undefined, b: QueryWrites | null | undefined) => {
    if (a === null || b === null) return null;
    if (!a && !b) return;
    if ((a?.length ?? 0) + (b?.length ?? 0) > 512) return null;
    const merged = new Map<string, QueryWrites[number]>();
    let bytes = 0;
    for (const change of [...(a ?? []), ...(b ?? [])]) {
        const id = JSON.stringify([change.objectType, change.key]);
        if (!merged.has(id)) bytes += id.length;
        if (bytes > 16384) return null;
        merged.set(id, change);
    }
    return [...merged.values()];
};

/** Bind a plan to a snapshot and to the policy's own change proof. Both
 * live streams and durable consumers go through the same authorization. */
export type QueryReduction<A> = (
    reader: QueryReader,
    changes: QueryWrites | null
) => Effect.Effect<A | undefined, BackendError>;
export type QueryMaintenance = <A>(
    document: QueryDocument,
    compile: (source: InputSource) => QueryReduction<A>
) => (changes: Effect.Effect<QueryWrites | null, BackendError>) => Effect.Effect<A | undefined, BackendError>;

const scans = Table.make<CompiledSubset>({ name: "maintained-scan" });

/** Dirty keys carry no row contents. Always load from the receiving
 * reader, including after a policy change or waking a cold instance. */
export function readKeys(reader: QueryReader, objectType: string, keys: readonly Key[]) {
    const pk = reader.ir.objectTypes.find((t) => t.name === objectType)!.primaryKey;
    return keys.length
        ? reader.loadSubset(objectType, { where: inArray(field(pk), [...keys]) })
        : Effect.succeed<SourceRow[]>([]);
}

function inputWindow({ objectType, query = {} }: CompiledSubset) {
    const state = new QueryInput(query);
    const window = windowChanges<Entity>(query);
    let started = false;
    const read = Effect.fnUntraced(function* (reader: QueryReader, changes: readonly Key[]) {
        if (!started) {
            const rows = window.start(yield* reader.loadSubset(objectType, window.scan));
            state.apply({ reset: true, rows, removed: [] });
            started = true;
        } else if (changes.length) {
            const rows = yield* readKeys(reader, objectType, changes);
            const byId = new Map(rows.map((row) => [row.key, row]));
            const delta = window.update(changes.map((key) => byId.get(key) ?? { key }));
            const extra = delta.refill ? yield* reader.loadSubset(objectType, delta.refill) : [];
            state.apply({ reset: false, ...delta.finish(extra) });
        }
        return state;
    });
    return { read, state };
}

/** The reader supplies one committed snapshot for every input of a tick.
 * A reset (including a lost frontier, new principal, or failed read) starts
 * a fresh plan. No rows or speculative state cross a reader boundary. */
export function committedQuery(
    source: InputSource,
    document: QueryDocument,
    inputs?: Record<string, unknown>
) {
    const compile = planIncremental(source, document, { readFrom: "local", inputs });
    type Plan = Effect.Success<typeof compile>;
    let plan: Plan;
    let opened = new Map<string, ReturnType<typeof inputWindow>>();
    const reset = () => {
        plan = undefined;
        opened.clear();
    };
    return (
        reader: QueryReader,
        writes: QueryWrites | null
    ): Effect.Effect<LiveQueryBatch | undefined, BackendError> =>
        Effect.gen(function* () {
            if (writes === null) reset();
            const first = !plan;
            const current = (plan ??= yield* compile);
            if (!current) return;
            const pending = new Map<string, Key[]>();
            for (const { objectType, key } of writes ?? []) {
                const keys = pending.get(objectType) ?? [];
                keys.push(key);
                pending.set(objectType, keys);
            }
            const retained = new Map<string, ReturnType<typeof inputWindow>>();
            const loading = new Map<string, Effect.Effect<QueryInput, BackendError>>();
            const read = Effect.fnUntraced(function* ({ scan }: BoundedInput) {
                const id = scans.encode(scan);
                const prior = loading.get(id);
                if (prior) return yield* prior;
                const input = opened.get(id) ?? inputWindow(scan);
                const once = yield* Effect.cached(input.read(reader, pending.get(scan.objectType) ?? []));
                retained.set(id, input);
                loading.set(id, once);
                return yield* once;
            });
            let roots: Roots;
            if (current.kind === "flat") {
                const { name, state, request } = current;
                const input = yield* read(request);
                const rows: SourceRow[] = [],
                    removed: Key[] = [];
                if (!first)
                    for (const key of input.before.keys()) {
                        const row = input.current.get(key);
                        if (row) rows.push(row);
                        else removed.push(key);
                    }
                const delta = first ? state.start(input.snapshot()) : state.update(rows, removed);
                roots =
                    first || delta.rows.length || delta.removed.length
                        ? { [name]: { kind: "rows", ...delta } }
                        : {};
            } else roots = (yield* current.evaluate(read))();
            for (const { state } of retained.values()) state.before.clear();
            opened = retained;
            return { ...complete, reset: first, roots };
        }).pipe(Effect.onError(() => Effect.sync(reset)));
}
