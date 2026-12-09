/**
 * Compiles a document's queries (party-stack query IR) to TanStack DB live queries over the
 * LiveOntology's collections. This is an implementation detail of the host: documents never see
 * TanStack DB, and the compiler goes away when party-stack's own reactive query engine replaces
 * it.
 *
 * Supported: object-type and link sources; where; to-one sub selections (left joins); to-many sub
 * selections (`toArray` includes, with their own where, order and page); groupBy with count, sum,
 * avg, min and max, including `where`-filtered aggregates; order by row expressions or, in a
 * grouped query, by a selected value; limit and offset; struct fields. Anything else (exists,
 * lookups in expressions, time buckets, distinct counts, percentiles, selectCase) fails to
 * compile with an `UnsupportedQueryError`, rather than silently reading more than declared.
 */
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
import { resolveLink } from "./links.js";
import type { Expression, OntologyIR, Query, QueryFieldSelection } from "@party-stack/ontology-spec";
import type { Collection, InitialQueryBuilder, QueryBuilder } from "@tanstack/db";

export class UnsupportedQueryError extends Error {
    override readonly name = "UnsupportedQueryError";
}

export interface TanstackCompileEnvironment {
    /** Each ontology's definition, keyed as `source.ontology` names it; `""` is the main one. */
    readonly ontologies: Readonly<Record<string, Pick<OntologyIR, "linkTypes" | "objectTypes">>>;
    /** The live collection for an object type. */
    readonly collection: (ontology: string, objectType: string) => Collection<any, any, any>;
    /** Input values. Changing one recompiles the query (TanStack DB pools equal queries). */
    readonly inputs: Readonly<Record<string, unknown>>;
    readonly context?: Readonly<Record<string, unknown>>;
    readonly now?: () => unknown;
}

type AnyBuilder = QueryBuilder<any>;
type Refs = Record<string, any>;
interface Row {
    readonly ontology: string;
    readonly objectType: string;
}
interface Scope {
    readonly rows: ReadonlyMap<string, Row>;
    /** A grouped query's binding and its keys' expressions, by key name. */
    readonly group?: { readonly binding: string; readonly keys: ReadonlyMap<string, Expression> };
}

const unsupported = (what: string): never => {
    throw new UnsupportedQueryError(`${what} is not supported by the TanStack DB compiler yet.`);
};

const isMissing = (expression: Expression) =>
    expression.kind === "literal" &&
    (expression.value.value === undefined || expression.value.value === null);

/** Compiles one root query to a TanStack DB query function, for `useLiveQuery` or a live collection. */
export function compileQuery(
    query: Query,
    env: TanstackCompileEnvironment,
    options: { readonly cardinality?: "one" | "many" } = {}
): (q: InitialQueryBuilder) => AnyBuilder {
    return (q) => {
        const built = build(q, query, env, { rows: new Map() }, undefined);
        return options.cardinality === "one" ? built.findOne() : built;
    };
}

/** The live collection a source reads, and the row type it binds. */
function sourceOf(query: Query, env: TanstackCompileEnvironment, scope: Scope) {
    const source = query.from.source;
    if (source.related) {
        const parent = source.related.source;
        const parentRow = parent.kind === "localReference" ? scope.rows.get(parent.value.name) : undefined;
        if (!parentRow) return unsupported("A related source that doesn't start at an enclosing row");
        const ontology = env.ontologies[parentRow.ontology];
        if (!ontology) throw new Error(`Unknown ontology ${JSON.stringify(parentRow.ontology)}.`);
        const link = resolveLink(ontology, parentRow.objectType, source.related.link);
        return {
            row: { ontology: parentRow.ontology, objectType: link.to },
            collection: env.collection(parentRow.ontology, link.to),
            link,
            parentBinding: (parent as Extract<Expression, { kind: "localReference" }>).value.name,
        };
    }
    if (!source.objectType) return unsupported("A query without an object type");
    const ontology = source.ontology ?? "";
    return {
        row: { ontology, objectType: source.objectType },
        collection: env.collection(ontology, source.objectType),
    };
}

function build(
    q: InitialQueryBuilder,
    query: Query,
    env: TanstackCompileEnvironment,
    outer: Scope,
    outerRefs: Refs | undefined
): AnyBuilder {
    const binding = query.from.binding;
    const source = sourceOf(query, env, outer);
    const rows = new Map(outer.rows).set(binding, source.row);
    let builder: AnyBuilder = q.from({ [binding]: source.collection }) as AnyBuilder;

    // To-one subselections become left joins, so a row and what it links to are one result.
    const joins = new Map<string, Query>();
    const collectJoins = (selections: Query["select"], scopeRows: Map<string, Row>) => {
        for (const selection of selections) {
            if (selection.kind !== "sub" || selection.value.cardinality !== "one") continue;
            const sub = selection.value.query;
            const related = sub.from.source.related;
            if (
                !related ||
                related.source.kind !== "localReference" ||
                !scopeRows.has(related.source.value.name)
            )
                continue;
            const parent = scopeRows.get(related.source.value.name)!;
            const link = resolveLink(env.ontologies[parent.ontology]!, parent.objectType, related.link);
            if (link.cardinality !== "one") continue;
            if (sub.where || sub.orderBy || sub.groupBy)
                unsupported("A filtered or ordered to-one subselection");
            const target = { ontology: parent.ontology, objectType: link.to };
            scopeRows.set(sub.from.binding, target);
            joins.set(sub.from.binding, sub);
            const parentBinding = related.source.value.name;
            builder = builder.leftJoin(
                { [sub.from.binding]: env.collection(target.ontology, target.objectType) },
                (refs: Refs) => eq(refs[parentBinding][link.fromKey], refs[sub.from.binding][link.toKey])
            ) as AnyBuilder;
            collectJoins(sub.select, scopeRows);
        }
    };
    collectJoins(query.select, rows);

    const keys = new Map<string, Expression>();
    const scope: Scope = {
        rows,
        ...(query.groupBy ? { group: { binding: query.groupBy.binding, keys } } : {}),
    };
    for (const key of query.groupBy?.keys ?? []) keys.set(key.name, key.expression);
    const withOuter = (refs: Refs): Refs => (outerRefs ? { ...outerRefs, ...refs } : refs);

    // A related source correlates with its parent row through the link's keys.
    const correlation =
        "link" in source && source.link
            ? (refs: Refs) =>
                  eq(
                      refs[binding][source.link.toKey],
                      withOuter(refs)[source.parentBinding][source.link.fromKey]
                  )
            : undefined;
    const where = query.where;
    if (correlation || where)
        builder = builder.where((refs: Refs) => {
            const all = withOuter(refs);
            const parts = [
                ...(correlation ? [correlation(refs)] : []),
                ...(where ? [compileExpression(where, all, env, scope)] : []),
            ];
            return parts.length === 1 ? parts[0] : and(parts[0], parts[1]);
        }) as AnyBuilder;

    const grouped = Boolean(query.groupBy);
    if (grouped && keys.size)
        builder = builder.groupBy((refs: Refs) =>
            [...keys.values()].map((key) => compileExpression(key, withOuter(refs), env, scope))
        ) as AnyBuilder;

    const fields = query.select.filter((s): s is Extract<typeof s, { kind: "field" }> => s.kind === "field");
    builder = builder.select((refs: Refs) => {
        const all = withOuter(refs);
        const result: Record<string, unknown> = {};
        const selectInto = (target: Record<string, unknown>, selections: Query["select"]) => {
            for (const selection of selections) {
                switch (selection.kind) {
                    case "field":
                        target[selection.value.name] = compileSelected(selection.value, all, env, scope);
                        break;
                    case "sub": {
                        const sub = selection.value.query;
                        if (joins.has(sub.from.binding)) {
                            const nested: Record<string, unknown> = {};
                            selectInto(nested, sub.select);
                            target[selection.value.name] = nested;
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
        selectInto(result, query.select);
        return result;
    }) as AnyBuilder;

    for (const order of query.orderBy ?? []) {
        const direction = {
            direction: order.direction ?? "asc",
            ...(order.nulls ? { nulls: order.nulls } : {}),
        };
        if (grouped) {
            // Grouped results order by a selected value: find the field that computes it.
            const selected = fields.find(
                (field) => JSON.stringify(field.value.expression) === JSON.stringify(order.expression)
            );
            if (!selected) unsupported("Ordering groups by a value that isn't selected");
            builder = builder.orderBy(
                ({ $selected }: Refs) => $selected[selected!.value.name],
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
        const type = env.ontologies[source.row.ontology]?.objectTypes.find(
            (t) => t.name === source.row.objectType
        );
        if (type) builder = builder.orderBy((refs: Refs) => refs[binding][type.primaryKey]) as AnyBuilder;
    }
    if (query.page?.after) unsupported("Cursor pages");
    if (query.page?.offset !== undefined) builder = builder.offset(query.page.offset) as AnyBuilder;
    if (query.page?.limit !== undefined) builder = builder.limit(query.page.limit) as AnyBuilder;
    return builder;
}

/** A selected value: a struct becomes a nested object, anything else an expression. */
function compileSelected(
    field: QueryFieldSelection,
    refs: Refs,
    env: TanstackCompileEnvironment,
    scope: Scope
): unknown {
    const struct = (expression: Expression): unknown =>
        expression.kind === "struct"
            ? Object.fromEntries(expression.value.fields.map((f) => [f.name, struct(f.value)]))
            : compileExpression(expression, refs, env, scope);
    return struct(field.expression);
}

/** Lowers an IR expression to a TanStack DB expression over `refs`. */
export function compileExpression(
    expression: Expression,
    refs: Refs,
    env: TanstackCompileEnvironment,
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
        case "now":
            return env.now ? env.now() : unsupported("now() without a clock");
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
            return (coalesce as (...values: unknown[]) => unknown)(...expression.value.expressions.map(c));
        case "length":
            return length(c(expression.value.expression));
        case "case": {
            const args = expression.value.branches.flatMap((b) => [c(b.condition), c(b.result)]);
            const otherwise = expression.value.else;
            return (caseWhen as (...a: unknown[]) => unknown)(
                ...args,
                ...(isMissing(otherwise) ? [] : [c(otherwise)])
            );
        }
        case "count": {
            const { expression: value, distinct, where } = expression.value;
            if (distinct) return unsupported("count(distinct)");
            const row = [...scope.rows.keys()][0]!;
            const rowType = scope.rows.get(row)!;
            const primaryKey = env.ontologies[rowType.ontology]!.objectTypes.find(
                (t) => t.name === rowType.objectType
            )!.primaryKey;
            const counted = value ? c(value) : refs[row][primaryKey];
            return count(where ? (caseWhen as (...a: unknown[]) => unknown)(c(where), counted) : counted);
        }
        case "sum":
        case "avg":
        case "min":
        case "max": {
            const aggregate = { sum, avg, min, max }[expression.kind] as (value: unknown) => unknown;
            const { expression: value, where } = expression.value;
            return aggregate(
                where ? (caseWhen as (...a: unknown[]) => unknown)(c(where), c(value)) : c(value)
            );
        }
        default:
            return unsupported(expression.kind);
    }
}
