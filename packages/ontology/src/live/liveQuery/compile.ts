/**
 * Compiles a root query (party-stack query IR) to a TanStack DB live query over a LiveOntology's
 * collections. This is `LiveOntology.liveQuery`'s implementation detail: callers never see TanStack
 * DB, and this compiler goes away when the replica evaluates live queries itself.
 *
 * Supported: object-type and link sources; where; to-one subselections (left joins); to-many
 * subselections (`toArray` includes, with their own where, order and page); aggregates over a
 * row's links; groupBy with count, sum, avg, min and max, including `where`-filtered aggregates;
 * order by row expressions or, in a grouped query, by a selected value; limit and offset; struct
 * fields. Anything else (exists, lookups in expressions, time buckets, distinct counts,
 * percentiles, selectCase, now) fails with an `UnsupportedQueryError` rather than reading more
 * than the query declares.
 *
 * Two rewrites keep common screens cheap:
 * - A row's aggregate over a link (a project's open issue count) is one grouped query, joined
 *   back by the link's key, instead of an aggregate kept per parent row.
 * - A paged query whose filter and order read only its own row takes its page first, and joins
 *   and includes only the rows on the page.
 */
import { resolveRelatedLink } from "@party-stack/ontology-spec/utils";
import {
    add,
    and,
    avg,
    caseWhen,
    coalesce,
    concat,
    count,
    divide,
    eq,
    gt,
    gte,
    ilike,
    inArray,
    isNull,
    isUndefined,
    length,
    like,
    lt,
    lte,
    materialize,
    max,
    min,
    multiply,
    not,
    or,
    subtract,
    sum,
    toArray,
} from "@tanstack/db";
import type {
    Expression,
    LinkTypeDef,
    OntologyIR,
    Query,
    QueryFieldSelection,
} from "@party-stack/ontology-spec";
import type { Collection, InitialQueryBuilder, QueryBuilder } from "@tanstack/db";

/** Marks a joined to-one row in results; `liveQuery` replaces a row whose mark is missing with `undefined`. */
export const JOINED = "~joined";

export class UnsupportedQueryError extends Error {
    override readonly name = "UnsupportedQueryError";
}

export interface LiveQueryCompileEnvironment {
    readonly ir: Pick<OntologyIR, "linkTypes" | "objectTypes">;
    /** The live collection for an object type. */
    readonly collection: (objectType: string) => Collection<any, any, any>;
    readonly inputs: Readonly<Record<string, unknown>>;
    readonly context?: Readonly<Record<string, unknown>>;
}

type AnyBuilder = QueryBuilder<any>;
type Refs = Record<string, any>;
type Rows = Map<string, string>;
interface Scope {
    /** Object type by binding. */
    readonly rows: Rows;
    /** A grouped query's binding and its keys' expressions, by key name. */
    readonly group?: { readonly binding: string; readonly keys: ReadonlyMap<string, Expression> };
}
interface Link {
    readonly to: string;
    readonly cardinality: "one" | "many";
    /** The property on the starting row compared with `toKey` on the reached row. */
    readonly fromKey: string;
    readonly toKey: string;
}

const unsupported = (what: string): never => {
    throw new UnsupportedQueryError(`${what} is not supported in live queries yet.`);
};

const primaryKey = (env: LiveQueryCompileEnvironment, objectType: string) => {
    const type = env.ir.objectTypes.find((t) => t.name === objectType);
    if (!type) throw new UnsupportedQueryError(`Unknown object type ${JSON.stringify(objectType)}.`);
    return type.primaryKey;
};

/** A link followed from `from`, as the join it needs. */
export function resolveJoin(env: LiveQueryCompileEnvironment, from: string, name: string): Link {
    const link = resolveRelatedLink(env.ir, from as never, name as never) as LinkTypeDef | undefined;
    if (!link) throw new UnsupportedQueryError(`${from} has no link named ${JSON.stringify(name)}.`);
    // The source holds the foreign key; following it from the source reaches one target.
    if (link.source.objectType === from && link.target.name === name)
        return {
            to: link.target.objectType,
            cardinality: "one",
            fromKey: link.foreignKey,
            toKey: primaryKey(env, link.target.objectType),
        };
    return {
        to: link.source.objectType,
        cardinality: link.cardinality === "many" ? "many" : "one",
        fromKey: primaryKey(env, from),
        toKey: link.foreignKey,
    };
}

const isMissing = (expression: Expression) =>
    expression.kind === "literal" &&
    (expression.value.value === undefined || expression.value.value === null);

/** The bindings an expression reads. */
function bindingsOf(value: unknown, into = new Set<string>()): Set<string> {
    if (Array.isArray(value)) for (const item of value) bindingsOf(item, into);
    else if (value && typeof value === "object") {
        const node = value as { kind?: unknown; value?: { name?: unknown } };
        if (node.kind === "localReference" && typeof node.value?.name === "string") into.add(node.value.name);
        for (const child of Object.values(value)) bindingsOf(child, into);
    }
    return into;
}
const readsOnly = (expressions: readonly unknown[], binding: string) =>
    [...bindingsOf(expressions)].every((name) => name === binding);

const aggregateKinds = new Set(["count", "sum", "avg", "min", "max"]);

/** Compiles one root query to a TanStack DB query function. */
export function compileLiveQuery(
    query: Query,
    env: LiveQueryCompileEnvironment,
    cardinality: "one" | "many" = "many"
): (q: InitialQueryBuilder) => AnyBuilder {
    return (q) => {
        const built = build(q, query, env, { rows: new Map() }, undefined);
        return cardinality === "one" ? built.findOne() : built;
    };
}

function build(
    q: InitialQueryBuilder,
    query: Query,
    env: LiveQueryCompileEnvironment,
    outer: Scope,
    outerRefs: Refs | undefined
): AnyBuilder {
    const binding = query.from.binding;
    const source = query.from.source;
    let objectType: string;
    let correlation: ((refs: Refs) => unknown) | undefined;
    if (source.related) {
        const parent = source.related.source;
        const parentType = parent.kind === "localReference" ? outer.rows.get(parent.value.name) : undefined;
        if (!parentType || parent.kind !== "localReference")
            return unsupported("A related source that doesn't start at an enclosing row");
        const link = resolveJoin(env, parentType, source.related.link);
        objectType = link.to;
        const parentBinding = parent.value.name;
        // A related source correlates with its parent row through the link's keys.
        correlation = (refs) => eq(refs[binding][link.toKey], refs[parentBinding][link.fromKey]);
    } else {
        if (!source.objectType) return unsupported("A query without an object type");
        objectType = source.objectType;
    }
    const rows: Rows = new Map(outer.rows).set(binding, objectType);
    const withOuter = (refs: Refs): Refs => (outerRefs ? { ...outerRefs, ...refs } : refs);
    const grouped = Boolean(query.groupBy);
    const keys = new Map<string, Expression>(query.groupBy?.keys.map((key) => [key.name, key.expression]));
    const scope: Scope = {
        rows,
        ...(query.groupBy ? { group: { binding: query.groupBy.binding, keys } } : {}),
    };

    const orderBy = (builder: AnyBuilder): AnyBuilder => {
        for (const order of query.orderBy ?? []) {
            const direction = {
                direction: order.direction ?? "asc",
                ...(order.nulls ? { nulls: order.nulls } : {}),
            };
            if (grouped) {
                // Grouped results order by a selected value: find the field that computes it.
                const selected = query.select.find(
                    (s) =>
                        s.kind === "field" &&
                        JSON.stringify(s.value.expression) === JSON.stringify(order.expression)
                );
                if (!selected || selected.kind !== "field")
                    return unsupported("Ordering groups by a value that isn't selected");
                builder = builder.orderBy(
                    ({ $selected }: Refs) => $selected[selected.value.name],
                    direction as never
                ) as AnyBuilder;
            } else
                builder = builder.orderBy(
                    (refs: Refs) => compileExpression(order.expression, withOuter(refs), env, scope),
                    direction as never
                ) as AnyBuilder;
        }
        // TanStack DB windows only ordered results; order by identity when the query doesn't.
        if (query.page && !query.orderBy?.length && !grouped) {
            const key = primaryKey(env, objectType);
            builder = builder.orderBy((refs: Refs) => refs[binding][key]) as AnyBuilder;
        }
        return builder;
    };
    const page = (builder: AnyBuilder): AnyBuilder => {
        if (query.page?.after) unsupported("Cursor pages");
        if (query.page?.offset !== undefined) builder = builder.offset(query.page.offset) as AnyBuilder;
        if (query.page?.limit !== undefined) builder = builder.limit(query.page.limit) as AnyBuilder;
        return builder;
    };
    const filter = (builder: AnyBuilder): AnyBuilder =>
        correlation || query.where
            ? (builder.where((refs: Refs) => {
                  const all = withOuter(refs);
                  const parts = [
                      ...(correlation ? [correlation(all)] : []),
                      ...(query.where ? [compileExpression(query.where, all, env, scope)] : []),
                  ];
                  return parts.length === 1 ? parts[0] : and(parts[0], parts[1]);
              }) as AnyBuilder)
            : builder;

    // A root page whose filter and order read only its own row is taken first; joins and
    // includes then run over the page's rows only.
    const pageFirst =
        !outerRefs &&
        !grouped &&
        query.page?.limit !== undefined &&
        query.select.some((s) => s.kind === "sub") &&
        readsOnly([query.where ?? null, ...(query.orderBy ?? []).map((o) => o.expression)], binding);
    let builder: AnyBuilder = pageFirst
        ? (q.from({
              [binding]: page(
                  orderBy(filter(q.from({ [binding]: env.collection(objectType) }) as AnyBuilder))
              ),
          }) as AnyBuilder)
        : (q.from({ [binding]: env.collection(objectType) }) as AnyBuilder);

    // To-one subselections become left joins, so a row and what it links to are one result. A
    // row's aggregate over a link becomes one grouped query joined back by the link's key.
    /** Joined to-one rows, with the key that is missing when the link reaches nothing. */
    const joins = new Map<string, string>();
    const aggregates = new Map<
        Query,
        { alias: string; fields: readonly string[]; counts: ReadonlySet<string> }
    >();
    const collectJoins = (selections: Query["select"]) => {
        for (const selection of selections) {
            if (selection.kind !== "sub" || selection.value.cardinality !== "one") continue;
            const sub = selection.value.query;
            const related = sub.from.source.related;
            if (!related || related.source.kind !== "localReference") continue;
            const parentBinding = related.source.value.name;
            const parentType = rows.get(parentBinding);
            if (!parentType) continue;
            const link = resolveJoin(env, parentType, related.link);
            const subBinding = sub.from.binding;
            if (link.cardinality === "one") {
                if (sub.where || sub.orderBy || sub.groupBy)
                    unsupported("A filtered or ordered to-one subselection");
                rows.set(subBinding, link.to);
                joins.set(subBinding, link.toKey);
                builder = builder.leftJoin({ [subBinding]: env.collection(link.to) }, (refs: Refs) =>
                    eq(refs[parentBinding][link.fromKey], refs[subBinding][link.toKey])
                ) as AnyBuilder;
                collectJoins(sub.select);
                continue;
            }
            const fields = sub.select.filter((s) => s.kind === "field");
            if (
                // `aggregate()` groups by no keys: one group per parent row.
                sub.groupBy?.keys.length ||
                sub.orderBy ||
                sub.page ||
                fields.length !== sub.select.length ||
                !fields.every((s) => aggregateKinds.has(s.value.expression.kind)) ||
                !readsOnly([sub.where ?? null, ...fields.map((s) => s.value.expression)], subBinding)
            )
                continue;
            const alias = `__aggregate${aggregates.size}`;
            const subScope: Scope = { rows: new Map([[subBinding, link.to]]) };
            let groups = q.from({ [subBinding]: env.collection(link.to) }) as AnyBuilder;
            if (sub.where)
                groups = groups.where((refs: Refs) =>
                    compileExpression(sub.where!, refs, env, subScope)
                ) as AnyBuilder;
            groups = groups
                .groupBy((refs: Refs) => refs[subBinding][link.toKey])
                .select((refs: Refs) => ({
                    __key: refs[subBinding][link.toKey],
                    ...Object.fromEntries(
                        fields.map((s) => [
                            s.value.name,
                            compileExpression(s.value.expression, refs, env, subScope),
                        ])
                    ),
                })) as AnyBuilder;
            builder = builder.leftJoin({ [alias]: groups }, (refs: Refs) =>
                eq(refs[parentBinding][link.fromKey], refs[alias].__key)
            ) as AnyBuilder;
            aggregates.set(sub, {
                alias,
                fields: fields.map((s) => s.value.name),
                counts: new Set(
                    fields.filter((s) => s.value.expression.kind === "count").map((s) => s.value.name)
                ),
            });
        }
    };
    collectJoins(query.select);

    if (!pageFirst) builder = filter(builder);
    if (grouped && keys.size)
        builder = builder.groupBy((refs: Refs) =>
            [...keys.values()].map((key) => compileExpression(key, withOuter(refs), env, scope))
        ) as AnyBuilder;

    builder = builder.select((refs: Refs) => {
        const all = withOuter(refs);
        const selectInto = (target: Record<string, unknown>, selections: Query["select"]) => {
            for (const selection of selections) {
                switch (selection.kind) {
                    case "field":
                        target[selection.value.name] = compileSelected(selection.value, all, env, scope);
                        break;
                    case "sub": {
                        const sub = selection.value.query;
                        const aggregate = aggregates.get(sub);
                        const joinedKey = joins.get(sub.from.binding);
                        if (joinedKey !== undefined) {
                            // Marked with the joined row's key, so a link that reaches nothing reads
                            // as no object rather than one with missing fields (see `liveQuery.ts`).
                            const nested: Record<string, unknown> = {
                                [JOINED]: all[sub.from.binding][joinedKey],
                            };
                            selectInto(nested, sub.select);
                            target[selection.value.name] = nested;
                        } else if (aggregate) {
                            // A parent without linked rows has no group: its counts are zero.
                            target[selection.value.name] = Object.fromEntries([
                                // Always present, so the object is too (see `liveQuery.ts`).
                                [JOINED, true],
                                ...aggregate.fields.map((name) => {
                                    const value = all[aggregate.alias][name];
                                    return [name, aggregate.counts.has(name) ? coalesce(value, 0) : value];
                                }),
                            ]);
                        } else {
                            // Other nested queries are TanStack DB includes: a list, or one row
                            // (an aggregate, or `first()`), kept live per parent row.
                            const nested = build(q, sub, env, { rows: scope.rows }, all);
                            target[selection.value.name] =
                                selection.value.cardinality === "many"
                                    ? toArray(nested as never)
                                    : materialize(nested.findOne() as never);
                        }
                        break;
                    }
                    case "selectCase":
                        unsupported("selectCase");
                }
            }
        };
        const result: Record<string, unknown> = {};
        selectInto(result, query.select);
        return result;
    }) as AnyBuilder;

    // A page taken first keeps its order; the rest are ordered and paged here.
    builder = orderBy(builder);
    return pageFirst ? builder : page(builder);
}

/** A selected value: a struct becomes a nested object, anything else an expression. */
function compileSelected(
    field: QueryFieldSelection,
    refs: Refs,
    env: LiveQueryCompileEnvironment,
    scope: Scope
): unknown {
    const struct = (expression: Expression): unknown =>
        expression.kind === "struct"
            ? Object.fromEntries(expression.value.fields.map((f) => [f.name, struct(f.value)]))
            : compileExpression(expression, refs, env, scope);
    return struct(field.expression);
}

const call = (f: unknown, ...args: unknown[]) => (f as (...a: unknown[]) => unknown)(...args);

/** Lowers an IR expression to a TanStack DB expression over `refs`. */
function compileExpression(
    expression: Expression,
    refs: Refs,
    env: LiveQueryCompileEnvironment,
    scope: Scope
): any {
    const c = (e: Expression) => compileExpression(e, refs, env, scope);
    switch (expression.kind) {
        case "literal":
            return expression.value.value;
        case "inputReference":
            return env.inputs[expression.value.name];
        case "contextReference":
            return env.context?.[expression.value.name];
        case "localReference": {
            const ref = refs[expression.value.name];
            if (ref === undefined) unsupported(`The binding ${expression.value.name}`);
            return ref;
        }
        case "getAt": {
            const { source, path } = expression.value;
            if (source.kind === "localReference" && scope.group?.binding === source.value.name) {
                const key = path[0] !== undefined ? scope.group.keys.get(path[0]) : undefined;
                if (!key || path.length > 1) return unsupported("A group read other than one of its keys");
                return c(key);
            }
            let current = c(source);
            for (const key of path) current = current[key];
            return current;
        }
        case "eq":
        case "ne": {
            const { left, right } = expression.value;
            const missing = isMissing(right) ? left : isMissing(left) ? right : undefined;
            const test = missing ? or(isUndefined(c(missing)), isNull(c(missing))) : eq(c(left), c(right));
            return expression.kind === "eq" ? test : not(test);
        }
        case "lt":
            return lt(c(expression.value.left), c(expression.value.right));
        case "lte":
            return lte(c(expression.value.left), c(expression.value.right));
        case "gt":
            return gt(c(expression.value.left), c(expression.value.right));
        case "gte":
            return gte(c(expression.value.left), c(expression.value.right));
        case "in":
            return inArray(c(expression.value.left), c(expression.value.right));
        case "like":
            return like(c(expression.value.left), c(expression.value.right));
        case "ilike":
            return ilike(c(expression.value.left), c(expression.value.right));
        case "add":
            return add(c(expression.value.left), c(expression.value.right));
        case "subtract":
            return subtract(c(expression.value.left), c(expression.value.right));
        case "multiply":
            return multiply(c(expression.value.left), c(expression.value.right));
        case "divide":
            return divide(c(expression.value.left), c(expression.value.right));
        case "and":
        case "or": {
            const parts = expression.value.expressions.map(c);
            if (parts.length === 0) return expression.kind === "and";
            if (parts.length === 1) return parts[0];
            return (expression.kind === "and" ? and : or)(parts[0], parts[1], ...parts.slice(2));
        }
        case "not":
            return not(c(expression.value.expression));
        case "concat":
            return concat(...expression.value.expressions.map(c));
        case "coalesce":
            return call(coalesce, ...expression.value.expressions.map(c));
        case "length":
            return length(c(expression.value.expression));
        case "case": {
            const args = expression.value.branches.flatMap((b) => [c(b.condition), c(b.result)]);
            const otherwise = expression.value.else;
            return call(caseWhen, ...args, ...(isMissing(otherwise) ? [] : [c(otherwise)]));
        }
        case "count": {
            const { expression: value, distinct, where } = expression.value;
            if (distinct) return unsupported("count(distinct)");
            const [row, objectType] = [...scope.rows][0]!;
            const counted = value ? c(value) : refs[row][primaryKey(env, objectType)];
            return count(where ? call(caseWhen, c(where), counted) : counted);
        }
        case "sum":
        case "avg":
        case "min":
        case "max": {
            const aggregate = { sum, avg, min, max }[expression.kind] as (value: unknown) => unknown;
            const { expression: value, where } = expression.value;
            return aggregate(where ? call(caseWhen, c(where), c(value)) : c(value));
        }
        default:
            return unsupported(expression.kind);
    }
}
