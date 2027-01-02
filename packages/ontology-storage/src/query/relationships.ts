import { and as conjunction, resolveQuerySource } from "@party-stack/ontology-spec/query/ir";
import { resolveType, unwrapType } from "@party-stack/ontology-spec/utils";
import { Effect } from "effect";
import { and, eq, field, inArray, ne, not } from "../model.js";
import { batchCorrelation, conjuncts } from "./batch.js";
import { afterCursor, compareRows, cursorOf } from "./evaluate.js";
import { candidateKeys } from "./filter.js";
import type { Filter, Key, Query as Scan, Row } from "../model.js";
import type { QueryReader, QueryExecutionOptions } from "./execute.js";
import type { Expression, ObjectTypeDef, OntologyIR, Query, QueryFrom } from "@party-stack/ontology-spec";

interface Relationship {
    readonly from: QueryFrom;
    readonly primaryKey: string;
    /** The related property that equals the root's `rootKey`. */
    readonly relatedKey: string;
    readonly rootKey: string;
    readonly where?: Expression;
    readonly flip?: boolean;
}

/** The equality itself proves a semijoin if one operand is a required
 * primary key and the other has the same scalar representation. Related
 * object queries still need link metadata to resolve their correlation. */
function scalarJoin(
    ir: OntologyIR,
    primary: ObjectTypeDef,
    other: OntologyIR,
    foreign: ObjectTypeDef,
    field: string
) {
    const pk = primary.properties.find((p) => p.name === primary.primaryKey);
    const fk = foreign.properties.find((p) => p.name === field);
    if (!pk || !fk) return false;
    const kind = resolveType(ir, pk.type).kind;
    if (kind !== "string" && kind !== "integer") return false;
    return resolveType(other, unwrapType(resolveType(other, fk.type)).type).kind === kind;
}

/** A positive conjunct with a single key correlation is a semijoin. A forward
 * link compares the related primary key with the root's foreign key, so each root row has at most
 * one related row. An inverse link compares a related foreign key with the root's primary key, so
 * a root row can have many. Anything else keeps ordinary evaluation. */
export function relationships(
    defaultIR: OntologyIR,
    query: Query,
    sources?: Readonly<Record<string, OntologyIR>>
) {
    const { source, binding } = query.from;
    if (!query.where || !source.objectType) return;
    const ir = source.ontology ? sources?.[source.ontology] : defaultIR;
    if (!ir) return;
    const objectType = source.objectType;
    const root = ir.objectTypes.find((t) => t.name === objectType);
    if (!root) return;
    const predicates: Expression[] = [];
    const links: Relationship[] = [];
    for (const term of conjuncts(query.where)) {
        if (term.kind !== "exists") {
            predicates.push(term);
            continue;
        }
        const inner = term.value.query;
        const relation = inner.from.source.related;
        if (
            inner.groupBy ||
            inner.from.binding === binding ||
            (relation &&
                (relation.source.kind !== "localReference" || relation.source.value.name !== binding))
        )
            return;
        const resolved = resolveQuerySource(
            defaultIR,
            inner.from,
            new Map([[binding, { objectType, ontology: source.ontology }]]),
            sources
        );
        const from = { ...inner.from, source: resolved.source };
        const correlation = batchCorrelation({
            ...inner,
            from,
            where:
                resolved.correlation && inner.where
                    ? conjunction(resolved.correlation, inner.where)
                    : (resolved.correlation ?? inner.where),
        });
        const other = resolved.source.ontology ? sources?.[resolved.source.ontology] : defaultIR;
        if (!other) return;
        const target = other.objectTypes.find((t) => t.name === resolved.source.objectType);
        if (!target || !correlation || correlation.path.length !== 1 || correlation.parent.kind !== "getAt")
            return;
        const parent = correlation.parent.value;
        if (
            parent.source.kind !== "localReference" ||
            parent.source.value.name !== binding ||
            parent.path.length !== 1
        )
            return;
        const relatedKey = correlation.path[0]!;
        const rootKey = parent.path[0]!;
        const declared = (from: string, to: string, foreignKey: string) =>
            resolved.source.ontology === source.ontology &&
            ir.linkTypes.some(
                (link) =>
                    link.source.objectType === from &&
                    link.target.objectType === to &&
                    link.foreignKey === foreignKey
            );
        const forward =
            relatedKey === target.primaryKey &&
            (declared(objectType, target.name, rootKey) || scalarJoin(other, target, ir, root, rootKey));
        const inverse =
            rootKey === root.primaryKey &&
            (declared(target.name, objectType, relatedKey) ||
                scalarJoin(ir, root, other, target, relatedKey));
        if (!forward && !inverse) return;
        links.push({
            from,
            primaryKey: target.primaryKey,
            relatedKey,
            rootKey,
            where: correlation.residual,
            flip: term.value.flip,
        });
    }
    if (links.length)
        return {
            objectType,
            primaryKey: root.primaryKey,
            links,
            where: predicates.length ? conjunction(...predicates) : undefined,
        };
}

export interface Target {
    readonly objectType: string;
    readonly primaryKey: string;
    readonly relatedKey: string;
    readonly rootKey: string;
    readonly where?: Filter;
    /** True reads the related rows first, false reads the roots first. */
    readonly flip?: boolean;
}
type ObjectRow = Row<Record<string, unknown>>;
/** Rows a probe reads to tell a selective side from a broad one. */
const small = 16;
/** The most keys in one membership filter, and rows in one page. */
const batch = 256;
const key = (value: unknown): value is Key => typeof value === "string" || typeof value === "number";
const restrict = (where: Filter | undefined, condition: Filter) =>
    where ? and(where, condition) : condition;
const keysIn = (name: string, keys: readonly Key[]) =>
    keys.length === 1 ? eq(field(name), keys[0]) : inArray(field(name), keys);
const chunks = <A>(values: readonly A[]) =>
    Array.from({ length: Math.ceil(values.length / batch) }, (_, i) =>
        values.slice(i * batch, (i + 1) * batch)
    );

/** Different reads may see a row on both sides of a cursor or in two key batches.
 * Keep its first position in result order, before counting the offset and limit. */
const uniqueRows = (rows: readonly ObjectRow[]) => {
    const seen = new Set<Key>();
    return rows.filter((row) => {
        if (seen.has(row.key)) return false;
        seen.add(row.key);
        return true;
    });
};

const allowedKeys = (where: Filter | undefined, name: string) => candidateKeys(where, name, batch);
/** At most one related row per root row: the link compares the related primary key. */
const single = (target: Target) => target.relatedKey === target.primaryKey;
/** The root keys that related rows match: their own keys on a forward link, or the distinct
 * foreign keys they hold on an inverse link. */
const joinKeys = (target: Target, rows: readonly ObjectRow[]): Key[] =>
    single(target)
        ? rows.map((row) => row.key)
        : [...new Set(rows.map((row) => row.value[target.relatedKey]).filter(key))];

/**
 * Chooses which side of each link to read first, as a join planner flips a join. A link is either
 * resolved related-first, to the root keys its matching related rows name, or checked on each
 * ordered page of roots. Without table statistics, bounded probes of both sides tell a selective
 * side from a broad one, and the first page of roots measures how densely they match.
 *
 * Only ordinary subset reads establish membership. This keeps the plan valid for local snapshots,
 * live demand and the atomic re-evaluation of an offline pin, where every read is also a
 * dependency, so a change to a probe re-plans the query.
 */
export const readRelationships = Effect.fnUntraced(function* <E>(
    reader: QueryReader<E>,
    root: { readonly objectType: string; readonly primaryKey: string },
    scan: Scan,
    targets: readonly Target[],
    error: QueryExecutionOptions<E>["error"],
    relatedReader: (target: Target) => QueryReader<E> = () => reader
): Effect.fn.Return<readonly ObjectRow[], E> {
    if (scan.limit === 0) return [];
    const { objectType } = root;
    // An adapter only owns the rows visible through its particular reader.
    // Matching logical names or schemas give it no rights to another source.
    if (reader.semijoin && targets.every((target) => relatedReader(target) === reader)) {
        const result = yield* reader.semijoin(objectType, scan, targets);
        if (result !== undefined) return result;
    }
    const offset = scan.offset ?? 0;
    const wanted = offset + (scan.limit ?? Infinity);
    const bounded = Number.isFinite(wanted);
    let where = scan.where;
    /** Key sets of resolved links. Rows read before a set was pushed into `where` filter here. */
    const resolved: { readonly target: Target; readonly keys: ReadonlySet<Key> }[] = [];
    /** Sets larger than one membership filter. The first is read in chunks. */
    const large: (typeof resolved)[number][] = [];
    /** Links checked on each page of roots. */
    const pending: Target[] = [];
    /** Root keys known to have a matching related row, or known not to. */
    const known = new Map<Target, Map<Key, boolean>>(targets.map((target) => [target, new Map()]));

    const resolve = (target: Target, keys: readonly Key[]) => {
        if (!keys.length) return false;
        const entry = { target, keys: new Set(keys) };
        resolved.push(entry);
        if (keys.length <= batch) where = restrict(where, keysIn(target.rootKey, keys));
        else large.push(entry);
        return true;
    };
    const related = (target: Target, name: string, values: readonly Key[], limit = values.length) =>
        relatedReader(target).loadSubset(target.objectType, {
            where: restrict(target.where, keysIn(name, values)),
            limit,
        });
    /** A forward lookup finds every match at once. On an inverse link many rows can
     * name the same root. Remove those roots from the next lookup instead of
     * paging through all their children or issuing one query per root. */
    const check = Effect.fnUntraced(function* (target: Target, values: readonly Key[], needed = Infinity) {
        const memo = known.get(target)!;
        let size = batch;
        for (;;) {
            // On the final inverse link the keys are in root order. Once enough
            // matches are known only earlier, still undecided keys can displace them.
            const unknown: Key[] = [];
            let matched = 0;
            for (const value of values) {
                const hit = memo.get(value);
                if (hit === undefined) unknown.push(value);
                else if (hit && ++matched === needed) break;
                if (unknown.length === batch) break;
            }
            if (!unknown.length) break;
            const limit = Math.min(size, unknown.length);
            const rows = yield* related(target, target.relatedKey, unknown, limit);
            const matches = joinKeys(target, rows);
            for (const value of matches) memo.set(value, true);
            if (single(target) || rows.length < limit) {
                for (const value of unknown) if (!memo.has(value)) memo.set(value, false);
                size = batch;
                continue;
            }
            if (!unknown.some((value) => memo.has(value)))
                return yield* Effect.fail(
                    error({ kind: "InvalidResponse", message: "No related row matched the requested keys." })
                );
            // Shrink the next read if a few roots filled this one.
            size = Math.min(batch, matches.length * 2);
        }
        return values.filter((value) => memo.get(value));
    });
    const relatedWhere = (target: Target) =>
        single(target) ? target.where : restrict(target.where, ne(field(target.relatedKey), undefined));
    /** The root keys of every matching related row, if at most `limit` related rows match. */
    const probe = Effect.fnUntraced(function* (target: Target, limit: number) {
        const rows = yield* relatedReader(target).loadSubset(target.objectType, {
            where: relatedWhere(target),
            limit: limit + 1,
        });
        // Even a probe that fills up proves that its rows match.
        const keys = joinKeys(target, rows);
        for (const value of keys) known.get(target)!.set(value, true);
        return rows.length <= limit ? keys : undefined;
    });
    const stalled = () =>
        Effect.fail(
            error({ kind: "InvalidResponse", message: "A related query page did not advance its cursor." })
        );
    /** Every matching related row, page by page, for an explicit flip. */
    const enumerate = Effect.fnUntraced(function* (target: Target) {
        const keys = new Set<Key>();
        let after: Scan["after"];
        for (;;) {
            const rows = yield* relatedReader(target).loadSubset(target.objectType, {
                where: relatedWhere(target),
                after,
                limit: batch,
            });
            for (const value of joinKeys(target, rows)) keys.add(value);
            if (rows.length < batch) return [...keys];
            const last = rows.at(-1)!;
            if (after && !afterCursor(last, { after })) return yield* stalled();
            after = cursorOf(last, {});
        }
    });
    /** Distinct foreign keys the roots reference: a hint, then verified by ordinary reads. */
    const referenced = Effect.fnUntraced(function* (fk: string) {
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
    /** Resolve a broad link after all: by the keys roots reference, or by a larger probe. */
    const flip = Effect.fnUntraced(function* (target: Target) {
        const ids = single(target) ? yield* referenced(target.rootKey) : undefined;
        return ids ? yield* check(target, ids) : yield* probe(target, batch);
    });
    /** One ordered page of roots after a cursor. A large key set reads a page per chunk and merges them. */
    const page = Effect.fnUntraced(function* (after: Scan["after"], limit?: number) {
        const split = large[0];
        if (!split)
            return yield* reader.loadSubset(objectType, { where, orderBy: scan.orderBy, after, limit });
        const pages = yield* Effect.forEach(
            chunks([...split.keys]),
            (keys) =>
                reader.loadSubset(objectType, {
                    where: restrict(where, keysIn(split.target.rootKey, keys)),
                    orderBy: scan.orderBy,
                    after,
                    limit,
                }),
            { concurrency: 4 }
        );
        return uniqueRows(pages.flat().sort((a, b) => compareRows(a, b, scan))).slice(0, limit);
    });
    const member = (row: ObjectRow) =>
        resolved.every(({ target, keys }) => {
            const value = row.value[target.rootKey];
            return key(value) && keys.has(value);
        });
    const found = new Map<Key, ObjectRow>();
    /** The rows of an ordered page that every link matches. */
    const matching = Effect.fnUntraced(function* (rows: readonly ObjectRow[]) {
        let remaining = rows.filter((row) => !found.has(row.key) && member(row));
        for (const target of pending) {
            if (!remaining.length) break;
            const reference = (row: ObjectRow) => row.value[target.rootKey];
            const ids = [...new Set(remaining.map(reference).filter(key))];
            const needed = target === pending.at(-1) && !single(target) ? wanted - found.size : Infinity;
            const matches = new Set(yield* check(target, ids, needed));
            remaining = remaining.filter((row) => {
                const id = reference(row);
                return key(id) && matches.has(id);
            });
        }
        return remaining;
    });

    // Keys that need no planning read. A filter on the related primary key bounds the related rows,
    // a scalar lookup when it names one. On a forward link, the root's own filter can name the
    // foreign keys instead. Both rewrite the link as a filter on the root key.
    const open: Target[] = [];
    for (const target of targets) {
        if (target.flip === false) {
            open.push(target);
            continue;
        }
        const values = single(target)
            ? (allowedKeys(where, target.rootKey) ?? allowedKeys(target.where, target.primaryKey))
            : undefined;
        const pinned = single(target) ? undefined : allowedKeys(target.where, target.primaryKey);
        if (values) {
            if (!resolve(target, yield* check(target, values))) return [];
        } else if (pinned) {
            if (!resolve(target, joinKeys(target, yield* related(target, target.primaryKey, pinned))))
                return [];
        } else open.push(target);
    }
    // The root's own filter on its primary key bounds the roots, so they are read first.
    const roots = allowedKeys(scan.where, root.primaryKey);
    const estimate = (type: string, predicate: Filter | undefined, source = reader) => {
        const rows = source.estimateRows?.(type, { where: predicate });
        return rows !== undefined && Number.isFinite(rows) && rows >= 0 ? rows : Infinity;
    };
    const rootRows =
        roots || !open.some((t) => t.flip === undefined) ? Infinity : estimate(objectType, where);
    const auto: Target[] = [];
    for (const target of open) {
        if (target.flip === true) {
            if (!resolve(target, yield* enumerate(target))) return [];
        } else if (target.flip === false || roots) pending.push(target);
        else {
            // Avoid a speculative read of the broad side when one side is
            // predicted to fit in a probe. A stale estimate only costs reads.
            const relatedRows = estimate(target.objectType, relatedWhere(target), relatedReader(target));
            if (rootRows <= small && rootRows <= relatedRows) pending.push(target);
            else if (relatedRows <= small) {
                const keys = yield* probe(target, small);
                if (keys === undefined) pending.push(target);
                else if (!resolve(target, keys)) return [];
            } else auto.push(target);
        }
    }

    // Probe the related sides and the roots. A side that fits its probe is selective and is read
    // first. A bounded window probes both sides at once. An unbounded read, such as a download,
    // reads roots only once a related side turns out to be broad, since it keeps every row it reads.
    const size = bounded ? Math.min(batch, Math.max(small, wanted)) : small;
    let first: readonly ObjectRow[] | undefined;
    if (auto.length) {
        const probes = Effect.forEach(auto, (target) => probe(target, small), { concurrency: "unbounded" });
        const [keys, rows] = bounded
            ? yield* Effect.all([probes, page(scan.after, size + 1)], { concurrency: "unbounded" })
            : [yield* probes, undefined];
        const broad: Target[] = [];
        for (const [i, target] of auto.entries()) {
            const ids = keys[i];
            if (!ids) broad.push(target);
            else if (!resolve(target, ids)) return [];
        }
        first = broad.length ? (rows ?? (yield* page(scan.after, size + 1))) : rows;
        const exhausted = first !== undefined && first.length <= size;
        pending.push(...broad);
        if (first && pending.length && !exhausted) {
            // Both sides are broad. Keep reading roots while they match densely enough to fill the
            // window within another page. Otherwise read the related side first after all.
            const density = bounded ? (yield* matching(first)).length / first.length : 0;
            const expected = density ? (wanted - density * first.length) / density : Infinity;
            if (expected > batch) {
                for (const target of broad) {
                    const ids = yield* flip(target);
                    if (!ids) continue;
                    if (!resolve(target, ids)) return [];
                    pending.splice(pending.indexOf(target), 1);
                }
            }
        }
        if (first && !pending.length) {
            // The first page of roots is an ordered prefix, so its matches can already fill the window.
            const prefix = first.filter(member);
            if (exhausted || prefix.length >= wanted) return prefix.slice(offset, wanted);
            first = undefined;
        }
    }
    if (!pending.length && large.length <= 1) {
        if (!large.length) return yield* reader.loadSubset(objectType, { ...scan, where });
        return (yield* page(scan.after, bounded ? wanted : undefined)).slice(offset, wanted);
    }

    // Read the roots in order and check the links on each page. Count the offset and limit
    // across matches, never across raw source rows.
    let after = scan.after;
    let scanned = 0;
    let limit = size + 1;
    for (;;) {
        const rows = first ?? (yield* page(after, limit));
        first = undefined;
        for (const row of yield* matching(rows)) found.set(row.key, row);
        scanned += rows.length;
        if (found.size >= wanted || rows.length < limit) break;
        const last = rows.at(-1)!;
        if (after && !afterCursor(last, { orderBy: scan.orderBy, after })) return yield* stalled();
        after = cursorOf(last, scan);
        // Size the next page by the density so far, so that a dense window needs one more read.
        limit =
            bounded && found.size
                ? Math.min(
                      batch,
                      Math.max(small, Math.ceil(((wanted - found.size) * scanned * 1.25) / found.size))
                  )
                : batch;
    }
    return [...found.values()].slice(offset, wanted);
});
