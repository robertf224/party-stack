import { planTemporalQuery, type TemporalQueryPlan } from "@party-stack/ontology-spec/query/ir";
import { Clock, Effect } from "effect";
import { BackendError } from "../errors.js";
import { changedKeys, clockChanges, type DirtyKeys } from "./clock.js";
import { groupState } from "./groupState.js";
import { joinState } from "./joinState.js";
import { lowerIncremental } from "./plan.js";
import { selectChanges, type SelectionDelta } from "./selection.js";
import { queryState, type QueryState, type StateBinding } from "./state.js";
import type { QueryReader } from "../query.js";
import type { QueryReduction, QueryWrites } from "./committed.js";
import type { InputSource } from "./inputPlan.js";
import type { Entity } from "./queryInput.js";
import type { QueryDocument } from "@party-stack/ontology-spec";
import type { Key } from "@party-stack/ontology-storage";

export interface DurableResult<Row> {
    readonly rows: readonly Row[];
    readonly keys?: readonly string[];
    readonly next?: number;
    /** Commit in the transaction that records the consequences of this tick. */
    readonly commit: QueryState["commit"];
}

interface Selection<Row> extends StateBinding {
    readonly project: (value: Record<string, unknown>) => readonly Row[];
    /** An existence-only wait advances on its first non-empty result. */
    readonly identify?: (row: Row) => string;
    readonly due?: readonly string[];
}
const invalid = () =>
    new BackendError({
        kind: "InvalidResponse",
        operation: "query.maintenance",
        retryable: false,
        message: "Expected unique nonempty result keys.",
    });

/** A physical result can change its delivery key. Remove all old bindings
 * before adding new ones, including swaps in one transaction. Rehydrate a
 * retry from its source identity, never from a saved action body. */
const selectKeys = Effect.fnUntraced(function* <Row>(
    state: QueryState,
    options: Selection<Row>,
    name: string,
    delta: SelectionDelta,
    next?: number
): Effect.fn.Return<DurableResult<Row>, BackendError> {
    const { project, identify } = options;
    const rows = project({ [name]: delta.rows.map((row) => row.value) });
    if (!identify) return { rows, next, commit: state.commit };
    if (rows.length !== delta.rows.length) return yield* invalid();
    const forward = state.slot<string>("delivery");
    const reverse = state.slot<Key>("result");
    const prior = yield* forward.get([...delta.removed, ...delta.rows.map((row) => row.key)]);
    const dirty = new Set(options.due);
    for (const [key, id] of prior) {
        dirty.add(id);
        forward.remove(key);
        reverse.remove(id);
    }
    const ids = rows.map(identify);
    const existing = yield* reverse.get(ids);
    const seen = new Set<string>();
    for (const [i, id] of ids.entries()) {
        const other = existing.get(id);
        if (!id || typeof id !== "string" || seen.has(id) || (other !== undefined && !prior.has(other)))
            return yield* invalid();
        const key = delta.rows[i]!.key;
        seen.add(id);
        dirty.add(id);
        forward.put(key, id);
        reverse.put(id, key);
    }
    return { rows, keys: state.first ? undefined : [...dirty], next, commit: state.commit };
});

// One snapshot fence for subscriptions, workflow waits and resident
// views. Consumers choose only how to deliver the operator's keyed changes.
export const beginMaintenance = Effect.fnUntraced(function* (
    source: InputSource,
    document: QueryDocument,
    temporal: TemporalQueryPlan | undefined,
    inputs: Record<string, unknown> | undefined,
    options: StateBinding,
    reader: QueryReader,
    writes: QueryWrites | null
) {
    const at = yield* Clock.currentTimeMillis;
    const current = temporal?.snapshot(at) ?? document;
    const plan = yield* lowerIncremental(source, current, { readFrom: "local", inputs });
    if (!plan) return;
    // Packed group membership supersedes the per-input records.
    // Read the source once when a checkpoint uses the older format.
    const binding =
        plan.kind === "groups"
            ? { ...options, contract: JSON.stringify(["groups", 2, options.contract]) }
            : options;
    const state = yield* queryState(binding, writes === null, at);
    const dirty: DirtyKeys = new Map();
    if (!state.first) for (const write of writes ?? []) changedKeys(dirty, write.objectType).add(write.key);
    const time = temporal
        ? yield* clockChanges(source, inputs, reader, temporal, state.previous, at, dirty)
        : undefined;
    if (temporal && !time) return;
    return { state, plan, dirty, next: time?.next };
});

/** The same compiled predicates, authorization impact, projection and
 * window semantics as a live plan. A durable sink consumes an unordered
 * set of changed keys and owns the commit, so it needs no resident tree. */
export function durableSelection<Row>(
    document: QueryDocument,
    inputs: Record<string, unknown> | undefined,
    options: Selection<Row>
) {
    const temporal = planTemporalQuery(document);
    return (source: InputSource): QueryReduction<DurableResult<Row>> =>
        Effect.fnUntraced(function* (reader, writes) {
            const tick = yield* beginMaintenance(source, document, temporal, inputs, options, reader, writes);
            if (!tick) return;
            const { state, plan, dirty, next } = tick;
            if (
                plan.kind === "groups" &&
                (plan.groups.length !== 1 || plan.groups[0]!.cardinality !== "many")
            )
                return;
            const retry = yield* state.slot<Key>("result").get(options.due ?? []);
            if (plan.kind === "correlation") {
                const { relation } = plan;
                const result = yield* joinState(state, reader, relation, dirty, [...retry.values()]);
                return yield* selectKeys(state, options, relation.name, result, next);
            }
            if (plan.kind === "groups") {
                const group = plan.groups[0]!;
                const result = yield* groupState(state, reader, group, dirty, [...retry.values()]);
                return yield* selectKeys(state, options, group.name, result, next);
            }
            const flat = plan;
            const keys = changedKeys(dirty, flat.request.scan.objectType);
            for (const key of retry.values()) keys.add(key);
            const result = yield* selectChanges(reader, state, flat.request.scan, [...keys], "window");
            const rows = result.rows.map(({ key, value }) => ({ key, value: flat.project(value) as Entity }));
            return yield* selectKeys(state, options, flat.name, { rows, removed: result.removed }, next);
        });
}
