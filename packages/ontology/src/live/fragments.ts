import {
    and,
    eq,
    equalValues,
    field,
    literal,
    resolveQuerySources,
} from "@party-stack/ontology-spec/query/ir";
import { batchCorrelation } from "@party-stack/ontology-storage/query";
import type { FragmentRef, LiveQuery } from "./OntologyReplica.js";
import type { LiveQueryBatch } from "@party-stack/ontology-replica";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";
import type { Key } from "@party-stack/ontology-storage";

type Value = Record<string, unknown>;
type Read = (document: QueryDocument, unwrap: (result: Value) => unknown) => LiveQuery<unknown>;
type Expansion = { initialLimit?: number; withLimit: (limit: number) => LiveQuery<unknown> };

/** Update all the cells and the parent snapshot before notifying readers.
 * An already rendered reference remains an ordinary immutable last value
 * after its row is removed. Re-entering the list creates a new reference. */
function cell(data: unknown, expansion?: Expansion) {
    let current = { data };
    const listeners = new Set<() => void>();
    const ref: FragmentRef<unknown> = {
        getSnapshot: () => current,
        subscribe(listener) {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
        ...expansion,
    };
    return {
        ref,
        update(next: unknown) {
            if (equalValues(current.data, next)) return false;
            current = { data: next };
            return true;
        },
        notify() {
            for (const listener of [...listeners]) if (listeners.has(listener)) listener();
        },
    };
}

/** Mask selected columns at the SDK materialization boundary. The transport,
 * replica and query IR all continue to see the ordinary projection. */
export function fragmentPlan(
    ir: OntologyIR,
    document: QueryDocument,
    fields: readonly string[],
    unwrap: (result: Value) => unknown,
    read: Read,
    sources?: Readonly<Record<string, OntologyIR>>
) {
    const item = resolveQuerySources(ir, document, sources).select[0];
    if (
        document.select.length !== 1 ||
        item?.kind !== "sub" ||
        item.value.cardinality !== "many" ||
        item.value.query.groupBy
    )
        throw new TypeError("Fragments require one list of entity rows.");
    const { name, query: parent } = item.value;
    const schema = parent.from.source.ontology ? sources?.[parent.from.source.ontology] : ir;
    const pk = schema?.objectTypes.find((t) => t.name === parent.from.source.objectType)?.primaryKey;
    const unbox = (value: Value) => (unwrap({ [name]: [value] }) as Value[])[0]!;
    const columns = new Set(fields);
    const lists = new Map<string, (key: Key) => Expansion>();
    for (const column of columns) {
        const selection = parent.select.find((s) => s.kind !== "selectCase" && s.value.name === column);
        if (!selection) throw new TypeError("Expected a directly selected fragment field: " + column);
        if (selection.kind !== "sub" || selection.value.cardinality !== "many") continue;
        const { query } = selection.value;
        const link = batchCorrelation(query, true);
        lists.set(column, (key) => ({
            initialLimit: query.page?.limit,
            withLimit(limit) {
                if (!Number.isSafeInteger(limit) || limit < 0)
                    throw new RangeError("A list limit must be a nonnegative integer.");
                if (
                    !link ||
                    link.parentBinding !== parent.from.binding ||
                    link.parentPath.length !== 1 ||
                    link.parentPath[0] !== pk
                )
                    throw new TypeError("Widening a list needs an equality to its parent's primary key.");
                const match = eq(field(query.from.binding, ...link.path), literal(key));
                const where = link.residual ? and(match, link.residual) : match;
                // Reuse the normal root planner, prefix proof and demand pool.
                const root = { ...query, where, page: { ...query.page, limit } };
                return read(
                    {
                        ...document,
                        select: [{ ...selection, value: { ...selection.value, name, query: root } }],
                    },
                    (result) => unbox({ [column]: result[name] })[column]
                );
            },
        }));
    }
    return {
        unwrap: (result: Value) => result[name],
        open() {
            type Entry = { row: Value; cells: Map<string, ReturnType<typeof cell>> };
            const rows = new Map<Key, Entry>();
            const pending = new Set<ReturnType<typeof cell>>();
            return {
                apply(batch: LiveQueryBatch): LiveQueryBatch {
                    if (batch.reset) rows.clear();
                    const root = batch.roots[name];
                    if (!root) return batch;
                    if (root.kind !== "rows")
                        throw new TypeError("Fragments require a replica query with stable row identities.");
                    for (const key of root.removed) rows.delete(key);
                    const updates = root.rows.map(({ key, value, after }) => {
                        const previous = rows.get(key);
                        const cells = previous?.cells ?? new Map<string, ReturnType<typeof cell>>();
                        const next = unbox(value);
                        let row = previous?.row;
                        // Comparing unmasked fields avoids allocating a fresh
                        // row array when the only edit is inside a fragment.
                        for (const column of columns) {
                            const item = cells.get(column);
                            if (!item) cells.set(column, cell(next[column], lists.get(column)?.(key)));
                            else if (item.update(next[column])) pending.add(item);
                        }
                        if (
                            !row ||
                            Object.keys(next).some((k) => !columns.has(k) && !equalValues(row![k], next[k]))
                        ) {
                            row = { ...next };
                            for (const [key, item] of cells) row[key] = item.ref;
                            rows.set(key, { row, cells });
                        }
                        return { key, value: row, after };
                    });
                    return { ...batch, roots: { [name]: { ...root, rows: updates } } };
                },
                notify() {
                    for (const item of pending) item.notify();
                    pending.clear();
                },
            };
        },
    };
}
