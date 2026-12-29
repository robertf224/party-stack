import { cursorOf, field, type Cursor, type Key, type Scalar } from "@party-stack/ontology-storage";
import { readField } from "@party-stack/ontology-storage/query";
import { Effect } from "effect";
import { changedKeys, type DirtyKeys } from "./clock.js";
import { readKeys } from "./committed.js";
import { partitions, type Link, type Parent } from "./partitions.js";
import { rankChanges } from "./rank.js";
import { selectChanges } from "./selection.js";
import type { QueryReader } from "../query.js";
import type { correlationPlan } from "./correlatedQuery.js";
import type { SourceRow } from "./queryInput.js";
import type { QueryState } from "./state.js";

type Plan = NonNullable<Effect.Success<ReturnType<typeof correlationPlan>>>;
/** Parent membership, inverse indexes, existence counts and ordered child
 * collections all advance from one snapshot. A moved child invalidates its
 * two partitions. An unchanged sibling never needs a new subscription. */
export const joinState = Effect.fnUntraced(function* (
    state: QueryState,
    reader: QueryReader,
    plan: Plan,
    dirty: DirtyKeys,
    retry: readonly Key[],
    restore = false
) {
    const links: Link[] = [
        ...plan.filters.map(({ parent, foreign, offset, scan, negative }) => ({
            parent,
            foreign,
            negative,
            objectType: scan.objectType,
            filter: { ...scan.query, offset },
        })),
        ...plan.children.map((link) => ({
            parent:
                link.correlation.parentPath[0] === plan.pk
                    ? undefined
                    : field(...link.correlation.parentPath),
            foreign: link.foreign,
            objectType: link.objectType,
            filter: link.filter,
            include: { name: link.name, many: link.cardinality === "many", project: link.project },
        })),
    ];
    const { objectType, query = {} } = plan.root;
    const delta = yield* selectChanges(
        reader,
        state,
        plan.root,
        [...changedKeys(dirty, objectType)],
        "parent-window"
    );
    const parents = state.slot<Parent>("roots");
    const values = new Map(delta.rows.map((row) => [row.key, row.value]));
    const directlyChanged = new Set([...delta.removed, ...values.keys()]);
    const before = yield* parents.get([...directlyChanged]);
    const after = new Map<Key, Parent>();
    for (const row of delta.rows) {
        after.set(row.key, {
            cursor: cursorOf(row, query),
            joins: links.map((link) =>
                link.parent ? (readField(row.value, link.parent) as Scalar) : row.key
            ),
            visible: false,
        });
    }
    const affected = new Set(retry);
    if (restore && !state.first)
        for (const { key, value } of yield* parents.scan()) if (value.visible) affected.add(key);
    const collections = yield* Effect.forEach(links, (link, i) =>
        partitions(reader, state, link, i, before, after, [...changedKeys(dirty, link.objectType)], affected)
    );
    const indirect = yield* parents.get([...affected].filter((key) => !directlyChanged.has(key)));
    for (const [key, old] of indirect) {
        before.set(key, old);
        after.set(key, { ...old });
    }
    const filters = collections.slice(0, plan.filters.length);
    for (const test of filters) yield* test.load([...after.values()]);
    const visibleBefore = new Map<Key, Parent>();
    const visibleAfter = new Map<Key, Parent>();
    for (const [key, row] of before) {
        if (row.visible) visibleBefore.set(key, row);
        if (!after.has(key)) parents.remove(key);
    }
    for (const [key, row] of after) {
        row.visible = filters.every((test) => test.matches(row));
        if (row.visible) visibleAfter.set(key, row);
        if (directlyChanged.has(key) || before.get(key)?.visible !== row.visible) parents.put(key, row);
    }
    const { changed, removed } = yield* rankChanges(
        state,
        "join",
        { ...query, offset: plan.page?.offset, limit: plan.page?.limit },
        visibleBefore,
        visibleAfter,
        [],
        (row) => row.value.cursor
    );
    const visible = yield* parents.current([...changed]);
    for (const key of changed)
        if (!visible.get(key)?.visible) {
            visible.delete(key);
            removed.add(key);
        }
    const missing = [...visible.keys()].filter((key) => !values.has(key));
    for (const row of yield* readKeys(reader, objectType, missing)) values.set(row.key, row.value);
    const includes = yield* Effect.forEach(collections.slice(filters.length), (link) =>
        link.project([...visible.values()])
    );
    const rows: (SourceRow & { cursor: Cursor })[] = [];
    for (const [key, p] of visible) {
        const value = plan.project(values.get(key)!);
        for (const include of includes) include!(value, p);
        rows.push({ key, value, cursor: p.cursor });
    }
    return { rows, removed: [...removed] };
});
