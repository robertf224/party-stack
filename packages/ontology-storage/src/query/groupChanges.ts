import { Order } from "effect";
import * as BTree from "../memory/btree.js";
import { numeric, percentileValue, timeBucketValue, type AggregateKind } from "./aggregate.js";
import { compareScalar, compileFilter, readField, scalarKey } from "./evaluate.js";
import { filterField } from "./filter.js";
import type { AggregateQuery, Key, Row } from "../model.js";
import type { Expression } from "@party-stack/ontology-spec";

type Entity = Record<string, unknown>;
type Change = 1 | -1;
type Measure = Extract<Expression, { kind: AggregateKind }>;
type Read = (row: Entity) => unknown;

function constant(e?: Expression) {
    if (!e) return;
    if (e.kind !== "literal") throw new Error("Expected a bound literal in a storage aggregate.");
    return e.value.value;
}

/** lowerGroup has already resolved the row binding, context and inputs. */
function scalar(e: Expression): Read {
    const path = filterField(e);
    if (path) return (row) => readField(row, path);
    if (e.kind === "timeBucket") {
        const get = scalar(e.value.expression);
        const options = {
            ...e.value,
            timeZone: constant(e.value.timeZone),
            origin: constant(e.value.origin),
        };
        return (row) => timeBucketValue(get(row), options);
    }
    const value = constant(e);
    return () => value;
}

interface Reduction {
    apply(key: Key, value: unknown, change: Change): void;
    value(): unknown;
}

/** IEEE-754 addition isn't reversible. Use constant-time deltas only while
 * every possible partial sum is an exact integer. Otherwise reduce this
 * one group's contributions in the same key order as the snapshot reader.
 * Return to the fast path once the unsafe values have gone. */
export function emptyTotal() {
    return { sum: 0, magnitude: 0, exact: true };
}
export function addToTotal(acc: ReturnType<typeof emptyTotal>, n: number, sign: Change) {
    acc.magnitude += sign * Math.abs(n);
    acc.exact &&= Number.isSafeInteger(n) && Number.isSafeInteger(acc.magnitude);
    acc.sum += sign * n;
}
function total(average: boolean): Reduction {
    const values = new Map<Key, number>();
    let total = emptyTotal();
    return {
        apply(key, value, change) {
            const n = numeric(value);
            if (change > 0) values.set(key, n);
            else values.delete(key);
            if (total.exact) addToTotal(total, n, change);
        },
        value() {
            if (!total.exact) {
                total = emptyTotal();
                for (const key of [...values.keys()].sort(compareScalar))
                    addToTotal(total, values.get(key)!, 1);
            }
            if (!values.size) return undefined;
            return average ? total.sum / values.size : total.sum;
        },
    };
}

export type MeasureEntry = { readonly key: Key; readonly value: unknown };
export function measureOrder(kind: "min" | "max" | "percentile") {
    // Include identity in the order so removing one occurrence of a tied value
    // leaves all the others. Ties use the first source key even for MAX.
    const direction = kind === "max" ? -1 : 1;
    return Order.make<MeasureEntry>((a, b) =>
        Order.Number(direction * compareScalar(a.value, b.value) || compareScalar(a.key, b.key), 0)
    );
}
function ordered(kind: "min" | "max" | "percentile", fraction: number): Reduction {
    const order = measureOrder(kind);
    let tree: BTree.BTree<MeasureEntry>;
    let initial: MeasureEntry[] | undefined = [];
    const build = () => {
        if (initial) {
            tree = BTree.fromSorted(initial.sort(order));
            initial = undefined;
        }
    };
    return {
        apply(key, value, change) {
            const entry = { key, value: kind === "percentile" ? numeric(value) : value };
            if (initial && change > 0) initial.push(entry);
            else {
                build();
                tree = change > 0 ? BTree.set(tree, entry, order) : BTree.remove(tree, entry, order);
            }
        },
        value() {
            build();
            const n = BTree.size(tree);
            if (!n) return undefined;
            const at = (i: number) => BTree.slice(tree, i, i + 1)[0]!.value;
            return kind === "percentile" ? percentileValue(n, fraction, (i) => at(i) as number) : at(0);
        },
    };
}

function reduction(e: Measure): Reduction {
    switch (e.kind) {
        case "sum":
        case "avg":
            return total(e.kind === "avg");
        case "min":
        case "max":
        case "percentile":
            return ordered(e.kind, e.kind === "percentile" ? e.value.fraction : 0.5);
        case "count": {
            if (!e.value.distinct) {
                let n = 0;
                return {
                    apply: (_key, _value, change) => {
                        n += change;
                    },
                    value: () => n,
                };
            }
            const occurrences = new Map<string, number>();
            return {
                apply(_key, value, change) {
                    const id = scalarKey(value);
                    const n = (occurrences.get(id) ?? 0) + change;
                    if (n) occurrences.set(id, n);
                    else occurrences.delete(id);
                },
                value: () => occurrences.size,
            };
        }
    }
}

function measure(e: Expression) {
    if (
        e.kind !== "count" &&
        e.kind !== "sum" &&
        e.kind !== "avg" &&
        e.kind !== "min" &&
        e.kind !== "max" &&
        e.kind !== "percentile"
    )
        throw new Error("Expected an aggregate measure.");
    const include = e.value.where && compileFilter(e.value.where);
    const read = e.value.expression ? scalar(e.value.expression) : () => true;
    return {
        expression: e,
        create: () => reduction(e),
        value(row: Entity) {
            if (include && !include(row)) return;
            const value = read(row);
            if (value == null) return;
            return e.kind === "percentile" || e.kind === "sum" || e.kind === "avg" ? numeric(value) : value;
        },
    };
}

export type GroupValue = { keys: Entity; measures: Entity };

/** A contribution is the only part of a source row needed to remove it
 * from a group. Both resident and paged plans use identical filters, time
 * buckets, grouping identity, missing-value and numeric semantics. */
export function groupProjection(query: AggregateQuery) {
    const keys = query.keys.map((k) => scalar(k.expression));
    const measures = query.measures.map(({ expression }) => measure(expression));
    const read = (row: Entity) => {
        const values = keys.map((get) => get(row));
        const id = keys.length ? JSON.stringify(values.map(scalarKey)) : "[]";
        return { id, values, inputs: measures.map((m) => m.value(row)) };
    };
    return {
        read,
        measures,
        keys: (values: readonly unknown[]) =>
            Object.fromEntries(query.keys.map(({ name }, i) => [name, values[i]])),
    };
}
export type GroupContribution = ReturnType<ReturnType<typeof groupProjection>["read"]>;

/** Input rows satisfy query.where. Apply the old and new row as a single
 * transaction. A group that is emptied and refilled produces one update.
 * The identity is the same scalar tuple used for snapshot tie-breaking. */
export function groupChanges(query: AggregateQuery) {
    const projection = groupProjection(query);
    const { measures } = projection;
    const keys = query.keys;
    const make = (values: readonly unknown[]) => ({
        keys: projection.keys(values),
        count: 0,
        reductions: measures.map((m) => m.create()),
    });
    const groups = new Map<string, ReturnType<typeof make>>();
    const touched = new Set<string>();
    if (!keys.length) {
        groups.set("[]", make([]));
        touched.add("[]");
    }
    const apply = (row: Row<Entity>, change: Change) => {
        const { id, values, inputs } = projection.read(row.value);
        let group = groups.get(id);
        if (!group) {
            if (change < 0) throw new Error("Cannot remove a row from an unknown group.");
            group = make(values);
            groups.set(id, group);
        }
        group.count += change;
        touched.add(id);
        for (let i = 0; i < measures.length; i++) {
            if (inputs[i] != null) group.reductions[i]!.apply(row.key, inputs[i], change);
        }
    };
    return (before: ReadonlyMap<Key, Row<Entity> | undefined>, current: ReadonlyMap<Key, Row<Entity>>) => {
        for (const [key, old] of before) {
            if (old) apply(old, -1);
            const row = current.get(key);
            if (row) apply(row, 1);
        }
        const rows: Row<GroupValue>[] = [];
        const removed: Key[] = [];
        for (const key of touched) {
            const group = groups.get(key)!;
            if (!group.count && keys.length) {
                groups.delete(key);
                removed.push(key);
                continue;
            }
            const values = Object.fromEntries(
                query.measures.map(({ name }, i) => [name, group.reductions[i]!.value()])
            );
            rows.push({ key, value: { keys: group.keys, measures: values } });
        }
        touched.clear();
        return { rows, removed };
    };
}
