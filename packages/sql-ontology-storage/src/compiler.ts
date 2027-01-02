import { likePrefix, likeTokens, type LikeToken } from "@party-stack/ontology-storage";
import {
    keyCode,
    scalarKey,
    caseInsensitiveIndex,
    fieldIndex,
    sizeRanges,
    type Range,
    type StoredIndex,
} from "@party-stack/ontology-storage/driver";
import {
    filterOperand,
    inValues,
    isComparison,
    lengthComparison,
    lengthEmptiness,
    type Field,
    type Filter,
    type FilterOperand,
    type Query,
} from "@party-stack/ontology-storage/tables";
import { nativeComparison, nativeMembership, operators, scalarLiteral } from "./nativeComparison.js";
import type { ObjectColumns } from "./columns.js";
export type Dialect = "sqlite" | "pg";
// Hex identifiers keep arbitrary logical index names out of SQL/JSON syntax.
export const projectionKey = (index: string): string => `x${keyCode(index).slice(1)}`;
// Explicit PG escape strings remain safe even with standard_conforming_strings=off.
export const literal = (dialect: Dialect, value: string): string =>
    dialect === "pg"
        ? `E'${value.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`
        : `'${value.replaceAll("'", "''")}'`;
/** The native index expression for a projection key. */
export const keyExpression = (dialect: Dialect, key: string): string =>
    dialect === "sqlite"
        ? `(json_extract(projection, '$.${key}') COLLATE BINARY)`
        : `((projection ->> '${key}') COLLATE "C")`;
export const indexExpression = (dialect: Dialect, index: string): string =>
    keyExpression(dialect, projectionKey(index));
/**
 * SQLite shares one native index per projection key across every logical table (see
 * `tables.ts`), partial on `expr IS NOT NULL`. The planner uses a partial index only for a
 * query whose WHERE states that term, so a query states it for each index expression it uses.
 * Every row of a table with a field index carries a value for it (a missing field has a
 * placeholder), so the term never excludes one of that table's rows.
 */
export const presentExpression = (expression: string) => `${expression} IS NOT NULL`;
export const arrayIndexExpression = (dialect: Dialect, index: string): string =>
    dialect === "pg"
        ? `COALESCE(projection -> '${projectionKey(index)}', '[]'::jsonb)`
        : `json_extract(projection, '$.${projectionKey(index)}')`;
interface Fragment {
    readonly sql: string | undefined;
    readonly complete: boolean;
}
const unknown: Fragment = { sql: undefined, complete: false };

// String projections encode each UTF-16 unit as four ASCII hex digits. Match
// that representation so SQL collation/Unicode/escape rules cannot change LIKE.
function encodedPattern(pattern: string) {
    let like = "6",
        regex = "^6",
        stars = 0,
        previous: LikeToken | undefined;
    for (const token of likeTokens(pattern)) {
        if (token.kind === "any") {
            if (previous?.kind !== "any") {
                stars++;
                like += "%";
                regex += "([0-9a-f]{4})*";
            }
        } else if (token.kind === "one") {
            like += "____";
            regex += "[0-9a-f]{4}";
        } else {
            const encoded = scalarKey(token.char).slice(1);
            like += encoded;
            regex += encoded;
        }
        previous = token;
    }
    return { like, regex: `${regex}$`, stars };
}

/** Let the engine plan a necessary predicate; leave only unsupported semantics as residuals. */
export function compileQuery(
    dialect: Dialect,
    indexes: readonly StoredIndex[],
    query: Query,
    columns?: ObjectColumns,
    parameterOffset = 0,
    useIndex?: (name: string) => void,
    members?: string
) {
    const params: (string | number)[] = [];
    const bind = (value: string | number): string => {
        params.push(value);
        return dialect === "pg" ? `$${parameterOffset + params.length}` : "?";
    };
    const number = (value: number) => {
        const parameter = bind(value);
        // Do not let an integer column narrow a fractional or very large bound.
        return dialect === "pg" && (value | 0) !== value
            ? `CAST(${parameter} AS double precision)`
            : parameter;
    };
    // Native index expressions this query uses; see `presentExpression`.
    const used = new Set<string>();
    const native = (expr: string) => {
        used.add(expr);
        return expr;
    };
    const expression = (field: Field, insensitive = false): string | undefined => {
        const column = !insensitive && columns?.orderBy(field);
        if (column) return column;
        const index = indexes.find(
            (i) =>
                fieldIndex(i) &&
                i.field.path.length === field.path.length &&
                i.field.path.every((part, n) => part === field.path[n])
        );
        if (index) useIndex?.(index.name);
        return index
            ? native(indexExpression(dialect, insensitive ? caseInsensitiveIndex(index.name) : index.name))
            : undefined;
    };
    const sameField = (a: Field, b: Field) =>
        a.path.length === b.path.length && a.path.every((part, n) => part === b.path[n]);
    // Prefer a declared typed column, then an existing lazy projection.
    // Without either index the SQL engine can still filter a native cell.
    const typed = (field: Field) =>
        columns?.nativeKey(field, !indexes.some((i) => fieldIndex(i) && sameField(i.field, field)));
    const arrayIndex = (field: Field) => indexes.find((i) => i.multiEntry && sameField(i.field, field));
    const sizeIndex = (field: Field) => indexes.find((i) => i.size && sameField(i.field, field));
    /** Size index keys within any of the ranges. */
    const sizeCondition = (field: Field, ranges: readonly Range[] | undefined): Fragment | undefined => {
        const index = sizeIndex(field);
        const direct = columns?.size(field);
        if (!direct && index) useIndex?.(index.name);
        const expr = direct ?? (index && native(indexExpression(dialect, index.name)));
        if (!expr || !ranges) return undefined;
        const terms = ranges.map((range) => {
            const bounds = [
                ...(range.lower === undefined
                    ? []
                    : [`${expr} ${range.lowerOpen ? ">" : ">="} ${bind(range.lower)}`]),
                ...(range.upper === undefined
                    ? []
                    : [`${expr} ${range.upperOpen ? "<" : "<="} ${bind(range.upper)}`]),
            ];
            return bounds.length ? `(${bounds.join(" AND ")})` : "1=1";
        });
        return { sql: terms.length ? `(${terms.join(" OR ")})` : "1=0", complete: true };
    };
    // Without a size index, a multi-entry projection can still answer emptiness. It holds the
    // distinct element codes and no entry for a missing list, so never other lengths.
    const lengthExpression = (field: Field): string | undefined => {
        const index = arrayIndex(field);
        if (!index) return undefined;
        useIndex?.(index.name);
        return dialect === "pg"
            ? `jsonb_array_length(${arrayIndexExpression(dialect, index.name)})`
            : `COALESCE(json_array_length(projection, '$.${projectionKey(index.name)}'), 0)`;
    };
    // Collapse alternatives over the same collection into one indexed
    // lookup. An OR of separate IN subqueries can make SQLite walk every
    // row of the outer table, even when all subqueries use indexes.
    const membership = (terms: readonly Filter[]): Fragment | undefined => {
        if (!terms.length || (!columns && !members)) return;
        let list: Field | undefined;
        const values: string[] = [];
        for (const term of terms) {
            if (term.kind !== "contains") return;
            const left = filterOperand(term.value.left);
            const right = filterOperand(term.value.right);
            if (left?.kind !== "field" || right?.kind !== "literal" || (list && !sameField(list, left.field)))
                return;
            list = left.field;
            values.push(scalarKey(right.value));
        }
        if (!list) return;
        let relation: string;
        let predicates = "";
        if (columns) {
            const table = columns.member(list);
            if (!table) return;
            relation = table;
            if (columns.shared) predicates = "table_name=" + literal(dialect, columns.spec.table) + " AND ";
        } else {
            const index = arrayIndex(list);
            if (dialect !== "sqlite" || !members || !index) return;
            useIndex?.(index.name);
            relation = members;
            predicates =
                "table_name=" +
                literal(dialect, index.table) +
                " AND index_key=" +
                literal(dialect, projectionKey(index.name)) +
                " AND ";
        }
        const equality =
            values.length === 1 ? "= " + bind(values[0]!) : "IN (" + values.map(bind).join(",") + ")";
        return {
            sql: `row_key IN (SELECT row_key FROM "${relation.replaceAll('"', '""')}" WHERE ${predicates}value_key ${equality})`,
            complete: true,
        };
    };
    const predicate = (p: Filter): Fragment => {
        const checkpoint = params.length;
        const unsupported = (): Fragment => {
            params.length = checkpoint;
            return unknown;
        };
        if (p.kind === "or" || p.kind === "contains") {
            const indexed = membership(p.kind === "or" ? p.value.expressions : [p]);
            if (indexed) return indexed;
        }
        if (p.kind === "and" || p.kind === "or") {
            const children = p.value.expressions.map(predicate);
            if (p.kind === "or" && children.some((c) => c.sql === undefined)) return unsupported();
            const available = children.flatMap((c) => (c.sql === undefined ? [] : [c.sql]));
            return {
                sql: available.length
                    ? `(${available.join(p.kind === "and" ? " AND " : " OR ")})`
                    : p.kind === "and"
                      ? "1=1"
                      : "1=0",
                complete: children.every((c) => c.complete),
            };
        }
        if (p.kind === "not") {
            const child = predicate(p.value.expression);
            return child.complete && child.sql !== undefined
                ? { sql: `(NOT ${child.sql})`, complete: true }
                : unsupported();
        }
        if (!("left" in p.value)) return unsupported();
        const left = filterOperand(p.value.left);
        const right = filterOperand(p.value.right);
        if (!left || !right) return unsupported();
        // Only scalar operands bind; a length compiles only as an emptiness test.
        const operand = (value: FilterOperand): string | undefined =>
            value.kind === "field"
                ? expression(value.field)
                : value.kind === "literal"
                  ? bind(scalarKey(value.value))
                  : undefined;
        if (p.kind === "contains") {
            if (left.kind !== "field") return unsupported();
            const index = arrayIndex(left.field);
            const needle = operand(right);
            if (!needle) return unsupported();
            if (!index) return unsupported();
            useIndex?.(index.name);
            const array = arrayIndexExpression(dialect, index.name);
            return {
                sql:
                    dialect === "pg"
                        ? `(${array} ? ${needle})`
                        : `EXISTS (SELECT 1 FROM json_each(${array}) AS member WHERE member.value = ${needle} COLLATE BINARY)`,
                complete: true,
            };
        }
        if (p.kind === "like" || p.kind === "ilike") {
            // Dynamic patterns and literal-left LIKE need exact residual evaluation.
            if (left.kind !== "field" || right.kind !== "literal" || typeof right.value !== "string")
                return unsupported();
            const expr = expression(left.field, p.kind === "ilike");
            if (!expr) return unsupported();
            const pattern = p.kind === "ilike" ? right.value.toLowerCase() : right.value;
            const start = likePrefix(pattern);
            if (start.rest === "none")
                return { sql: `${expr} = ${bind(scalarKey(start.prefix))}`, complete: true };
            const lower = scalarKey(start.prefix);
            const prefix = `(${expr} >= ${bind(lower)} AND ${expr} < ${bind(`${lower}g`)})`;
            if (start.rest === "any") return { sql: prefix, complete: true };
            // Avoid engine-specific regex/LIKE program-size limits; the exact
            // shared matcher remains available for large client patterns.
            if (pattern.length > 256) return { sql: prefix, complete: false };
            const encoded = encodedPattern(pattern);
            if (dialect === "pg")
                return { sql: `(${prefix} AND ${expr} ~ ${bind(encoded.regex)})`, complete: true };
            // With zero/one %, fixed-width surrounding tokens force alignment.
            // Multiple % segments can match between code units; SQLite keeps a
            // residual rather than pretending that native LIKE is exact there.
            if (encoded.stars <= 1)
                return { sql: `(${prefix} AND ${expr} LIKE ${bind(encoded.like)})`, complete: true };
            return {
                sql: prefix,
                complete: false,
            };
        }
        if (p.kind === "in") {
            const values = inValues(p);
            if (values.length === 0) return { sql: "1=0", complete: true };
            if (values.length > 400) return unsupported();
            const direct = left.kind === "field" && typed(left.field);
            if (direct) return { sql: nativeMembership(direct, values, number), complete: true };
            const target = operand(left);
            if (!target) return unsupported();
            return {
                sql: `${target} IN (${[...new Set(values.map(scalarKey))].map(bind).join(",")})`,
                complete: true,
            };
        }
        if (!isComparison(p)) return unsupported();
        // Missing lists count as zero. Presence checks below use the raw cell.
        const counted = lengthComparison(p);
        if (counted) {
            const list = columns?.length(counted.field);
            if (list && typeof counted.bound === "number" && Number.isFinite(counted.bound))
                return {
                    sql: list.expression + " " + operators[counted.op] + " " + number(counted.bound),
                    complete: true,
                };
            const sized = sizeCondition(counted.field, sizeRanges(counted.op, counted.bound));
            if (sized) return sized;
            const empty = lengthEmptiness(counted.op, counted.bound);
            const length = lengthExpression(counted.field);
            if (empty === undefined || !length) return unsupported();
            return { sql: `${length} ${empty ? "=" : ">"} 0`, complete: true };
        }
        const a = left.kind === "field" ? typed(left.field) : undefined;
        const b = right.kind === "field" ? typed(right.field) : undefined;
        if (a || b) {
            const comparison = nativeComparison(p.kind, left, right, a, b, number);
            if (comparison) return { sql: comparison, complete: true };
            return unsupported();
        }
        // A list has no field index. Its size index keys a missing list as missing.
        const [checked, other] = left.kind === "field" ? [left, right] : [right, left];
        // Lowering an ontology range adds explicit guards against null and
        // absence. Required scalar properties cannot be either, even when
        // a string uses the portable remainder instead of a SQL cell.
        if (
            (p.kind === "eq" || p.kind === "ne") &&
            checked.kind === "field" &&
            other.kind === "literal" &&
            other.value == null &&
            columns?.scalar(checked.field)?.optional === false
        )
            return { sql: p.kind === "ne" ? "1=1" : "1=0", complete: true };
        if (
            (p.kind === "eq" || p.kind === "ne") &&
            checked.kind === "field" &&
            other.kind === "literal" &&
            other.value == null &&
            !expression(checked.field)
        ) {
            const list = columns?.length(checked.field);
            if (list) {
                const equal = p.kind === "eq";
                if (other.value === null) return { sql: equal ? "1=0" : "1=1", complete: true };
                return { sql: list.column + (equal ? " IS NULL" : " IS NOT NULL"), complete: true };
            }
            const key = scalarKey(other.value);
            const sized = sizeCondition(
                checked.field,
                p.kind === "eq"
                    ? [{ lower: key, upper: key }]
                    : [
                          { upper: key, upperOpen: true },
                          { lower: key, lowerOpen: true },
                      ]
            );
            if (sized) return sized;
        }
        const first = operand(left);
        if (!first) return unsupported();
        const second = operand(right);
        if (!second) return unsupported();
        return { sql: `${first} ${operators[p.kind]} ${second}`, complete: true };
    };
    const where = query.where ? predicate(query.where) : { sql: "1=1", complete: true };
    type Term = {
        expr: string;
        desc: boolean;
        value: string | number | boolean | undefined;
        nulls?: "first" | "last";
    };
    const ordering = (query.orderBy ?? []).flatMap<Omit<Term, "expr"> & { expr: string | undefined }>(
        (o, i) => {
            const value = query.after?.values[i];
            const direct = typed(o.field);
            const desc = o.direction === "desc";
            if (direct) {
                if (
                    !query.after ||
                    (typeof value === "number" && direct.kind === "number") ||
                    (typeof value === "boolean" && direct.kind === "boolean") ||
                    (direct.optional && (value === undefined || (value === null && o.nulls)))
                ) {
                    return [
                        {
                            expr: direct.column,
                            desc,
                            value:
                                typeof value === "number" || typeof value === "boolean" ? value : undefined,
                            nulls: direct.optional ? (o.nulls ?? (desc ? "last" : "first")) : undefined,
                        },
                    ];
                }
                // A hand-written cross-type cursor can fall between distinct
                // empty states. Defer that unusual case to the row comparator.
                return [{ expr: undefined, desc, value: undefined }];
            }
            const expr = expression(o.field);
            if (!o.nulls || !expr) return [{ expr, desc: o.direction === "desc", value: scalarKey(value) }];
            const nullish = `${expr} IN ('0','1')`;
            return [
                {
                    expr: `(CASE WHEN ${nullish} THEN ${o.nulls === "first" ? 0 : 1} ELSE ${o.nulls === "first" ? 1 : 0} END)`,
                    desc: false,
                    value: value == null ? (o.nulls === "first" ? 0 : 1) : o.nulls === "first" ? 1 : 0,
                },
                {
                    expr: `(CASE WHEN ${nullish} THEN '' ELSE ${expr} END)`,
                    desc: o.direction === "desc",
                    value: value == null ? "" : scalarKey(value),
                },
            ];
        }
    );
    const knownOrder = ordering.every((o) => o.expr !== undefined);
    let complete = where.complete && knownOrder;
    let condition = where.sql ?? "1=1";
    if (query.after && knownOrder) {
        const cursorValue = (x: NonNullable<Term["value"]>) =>
            typeof x === "string" ? bind(x) : scalarLiteral(x, number);
        const terms: Term[] = [
            ...ordering.map((o) => ({ ...o, expr: o.expr! })),
            { expr: "row_key", desc: false, value: keyCode(query.after.key) },
        ];
        // A tuple seek is valid when any NULL encountered before the first
        // mismatch belongs before the cursor. Otherwise compare each prefix
        // explicitly, including ties between absent values.
        if (
            columns &&
            terms.length > 1 &&
            terms.every((t) => !t.desc && t.value !== undefined && t.nulls !== "last")
        ) {
            condition += ` AND (${terms.map((t) => t.expr).join(",")}) > (${terms.map((t) => cursorValue(t.value!)).join(",")})`;
        } else {
            const equal = (t: Term) =>
                t.value === undefined ? `${t.expr} IS NULL` : `${t.expr} = ${cursorValue(t.value)}`;
            const after = (t: Term) => {
                if (t.value === undefined) return t.nulls === "first" ? `${t.expr} IS NOT NULL` : "1=0";
                const comparison = `${t.expr} ${t.desc ? "<" : ">"} ${cursorValue(t.value)}`;
                return t.nulls === "last" ? `(${t.expr} IS NULL OR ${comparison})` : comparison;
            };
            condition += ` AND (${terms.map((term, i) => `(${[...terms.slice(0, i).map(equal), after(term)].join(" AND ")})`).join(" OR ")})`;
        }
    }
    const order = [
        ...(knownOrder
            ? ordering.map(
                  (o) =>
                      `${o.expr} ${o.desc ? "DESC" : "ASC"}${o.nulls ? " NULLS " + o.nulls.toUpperCase() : ""}`
              )
            : []),
        "row_key ASC",
    ].join(",");
    let pagination = "";
    if (complete) {
        pagination =
            query.limit === undefined
                ? query.offset !== undefined && dialect === "sqlite"
                    ? " LIMIT -1"
                    : ""
                : ` LIMIT ${bind(query.limit)}`;
        if (query.offset !== undefined) pagination += ` OFFSET ${bind(query.offset)}`;
    }
    // The order is native but part of the filter is not: return ordered candidate batches that
    // the caller filters, rather than every candidate (see `DriverQueryResult.orderedBatch`).
    let batch: number | undefined;
    if (!complete && knownOrder && query.limit !== undefined) {
        batch = Math.max(256, ((query.offset ?? 0) + query.limit) * 2);
        pagination = ` LIMIT ${bind(batch)}`;
    }
    // A very large predicate/cursor remains correct without exceeding driver variable limits.
    if (params.length > 500) {
        params.length = 0;
        condition = "1=1";
        pagination = "";
        complete = false;
        batch = undefined;
    }
    if (dialect === "sqlite" && used.size)
        condition = [`(${condition})`, ...[...used].map(presentExpression)].join(" AND ");
    return { condition, order, pagination, params, complete, batch };
}

/** Canonical scalar key from either a declared path or a lazy projection. */
export function orderedExpression(
    dialect: Dialect,
    columns: ObjectColumns | undefined,
    indexes: readonly StoredIndex[],
    field: Field,
    useIndex?: (name: string) => void
) {
    const column = columns?.orderBy(field);
    if (column) return column;
    const index = indexes.find(
        (index) =>
            fieldIndex(index) &&
            index.field.path.length === field.path.length &&
            index.field.path.every((part, i) => part === field.path[i])
    );
    if (!index) return;
    useIndex?.(index.name);
    return indexExpression(dialect, index.name);
}

/** Rank only after the complete predicate and portable ordering are native.
 * Unsupported predicates/projections must never consume a partition's window. */
export function compileGroupedQuery(
    dialect: Dialect,
    indexes: readonly StoredIndex[],
    partition: Field,
    query: Query,
    columns?: ObjectColumns,
    useIndex?: (name: string) => void,
    members?: string
) {
    if (query.after) return;
    const partitionExpression =
        columns?.nativeKey(partition)?.column ??
        orderedExpression(dialect, columns, indexes, partition, useIndex) ??
        columns?.nativeKey(partition, true)?.column;
    if (!partitionExpression) return;
    const plan = compileQuery(
        dialect,
        indexes,
        { ...query, limit: undefined, offset: undefined },
        columns,
        0,
        useIndex,
        members
    );
    if (!plan.complete) return;
    const offset = query.offset ?? 0;
    const end = query.limit === undefined ? undefined : offset + query.limit;
    if (end !== undefined && !Number.isSafeInteger(end)) return;
    const bind = (value: number) => {
        plan.params.push(value);
        return dialect === "pg" ? `$${plan.params.length}` : "?";
    };
    const window = `row_rank > ${bind(offset)}${end === undefined ? "" : ` AND row_rank <= ${bind(end)}`}`;
    if (plan.params.length > 500) return;
    return {
        ...plan,
        condition:
            dialect === "sqlite"
                ? `${plan.condition} AND ${presentExpression(partitionExpression)}`
                : plan.condition,
        partition: partitionExpression,
        window,
    };
}
