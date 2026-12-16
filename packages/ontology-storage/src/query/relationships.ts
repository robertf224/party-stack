import { and as conjunction, resolveQuerySource } from "@party-stack/ontology-spec/query/ir";
import { Effect } from "effect";
import { and, eq, field, inArray, ne, not } from "../model.js";
import { batchCorrelation } from "./batch.js";
import { afterCursor, cursorOf } from "./evaluate.js";
import { fieldValues } from "./filter.js";
import type { Filter, Key, Query as Scan, Row } from "../model.js";
import type { QueryReader, QueryExecutionOptions } from "./execute.js";
import type { Expression, OntologyIR, Query, QueryFrom } from "@party-stack/ontology-spec";

const terms = (e: Expression): Expression[] => (e.kind === "and" ? e.value.expressions.flatMap(terms) : [e]);

interface Relationship {
    readonly from: QueryFrom;
    readonly primaryKey: string;
    readonly foreignKey: string;
    readonly where?: Expression;
}

/** A positive conjunct with a single correlation to a target key is a semijoin.
 * In particular, a condition on an inverse collection can have many witnesses
 * and must not be treated as a lookup by primary key. */
export function relationships(ir: OntologyIR, query: Query) {
    const { source, binding } = query.from;
    if (!query.where || source.ontology || !source.objectType) return;
    const objectType = source.objectType;
    const predicates: Expression[] = [];
    const links: Relationship[] = [];
    for (const term of terms(query.where)) {
        if (term.kind !== "exists") {
            predicates.push(term);
            continue;
        }
        const inner = term.value.query;
        const relation = inner.from.source.related;
        if (
            inner.groupBy ||
            inner.from.source.ontology ||
            inner.from.binding === binding ||
            (relation &&
                (relation.source.kind !== "localReference" || relation.source.value.name !== binding))
        )
            return;
        const resolved = resolveQuerySource(ir, inner.from, new Map([[binding, { objectType }]]));
        const from = { ...inner.from, source: resolved.source };
        const correlation = batchCorrelation({
            ...inner,
            from,
            where:
                resolved.correlation && inner.where
                    ? conjunction(resolved.correlation, inner.where)
                    : (resolved.correlation ?? inner.where),
        });
        const target = ir.objectTypes.find((t) => t.name === resolved.source.objectType);
        if (
            !target ||
            !correlation ||
            correlation.path.length !== 1 ||
            correlation.path[0] !== target.primaryKey ||
            correlation.parent.kind !== "getAt"
        )
            return;
        const parent = correlation.parent.value;
        if (
            parent.source.kind !== "localReference" ||
            parent.source.value.name !== binding ||
            parent.path.length !== 1
        )
            return;
        const foreignKey = parent.path[0]!;
        // Also recognize the equivalent explicit equality, but only on a declared link.
        if (
            !ir.linkTypes.some(
                (link) =>
                    link.source.objectType === objectType &&
                    link.target.objectType === target.name &&
                    link.foreignKey === foreignKey
            )
        )
            return;
        links.push({ from, primaryKey: target.primaryKey, foreignKey, where: correlation.residual });
    }
    if (links.length)
        return { objectType, links, where: predicates.length ? conjunction(...predicates) : undefined };
}

export interface Target {
    readonly objectType: string;
    readonly foreignKey: string;
    readonly primaryKey: string;
    readonly where?: Filter;
}
type ObjectRow = Row<Record<string, unknown>>;
const small = 16;
const batch = 256;
const key = (value: unknown): value is Key => typeof value === "string" || typeof value === "number";
const restrict = (where: Filter | undefined, condition: Filter) =>
    where ? and(where, condition) : condition;
const keysIn = (name: string, keys: readonly Key[]) =>
    keys.length === 1 ? eq(field(name), keys[0]) : inArray(field(name), keys);

const allowedKeys = (where: Filter | undefined, name: string) => {
    for (const term of where ? terms(where) : []) {
        const values = fieldValues(term, [name]);
        if (values && values.length <= batch) return [...new Set(values.filter(key))];
    }
};

/** Only ordinary subset reads establish membership. This keeps the plan valid for
 * local snapshots, live demand and the atomic re-evaluation of an offline pin. */
export const readRelationships = Effect.fnUntraced(function* <E>(
    reader: QueryReader<E>,
    objectType: string,
    scan: Scan,
    targets: readonly Target[],
    error: QueryExecutionOptions<E>["error"]
): Effect.fn.Return<readonly ObjectRow[], E> {
    if (scan.limit === 0) return [];
    const check = Effect.fnUntraced(function* (target: Target, ids: readonly Key[]) {
        if (!ids.length) return [];
        const rows = yield* reader.loadSubset(target.objectType, {
            where: restrict(target.where, keysIn(target.primaryKey, ids)),
            limit: ids.length,
        });
        return rows.map((row) => row.key);
    });
    const referenced = Effect.fnUntraced(function* (fk: string, where?: Filter) {
        if (!reader.referenceKeys) return;
        const ids = yield* reader.referenceKeys(objectType, fk, batch);
        if (!ids || ids.length > batch) return;
        // Grouping is a hint. Keep the outside subset live even if there are no
        // references yet, so the very first reference can invalidate the result.
        const present = ne(field(fk), undefined);
        const outside = (known: readonly Key[]) =>
            reader.loadSubset(objectType, {
                where: restrict(where, known.length ? and(present, not(keysIn(fk, known))) : present),
                limit: 1,
            });
        const unseen = yield* outside(ids);
        if (!unseen.length) return ids;
        // Check an enlarged set once, common after a single local create.
        const extra = unseen[0]!.value[fk];
        if (key(extra) && ids.length < batch) {
            const expanded = [...ids, extra];
            if (!(yield* outside(expanded)).length) return expanded;
        }
    });
    const matchingKeys = Effect.fnUntraced(function* (target: Target, where?: Filter) {
        const fk = target.foreignKey;
        const known = allowedKeys(where, fk) ?? allowedKeys(target.where, target.primaryKey);
        if (known) return yield* check(target, known);
        const probe = (size: number) =>
            reader.loadSubset(target.objectType, {
                where: target.where,
                limit: size + 1,
            });
        if (reader.referenceKeys) {
            const few = yield* probe(small);
            if (few.length <= small) return few.map((row) => row.key);
            const ids = yield* referenced(fk, where);
            if (ids) return yield* check(target, ids);
        }
        // Even without grouping a medium-sized parent set can save an entire
        // traversal of a much larger, sparsely matching root type.
        const rows = yield* probe(batch);
        if (rows.length <= batch) return rows.map((row) => row.key);
    });
    let where = scan.where;
    const pending: Target[] = [];
    for (const target of targets) {
        const matches = yield* matchingKeys(target, where);
        if (!matches) pending.push(target);
        else if (!matches.length) return [];
        else where = restrict(where, keysIn(target.foreignKey, matches));
    }
    if (!pending.length) return yield* reader.loadSubset(objectType, { ...scan, where });

    // A large or unknown key set needs only the targets on each ordered page.
    // Count the offset and limit across matches, never across raw source rows.
    const offset = scan.offset ?? 0;
    const wanted = offset + (scan.limit ?? Infinity);
    const found: ObjectRow[] = [];
    let after = scan.after;
    for (;;) {
        const page = yield* reader.loadSubset(objectType, {
            where,
            orderBy: scan.orderBy,
            after,
            limit: batch,
        });
        let remaining = page;
        for (const target of pending) {
            const reference = (row: ObjectRow) => row.value[target.foreignKey];
            const ids = [...new Set(remaining.map(reference).filter(key))];
            const matches = new Set(yield* check(target, ids));
            remaining = remaining.filter((row) => {
                const id = reference(row);
                return key(id) && matches.has(id);
            });
            if (!remaining.length) break;
        }
        found.push(...remaining);
        if (found.length >= wanted || page.length < batch) break;
        const last = page.at(-1)!;
        if (after && !afterCursor(last, { orderBy: scan.orderBy, after }))
            return yield* Effect.fail(
                error({
                    kind: "InvalidResponse",
                    message: "A related query page did not advance its cursor.",
                })
            );
        after = cursorOf(last, scan);
    }
    return found.slice(offset, wanted);
});
