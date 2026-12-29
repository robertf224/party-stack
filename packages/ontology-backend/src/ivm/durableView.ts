import { planTemporalQuery } from "@party-stack/ontology-spec/query/ir";
import { compareCursors, orderedChanges } from "@party-stack/ontology-storage/query";
import { Effect } from "effect";
import { local as localProgress } from "../queryProgress.js";
import { beginMaintenance } from "./durable.js";
import { groupState } from "./groupState.js";
import { joinState } from "./joinState.js";
import type { LiveQueryBatch, LiveQueryChange } from "../queryChanges.js";
import type { QueryReduction } from "./committed.js";
import type { InputSource } from "./inputPlan.js";
import type { Entity, SourceRow } from "./queryInput.js";
import type { StateBinding, QueryState } from "./state.js";
import type { QueryDocument } from "@party-stack/ontology-spec";
import type { Query, Cursor, Key } from "@party-stack/ontology-storage";

type Output = SourceRow & { cursor: Cursor };
interface ViewTick {
    readonly batch: LiveQueryBatch;
    readonly next?: number;
    readonly commit: QueryState["commit"];
}
const orderRows = (query: Query) =>
    orderedChanges<Output, Entity>(
        query,
        (row) => row.value.value,
        undefined,
        (row) => row.value.cursor
    );

/** Persist operators, never a second visible replica. On reopen render the
 * retained groups or parent keys against this revision. The output order
 * tree is private to the observer and only needs deltas until a generation
 * change. Flat scans already have a smaller membership-only checkpoint. */
export function durableView(
    source: InputSource,
    document: QueryDocument,
    inputs: Record<string, unknown> | undefined,
    binding: StateBinding
): QueryReduction<ViewTick> {
    const temporal = planTemporalQuery(document);
    let previous: string | undefined;
    const outputs = new Map<string, ReturnType<typeof orderRows>>();
    return Effect.fnUntraced(function* (reader, writes) {
        const tick = yield* beginMaintenance(source, document, temporal, inputs, binding, reader, writes);
        if (!tick || tick.plan.kind === "flat") return;
        const { state, plan, dirty, next } = tick;
        const reset = !previous || state.first || state.priorGeneration !== previous;
        if (reset) outputs.clear();
        const restore = reset && !state.first;
        const roots: Record<string, LiveQueryChange> = Object.create(null);
        const emit = (
            name: string,
            query: Query,
            result: { rows: Output[]; removed: Key[] },
            single = false
        ) => {
            const sorted = outputs.get(name) ?? orderRows(query);
            const rows = result.rows.map((row) => ({ key: row.key, value: row }));
            const delta = reset
                ? sorted.start(rows.sort((a, b) => compareCursors(a.value.cursor, b.value.cursor, query)))
                : sorted.update(rows, result.removed);
            if (reset || delta.rows.length || delta.removed.length)
                roots[name] = single
                    ? { kind: "value", value: delta.rows[0]?.value }
                    : { kind: "rows", ...delta };
            outputs.set(name, sorted);
        };
        if (plan.kind === "groups") {
            for (const [i, group] of plan.groups.entries()) {
                const part: QueryState = {
                    ...state,
                    slot: <A>(name: string) => state.slot<A>(i + ":" + name),
                };
                const result = yield* groupState(part, reader, group, dirty, [], restore);
                emit(group.name, { orderBy: group.orderBy }, result, group.cardinality === "one");
            }
        } else {
            const { relation } = plan;
            const result = yield* joinState(state, reader, relation, dirty, [], restore);
            emit(relation.name, relation.root.query ?? {}, result);
        }
        previous = state.generation;
        return { batch: { reset, roots, ...localProgress }, next, commit: state.commit };
    });
}
