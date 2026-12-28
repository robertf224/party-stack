import {
    addToTotal,
    compareScalar,
    emptyTotal,
    groupProjection,
    measureOrder,
    orderedPages,
    percentileValue,
    scalarKey,
    type GroupValue,
    type GroupContribution,
    type MeasureEntry,
    type OrderedPage,
} from "@party-stack/ontology-storage/query";
import { Effect } from "effect";
import { changedKeys, type DirtyKeys } from "./clock.js";
import { rankChanges } from "./rank.js";
import { selectChanges } from "./selection.js";
import type { QueryReader } from "../query.js";
import type { groupPlans } from "./groupedQuery.js";
import type { Entity, SourceRow } from "./queryInput.js";
import type { QueryState } from "./state.js";
import type { Key } from "@party-stack/ontology-storage";

type Plan = NonNullable<Effect.Success<ReturnType<typeof groupPlans>>>[number];
type Input = Pick<GroupContribution, "id" | "inputs">;
type Accumulator = {
    count: number;
    total?: ReturnType<typeof emptyTotal>;
    index?: OrderedPage<MeasureEntry>;
};
type Group = {
    count: number;
    value: GroupValue;
    accumulators: Accumulator[];
};
interface Changes {
    keys?: Entity;
    deleted: Map<Key, Input>;
    added: Map<Key, Input>;
}
const edits = (group: Changes, ordinal: number) => {
    const read = (values: Map<Key, Input>) => {
        const entries: MeasureEntry[] = [];
        for (const [key, row] of values) {
            const value = row.inputs[ordinal];
            if (value != null) entries.push({ key, value });
        }
        return entries;
    };
    return { deleted: read(group.deleted), added: read(group.added) };
};

/** Keep an occurrence count per distinct input, separately from the number
 * of distinct values. Two equal contributions can leave in different commits. */
const distinct = Effect.fnUntraced(function* (
    state: QueryState,
    group: string,
    index: number,
    changes: ReturnType<typeof edits>
) {
    const slot = state.slot<number>("occurrences");
    const net = new Map<string, number>();
    const add = (value: unknown, n: number) => {
        const key = JSON.stringify([group, index, scalarKey(value)]);
        net.set(key, (net.get(key) ?? 0) + n);
    };
    for (const item of changes.deleted) add(item.value, -1);
    for (const item of changes.added) add(item.value, 1);
    const prior = yield* slot.get([...net.keys()]);
    let delta = 0;
    for (const [key, n] of net) {
        if (!n) continue;
        const before = prior.get(key) ?? 0;
        if (!before) delta++;
        if (before + n) slot.put(key, before + n);
        else {
            slot.remove(key);
            delta--;
        }
    }
    return delta;
});

/** Maintain one materialized row per group and one inverse contribution
 * per input. Moving an object is one atomic decrement + increment. No source
 * re-scan, even for distinct counts, percentiles or removal of the last key. */
export const groupState = Effect.fnUntraced(function* (
    state: QueryState,
    reader: QueryReader,
    plan: Plan,
    dirty: DirtyKeys,
    retry: readonly Key[]
) {
    const { query, objectType } = plan;
    const projection = groupProjection(query);
    const scan = { objectType, query: query.where ? { where: query.where } : undefined };
    const delta = yield* selectChanges(reader, state, scan, [...changedKeys(dirty, objectType)], "source");
    const contributions = state.slot<Input>("input");
    const aggregates = state.slot<Group>("group");
    const pages = state.slot<OrderedPage<MeasureEntry>>("measures");
    const previous = yield* contributions.get([...delta.removed, ...delta.rows.map((row) => row.key)]);
    const touched = new Map<string, Changes>();
    function group(id: string): Changes {
        let target = touched.get(id);
        if (!target) touched.set(id, (target = { deleted: new Map(), added: new Map() }));
        return target;
    }
    if (state.first && !query.keys.length) group("[]").keys = {};
    for (const [key, value] of previous) {
        group(value.id).deleted.set(key, value);
        contributions.remove(key);
    }
    for (const { key, value } of delta.rows) {
        const { id, values, inputs } = projection.read(value);
        const changes = group(id);
        changes.keys ??= projection.keys(values);
        const input = { id, inputs };
        changes.added.set(key, input);
        contributions.put(key, input, id);
    }
    const prior = yield* aggregates.get([...touched.keys()]);
    const before = new Map<Key, GroupValue>();
    const updated = new Map<Key, GroupValue>();
    for (const [id, changes] of touched) {
        const old = prior.get(id);
        if (old) before.set(id, old.value);
        const count = (old?.count ?? 0) + changes.added.size - changes.deleted.size;
        const keys = old?.value.keys ?? changes.keys!;
        const accumulators: Accumulator[] = [];
        const measures: Entity = Object.create(null);
        let members: Map<Key, Input> | undefined;
        for (const [i, measure] of projection.measures.entries()) {
            const { expression } = measure;
            const name = query.measures[i]!.name;
            const previous = old?.accumulators[i];
            const acc: Accumulator = { ...previous, count: previous?.count ?? 0 };
            accumulators.push(acc);
            const change = edits(changes, i);
            if (expression.kind === "count" && expression.value.distinct) {
                acc.count += yield* distinct(state, id, i, change);
            } else acc.count += change.added.length - change.deleted.length;
            switch (expression.kind) {
                case "count":
                    measures[name] = acc.count;
                    break;
                case "sum":
                case "avg": {
                    let total = acc.total ? { ...acc.total } : emptyTotal();
                    for (const entry of change.deleted) addToTotal(total, entry.value as number, -1);
                    for (const entry of change.added) addToTotal(total, entry.value as number, 1);
                    if (!total.exact) {
                        // IEEE addition is not reversible. Reuse just this
                        // group's contributions in canonical source-key order.
                        if (!members) {
                            members = new Map(
                                (yield* contributions.scan(id)).map((row) => [row.key, row.value])
                            );
                            for (const key of changes.deleted.keys()) members.delete(key);
                            for (const [key, row] of changes.added) members.set(key, row);
                        }
                        total = emptyTotal();
                        for (const key of [...members.keys()].sort(compareScalar)) {
                            const n = members.get(key)!.inputs[i];
                            if (n != null) addToTotal(total, n as number, 1);
                        }
                    }
                    acc.total = total;
                    measures[name] = !acc.count
                        ? undefined
                        : expression.kind === "avg"
                          ? total.sum / acc.count
                          : total.sum;
                    break;
                }
                case "min":
                case "max":
                case "percentile": {
                    const index = orderedPages(acc.index, measureOrder(expression.kind), pages);
                    yield* index.edit(change.deleted, change.added);
                    const fraction = expression.kind === "percentile" ? expression.value.fraction : 0;
                    const low = Math.floor(fraction * (index.size - 1));
                    const entries = index.size ? yield* index.slice(low, low + 2) : [];
                    measures[name] = !index.size
                        ? undefined
                        : expression.kind === "percentile"
                          ? percentileValue(index.size, fraction, (i) => entries[i - low]!.value as number)
                          : entries[0]!.value;
                    acc.index = index.finish();
                    break;
                }
            }
        }
        if (!count && query.keys.length) aggregates.remove(id);
        else {
            const value = { keys, measures };
            aggregates.put(id, { count, value, accumulators });
            updated.set(id, value);
        }
    }
    const { changed, removed } = yield* rankChanges(
        state,
        "groups",
        { orderBy: plan.orderBy, limit: plan.page?.limit, offset: plan.page?.offset },
        before,
        updated,
        retry
    );
    const additional = yield* aggregates.get([...changed].filter((id) => !touched.has(String(id))));
    const rows: SourceRow[] = [];
    for (const id of changed) {
        const current = updated.get(id) ?? additional.get(id)?.value;
        if (current) rows.push({ key: id, value: plan.project(current) });
        else removed.add(id);
    }
    return { rows, removed: [...removed] };
});
