import { planTemporalQuery } from "@party-stack/ontology-spec/query/ir";
import { windowChanges } from "@party-stack/ontology-storage/query";
import { Table } from "@party-stack/ontology-storage/tables";
import { Clock, Effect, Stream } from "effect";
import { waitForQueryBoundary } from "../queryClock.js";
import { complete } from "../queryProgress.js";
import { changedKeys, clockChanges, type DirtyKeys } from "./clock.js";
import { lowerIncremental, rootScans, startIncremental } from "./plan.js";
import { QueryInput, type Entity, type Roots, type SourceRow } from "./queryInput.js";
import { readKeys, readMembership } from "./selection.js";
import type { BackendError } from "../errors.js";
import type { QueryReader } from "../query.js";
import type { LiveQueryBatch } from "../queryChanges.js";
import type { CompiledSubset } from "../subset.js";
import type { BoundedInput, InputSource } from "./inputPlan.js";
import type { QueryDocument } from "@party-stack/ontology-spec";
import type { Key } from "@party-stack/ontology-storage";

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

function inputWindow({ objectType, query = {} }: CompiledSubset, retain?: readonly string[]) {
    const state = new QueryInput(query, retain);
    if (retain) {
        let first = true;
        let scan: CompiledSubset = { objectType, query };
        const read = Effect.fnUntraced(function* (reader: QueryReader, changes: readonly Key[]) {
            const delta = yield* readMembership(reader, scan, first, changes, retain);
            state.apply({ reset: first, ...delta });
            first = false;
            return state;
        });
        return {
            state,
            read,
            rebind: (where: typeof query.where) => {
                scan = { objectType, query: { where } };
            },
        };
    }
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
    return { read, state, rebind: window.rebind };
}

/** The reader supplies one committed snapshot for every input of a tick.
 * A reset (including a lost frontier, new principal, or failed read) starts
 * a fresh plan. No rows or speculative state cross a reader boundary. */
export function committedQuery(
    source: InputSource,
    document: QueryDocument,
    inputs?: Record<string, unknown>
) {
    const settings = { readFrom: "local" as const, inputs };
    const temporal = planTemporalQuery(document);
    let previous: number | undefined;
    let plan: ReturnType<typeof startIncremental> | undefined;
    let rootsAt: ReturnType<typeof rootScans> | undefined;
    let opened = new Map<string, ReturnType<typeof inputWindow>>();
    const reset = () => {
        plan = undefined;
        previous = undefined;
        rootsAt = undefined;
        opened.clear();
    };
    return (
        reader: QueryReader,
        writes: QueryWrites | null
    ): Effect.Effect<MaintainedTick | undefined, BackendError> =>
        Effect.gen(function* () {
            const at = temporal ? yield* Clock.currentTimeMillis : 0;
            if (writes === null || (previous !== undefined && previous > at)) reset();
            const first = !plan;
            if (!plan || (temporal && at !== previous)) {
                const bound = yield* lowerIncremental(source, temporal?.snapshot(at) ?? document, settings);
                if (!bound) return;
                plan ??= startIncremental(bound, settings);
                if (temporal) rootsAt = rootScans(bound);
            }
            const current = plan;
            const pending: DirtyKeys = new Map();
            for (const { objectType, key } of writes ?? []) changedKeys(pending, objectType).add(key);
            const time = temporal
                ? yield* clockChanges(source, inputs, reader, temporal, previous, at, pending)
                : undefined;
            if (temporal && !time) return;
            const retained = new Map<string, ReturnType<typeof inputWindow>>();
            const loading = new Map<string, Effect.Effect<QueryInput, BackendError>>();
            const read = Effect.fnUntraced(function* (request: BoundedInput, root?: string) {
                // Two roots that happen to agree at one instant can diverge
                // at the next. Children still share identical physical scans.
                const bound = root === undefined ? undefined : rootsAt?.get(root);
                const scan = bound ?? request.scan;
                const id = bound ? "root:" + root : scans.encode(scan);
                const prior = loading.get(id);
                if (prior) return yield* prior;
                const input = opened.get(id) ?? inputWindow(scan, request.retain);
                if (bound) input.rebind(scan.query?.where);
                const once = yield* Effect.cached(
                    input.read(reader, [...(pending.get(scan.objectType) ?? [])])
                );
                retained.set(id, input);
                loading.set(id, once);
                return yield* once;
            });
            let roots: Roots;
            if (current.kind === "flat") {
                const { name, state, request } = current;
                const input = yield* read(request, name);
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
            previous = at;
            return { batch: { ...complete, reset: first, roots }, next: time?.next };
        }).pipe(Effect.onError(() => Effect.sync(reset)));
}

interface MaintainedTick {
    readonly batch: LiveQueryBatch;
    readonly next?: number;
}

/** Backpressure applies to the timer as well as to writes. When the consumer
 * is ready for its next frame, an overdue deadline wakes immediately. The
 * reducer may decline a shape, handing the stream to the snapshot planner. */
export function maintainedResults(
    wait: Effect.Effect<unknown, BackendError>,
    read: Effect.Effect<MaintainedTick | undefined, BackendError>
) {
    return Stream.suspend(() => {
        let first = true;
        let boundary: number | undefined;
        return Stream.fromEffectRepeat(
            Effect.gen(function* () {
                if (!first) {
                    if (boundary === undefined) yield* wait;
                    else yield* Effect.raceFirst(wait, waitForQueryBoundary(boundary));
                }
                first = false;
                const result = yield* read;
                boundary = result?.next;
                return result?.batch;
            })
        ).pipe(
            Stream.takeWhile((batch) => batch !== undefined),
            Stream.filter((batch) => batch.reset || Object.keys(batch.roots).length > 0)
        );
    });
}
