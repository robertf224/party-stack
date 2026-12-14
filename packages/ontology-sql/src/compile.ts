import { rowBinding } from "@party-stack/ontology-storage";
import type { SqlDialect } from "./dialect.js";
import type { Expression } from "@party-stack/ontology-spec";
import type { AggregateQuery, Query } from "@party-stack/ontology-storage";

/** One object type's rows as SQL: where they come from and where each property lives. */
export interface SqlSource {
    /** A FROM item: a table, a view, or a table function such as `read_parquet([...])`. */
    readonly relation: string;
    /** The SQL expression for a property path: a native column, a struct field or a JSON path. */
    readonly column: (path: readonly string[]) => string;
    /** Whether a path holds dates rather than timestamps, for time buckets. Timestamps by default. */
    readonly temporalKind?: (path: readonly string[]) => "timestamp" | "date" | undefined;
}
export interface SqlStatement {
    readonly sql: string;
    readonly params: readonly unknown[];
}
/** A query part this compiler or dialect cannot express. Callers report it as not implemented. */
export class UnsupportedSql extends Error {
    override readonly name = "UnsupportedSql";
}

const tag = (value: unknown) =>
    typeof value === "object" && value !== null
        ? (Reflect.get(value, Symbol.toStringTag) as unknown)
        : undefined;
const sqlString = (value: string) => `'${value.replaceAll("'", "''")}'`;

class Compiler {
    readonly params: unknown[] = [];
    constructor(
        readonly dialect: SqlDialect,
        readonly source: SqlSource
    ) {}

    value(value: unknown): string {
        if (value === undefined || value === null) return "NULL";
        if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
        if (typeof value === "number" && !Number.isFinite(value))
            throw new UnsupportedSql("Non-finite number.");
        if (typeof value === "number" || typeof value === "bigint" || typeof value === "string")
            return this.param(value);
        if (value instanceof Date) return this.dialect.temporal(this.param(value.toISOString()), "timestamp");
        const kind = tag(value);
        if (kind === "Temporal.Instant")
            return this.dialect.temporal(this.param(String(value as string)), "timestamp");
        if (kind === "Temporal.PlainDate")
            return this.dialect.temporal(this.param(String(value as string)), "date");
        throw new UnsupportedSql("Only scalar literals compile to SQL.");
    }
    param(value: unknown): string {
        this.params.push(value);
        return this.dialect.placeholder(this.params.length);
    }
    /** The row path an expression reads, if it is a row field. */
    field(e: Expression): readonly string[] | undefined {
        return e.kind === "getAt" &&
            e.value.source.kind === "localReference" &&
            e.value.source.value.name === rowBinding
            ? e.value.path
            : undefined;
    }
    literal(e: Expression): { value: unknown } | undefined {
        return e.kind === "literal" ? { value: (e.value as { value?: unknown }).value } : undefined;
    }
    /** A predicate, always TRUE or FALSE: storage filters are two-valued. */
    predicate(e: Expression): string {
        const p = (x: Expression) => this.predicate(x);
        switch (e.kind) {
            case "literal":
                if (typeof e.value.value === "boolean") return e.value.value ? "TRUE" : "FALSE";
                throw new UnsupportedSql("A filter literal must be boolean.");
            case "and":
                return e.value.expressions.length ? `(${e.value.expressions.map(p).join(" AND ")})` : "TRUE";
            case "or":
                return e.value.expressions.length ? `(${e.value.expressions.map(p).join(" OR ")})` : "FALSE";
            case "not":
                return `(NOT ${p(e.value.expression)})`;
            case "eq":
            case "ne": {
                const missing = [e.value.left, e.value.right].find((x) => {
                    const l = this.literal(x);
                    return l !== undefined && l.value == null;
                });
                if (missing) {
                    const other = missing === e.value.left ? e.value.right : e.value.left;
                    return `(${this.scalar(other)} IS ${e.kind === "eq" ? "" : "NOT "}NULL)`;
                }
                return `(${this.scalar(e.value.left)} IS ${e.kind === "eq" ? "NOT " : ""}DISTINCT FROM ${this.scalar(e.value.right)})`;
            }
            case "lt":
            case "lte":
            case "gt":
            case "gte": {
                const op = { lt: "<", lte: "<=", gt: ">", gte: ">=" }[e.kind];
                return `COALESCE(${this.scalar(e.value.left)} ${op} ${this.scalar(e.value.right)}, FALSE)`;
            }
            case "in": {
                const list = this.literal(e.value.right);
                if (!list || !Array.isArray(list.value))
                    throw new UnsupportedSql("IN requires a literal list.");
                const left = this.scalar(e.value.left);
                const present = list.value.filter((v) => v != null);
                const parts = present.length
                    ? [`COALESCE(${left} IN (${present.map((v) => this.value(v)).join(", ")}), FALSE)`]
                    : [];
                if (present.length < list.value.length) parts.push(`(${left} IS NULL)`);
                return parts.length ? `(${parts.join(" OR ")})` : "FALSE";
            }
            case "contains":
                return `COALESCE(${this.dialect.listContains(this.scalar(e.value.left), this.scalar(e.value.right))}, FALSE)`;
            case "like":
            case "ilike":
                // A backslash makes the next pattern character literal, as in party-stack's LIKE.
                return `COALESCE(${this.scalar(e.value.left)} ${e.kind === "like" ? "LIKE" : "ILIKE"} ${this.scalar(e.value.right)} ESCAPE '\\', FALSE)`;
            default:
                throw new UnsupportedSql(`Unsupported filter operator ${e.kind}.`);
        }
    }
    scalar(e: Expression): string {
        const path = this.field(e);
        if (path) return this.source.column(path);
        switch (e.kind) {
            case "literal":
                return this.value(e.value.value);
            case "length":
                return `COALESCE(${this.dialect.length(this.scalar(e.value.expression))}, 0)`;
            case "timeBucket": {
                const inner = this.field(e.value.expression);
                const zone = e.value.timeZone ? this.literal(e.value.timeZone)?.value : "UTC";
                const origin = e.value.origin ? this.literal(e.value.origin)?.value : undefined;
                if (typeof zone !== "string")
                    throw new UnsupportedSql("A bucket time zone must be a literal string.");
                if (!/^[A-Za-z0-9_+\-/]+$/.test(zone)) throw new UnsupportedSql("Invalid time zone name.");
                const originMs =
                    origin == null
                        ? 0
                        : origin instanceof Date
                          ? origin.getTime()
                          : tag(origin) === "Temporal.Instant"
                            ? Number((origin as { epochMilliseconds: number }).epochMilliseconds)
                            : undefined;
                if (originMs === undefined || !Number.isSafeInteger(originMs))
                    throw new UnsupportedSql("A bucket origin must be a literal timestamp.");
                return this.dialect.timeBucket(this.scalar(e.value.expression), {
                    unit: e.value.unit,
                    step: e.value.step ?? 1,
                    timeZone: sqlString(zone),
                    origin: String(originMs),
                    input: (inner && this.source.temporalKind?.(inner)) ?? "timestamp",
                });
            }
            default:
                throw new UnsupportedSql(`Unsupported scalar expression ${e.kind}.`);
        }
    }
    measure(e: Expression): string {
        const filter = (where: Expression | undefined) =>
            where ? ` FILTER (WHERE ${this.predicate(where)})` : "";
        switch (e.kind) {
            case "count": {
                const value = e.value.expression ? this.scalar(e.value.expression) : "*";
                return `COUNT(${e.value.distinct ? "DISTINCT " : ""}${value})${filter(e.value.where)}`;
            }
            case "sum":
            case "avg":
            case "min":
            case "max":
                return `${e.kind.toUpperCase()}(${this.scalar(e.value.expression)})${filter(e.value.where)}`;
            case "percentile": {
                if (!this.dialect.percentile) throw new UnsupportedSql("This engine has no percentile.");
                if (!(e.value.fraction >= 0 && e.value.fraction <= 1))
                    throw new UnsupportedSql("Invalid fraction.");
                return `${this.dialect.percentile(this.scalar(e.value.expression), String(e.value.fraction))}${filter(e.value.where)}`;
            }
            default:
                throw new UnsupportedSql(`Unsupported aggregate ${e.kind}.`);
        }
    }
}

/**
 * Rows of one object type: the selected property columns, filtered and ordered as storage
 * orders them (missing values first when ascending, ties by primary key), then windowed.
 */
export function compileSubset(
    dialect: SqlDialect,
    source: SqlSource,
    query: Query,
    options: {
        readonly columns: readonly { readonly name: string; readonly path: readonly string[] }[];
        readonly primaryKey: readonly string[];
    }
): SqlStatement {
    if (query.after) throw new UnsupportedSql("Keyset windows are not supported.");
    const c = new Compiler(dialect, source);
    const select = options.columns
        .map((column) => `${source.column(column.path)} AS ${dialect.identifier(column.name)}`)
        .join(", ");
    const where = query.where ? ` WHERE ${c.predicate(query.where)}` : "";
    const order = [
        ...(query.orderBy ?? []).map((o) => {
            const direction = o.direction === "desc" ? "DESC" : "ASC";
            const nulls = o.nulls ?? (o.direction === "desc" ? "last" : "first");
            return `${source.column(o.field.path)} ${direction} NULLS ${nulls.toUpperCase()}`;
        }),
        `${source.column(options.primaryKey)} ASC`,
    ];
    const limit = query.limit === undefined ? "" : ` LIMIT ${Math.max(0, Math.trunc(query.limit))}`;
    const offset = query.offset ? ` OFFSET ${Math.max(0, Math.trunc(query.offset))}` : "";
    return {
        sql: `SELECT ${select} FROM ${source.relation}${where} ORDER BY ${order.join(", ")}${limit}${offset}`,
        params: c.params,
    };
}

/** Group one object type's rows by keys and reduce each group by its measures. Without keys,
 * one row, even over no input rows. Columns are named after the keys and measures. */
export function compileAggregate(
    dialect: SqlDialect,
    source: SqlSource,
    query: AggregateQuery
): SqlStatement {
    const c = new Compiler(dialect, source);
    const columns = [
        ...query.keys.map((key) => `${c.scalar(key.expression)} AS ${dialect.identifier(key.name)}`),
        ...query.measures.map(
            (measure) => `${c.measure(measure.expression)} AS ${dialect.identifier(measure.name)}`
        ),
    ];
    if (!columns.length) columns.push("COUNT(*) AS " + dialect.identifier("count"));
    const where = query.where ? ` WHERE ${c.predicate(query.where)}` : "";
    const group = query.keys.length ? ` GROUP BY ${query.keys.map((_, i) => i + 1).join(", ")}` : "";
    return { sql: `SELECT ${columns.join(", ")} FROM ${source.relation}${where}${group}`, params: c.params };
}
