import { cursorOf, type Cursor } from "@party-stack/ontology-storage";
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
import { Effect, Order } from "effect";
import { changedKeys, type DirtyKeys } from "./clock.js";
import { rankChanges } from "./rank.js";
import { readMembership } from "./selection.js";
import type { QueryReader } from "../query.js";
import type { groupPlans } from "./groupedQuery.js";
import type { Entity, SourceRow } from "./queryInput.js";
import type { QueryState } from "./state.js";
import type { Key } from "@party-stack/ontology-storage";

type Plan = NonNullable<Effect.Success<ReturnType<typeof groupPlans>>>[number];
type Input = GroupContribution["inputs"];
type Posting<A> = readonly [key: Key, value: A];
const compareKey = <A>([key]: Posting<A>, probe: Key) => compareScalar(key, probe);
const byKey = <A>() => Order.make<Posting<A>>((a, b) => Order.Number(compareKey(a, b[0]), 0));
type Accumulator = {
    count: number;
    total?: ReturnType<typeof emptyTotal>;
    index?: OrderedPage<MeasureEntry>;
};
type Group = {
    count: number;
    value: GroupValue;
    members?: OrderedPage<Posting<Input>>;
    accumulators: Accumulator[];
};
interface Changes {
    keys?: Entity;
    deleted: Map<Key, Input>;
    removed: Key[];
    added: Map<Key, Input>;
}
const edits = (group: Changes, ordinal: number) => {
    const read = (values: Map<Key, Input>) => {
        const entries: MeasureEntry[] = [];
        for (const [key, row] of values) {
            const value = row[ordinal];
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
    retry: readonly Key[],
    restore = false
) {
    const { query, objectType } = plan;
    const projection = groupProjection(query);
    // For COUNT(*) or key-only grouping the inverse tree is already the
    // complete removal proof. A separate page of "true" per member is redundant.
    const membershipOnly = projection.measures.every(
        ({ expression: e }) =>
            e.kind === "count" && !e.value.distinct && !e.value.where && !e.value.expression
    );
    const scan = { objectType, query: query.where ? { where: query.where } : undefined };
    const delta = yield* readMembership(
        reader,
        scan,
        state.first,
        [...changedKeys(dirty, objectType)],
        plan.request.retain
    );
    // Two point lookups replace one record and two index entries per
    // contribution. The inverse tree finds the prior group. The group's
    // own pages keep its inputs in snapshot reduction order.
    const aggregates = state.slot<Group>("group");
    const pages = state.slot<OrderedPage<MeasureEntry>>("measures");
    const members = state.slot<OrderedPage<Posting<Input>>>("input-page");
    const inverse = state.slot<OrderedPage<Posting<string>>>("membership");
    const root = (yield* inverse.get(["root"])).get("root");
    const membership = orderedPages(root, byKey<string>(), inverse);
    const previous = yield* membership.lookup(
        [...delta.removed, ...delta.rows.map((r) => r.key)],
        compareKey
    );
    const assigned: Posting<string>[] = [];
    const touched = new Map<string, Changes>();
    function group(id: string): Changes {
        let target = touched.get(id);
        if (!target) touched.set(id, (target = { deleted: new Map(), added: new Map(), removed: [] }));
        return target;
    }
    if (state.first && !query.keys.length) group("[]").keys = {};
    const unassigned: Posting<string>[] = [];
    for (const key of delta.removed) {
        const old = previous.get(key);
        if (!old) continue;
        group(old[1]).removed.push(key);
        unassigned.push(old);
    }
    for (const { key, value } of delta.rows) {
        const { id, values, inputs } = projection.read(value);
        const old = previous.get(key);
        if (membershipOnly && old?.[1] === id) continue;
        if (old) group(old[1]).removed.push(key);
        const changes = group(id);
        changes.keys ??= projection.keys(values);
        changes.added.set(key, inputs);
        if (old?.[1] !== id) assigned.push([key, id]);
    }
    if (assigned.length || unassigned.length) {
        yield* membership.edit(unassigned, assigned);
        const next = membership.finish();
        if (next) inverse.put("root", next);
        else inverse.remove("root");
    }
    const prior = yield* aggregates.get([...touched.keys()]);
    const before = new Map<Key, GroupValue>();
    const updated = new Map<Key, GroupValue>();
    for (const [id, changes] of touched) {
        const old = prior.get(id);
        if (old) before.set(id, old.value);
        const input = orderedPages(old?.members, byKey<Input>(), members);
        // Existing checkpoints may still have contribution pages. Keep
        // editing those until the group empties so no pages become orphaned.
        if (!membershipOnly || old?.members) {
            const priorInputs = yield* input.lookup(changes.removed, compareKey);
            const deleted: Posting<Input>[] = [];
            for (const [key, value] of priorInputs.values()) {
                changes.deleted.set(key, value);
                if (!changes.added.has(key)) deleted.push([key, value]);
            }
            yield* input.edit(deleted, Array.from(changes.added));
        }
        const count = membershipOnly
            ? (old?.count ?? 0) - changes.removed.length + changes.added.size
            : input.size;
        const keys = old?.value.keys ?? changes.keys!;
        const accumulators: Accumulator[] = [];
        const measures: Entity = Object.create(null);
        const openIndex = (i: number) =>
            orderedPages(old?.accumulators[i]?.index, measureOrder("min"), pages);
        const ordered = new Map<number, ReturnType<typeof openIndex>>();
        let canonical: readonly Posting<Input>[] | undefined;
        for (const [i, measure] of projection.measures.entries()) {
            const { expression } = measure;
            const name = query.measures[i]!.name;
            const previous = old?.accumulators[i];
            const acc: Accumulator = { ...previous, count: previous?.count ?? 0 };
            accumulators.push(acc);
            const indexSlot = plan.indexes[i]!;
            if (membershipOnly) {
                acc.count = count;
                measures[name] = count;
                continue;
            }
            const change = indexSlot === i ? edits(changes, i) : undefined;
            if (change) {
                if (expression.kind === "count" && expression.value.distinct) {
                    acc.count += yield* distinct(state, id, i, change);
                } else acc.count += change.added.length - change.deleted.length;
            }
            switch (expression.kind) {
                case "count":
                    measures[name] = acc.count;
                    break;
                case "sum":
                case "avg": {
                    let total = acc.total ? { ...acc.total } : emptyTotal();
                    for (const entry of change!.deleted) addToTotal(total, entry.value as number, -1);
                    for (const entry of change!.added) addToTotal(total, entry.value as number, 1);
                    if (!total.exact) {
                        // IEEE addition is not reversible. Reuse just this
                        // group's contributions in canonical source-key order.
                        canonical ??= yield* input.slice(0, count);
                        total = emptyTotal();
                        for (const [, values] of canonical) {
                            const n = values[i];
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
                    let index = ordered.get(indexSlot);
                    if (!index) {
                        index = openIndex(indexSlot);
                        yield* index.edit(change!.deleted, change!.added);
                        ordered.set(indexSlot, index);
                    }
                    const fraction =
                        expression.kind === "percentile"
                            ? expression.value.fraction
                            : expression.kind === "max"
                              ? 1
                              : 0;
                    const low = Math.floor(fraction * (index.size - 1));
                    const entries = index.size ? yield* index.slice(low, low + 2) : [];
                    if (!index.size) measures[name] = undefined;
                    else if (expression.kind === "percentile")
                        measures[name] = percentileValue(
                            index.size,
                            fraction,
                            (i) => entries[i - low]!.value as number
                        );
                    else if (expression.kind === "max") {
                        // MAX also picks the first primary key among ties.
                        const value = entries[0]!.value;
                        const matches = yield* index.lookup([value], (a, b) => compareScalar(a.value, b));
                        measures[name] = matches.get(value)!.value;
                    } else measures[name] = entries[0]!.value;
                    break;
                }
            }
        }
        for (const [ordinal, index] of ordered) accumulators[ordinal]!.index = index.finish();
        const saved = input.finish();
        if (!count && query.keys.length) aggregates.remove(id);
        else {
            const value = { keys, measures };
            aggregates.put(id, { count, value, accumulators, members: saved });
            updated.set(id, value);
        }
    }
    const refresh = restore && !state.first ? (yield* aggregates.scan()).map((r) => r.key) : retry;
    const { changed, removed } = yield* rankChanges(
        state,
        "groups",
        { orderBy: plan.orderBy, limit: plan.page?.limit, offset: plan.page?.offset },
        before,
        updated,
        refresh
    );
    const additional = yield* aggregates.get([...changed].filter((id) => !touched.has(String(id))));
    const rows: (SourceRow & { cursor: Cursor })[] = [];
    for (const id of changed) {
        const current = updated.get(id) ?? additional.get(id)?.value;
        if (current)
            rows.push({
                key: id,
                value: plan.project(current),
                cursor: cursorOf({ key: id, value: current }, { orderBy: plan.orderBy }),
            });
        else removed.add(id);
    }
    return { rows, removed: [...removed] };
});
