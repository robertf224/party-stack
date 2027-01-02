import { filterField, type AggregateQuery, type AggregateResult } from "@party-stack/ontology-storage";
import { decodeKey, type StoredIndex } from "@party-stack/ontology-storage/driver";
import { fromCell, identifier, type ObjectColumns } from "./columns.js";
import { compileQuery, literal, orderedExpression, type Dialect } from "./compiler.js";

type RecordRow = Record<string, unknown>;
type Expression = AggregateQuery["keys"][number]["expression"];
type ResultCell = (row: RecordRow) => unknown;
const textValue = (key: unknown) => (key === "0" ? undefined : key === "1" ? null : decodeKey(String(key)));

/** Reduce only exact input sets. Final selection, sorting and pagination stay
 * with the document executor, which applies the portable group tie-break. */
export function compileAggregate(
    dialect: Dialect,
    indexes: readonly StoredIndex[],
    query: AggregateQuery,
    layout: ObjectColumns | undefined,
    budget: number,
    useIndex?: (name: string) => void
) {
    if (!layout || query.keys.length + query.measures.length > 256) return;
    const params: (string | number)[] = [];
    const condition = (where: AggregateQuery["where"]) => {
        const plan = compileQuery(dialect, indexes, { where }, layout, params.length, useIndex);
        if (!plan.complete) return;
        params.push(...plan.params);
        return plan.condition;
    };
    const operand = (expression: Expression) => {
        const field = filterField(expression);
        const value = field && layout.scalar(field);
        if (!field || !value) return;
        const encoded =
            value.kind === "string" && orderedExpression(dialect, layout, indexes, field, useIndex);
        // SQL NULL can stand for an exceptional string encoded in the
        // remainder. For numeric and boolean object properties it always
        // means absent.
        const sql = encoded || identifier(value.column);
        const decode = encoded ? textValue : (v: unknown) => fromCell(value.kind, v);
        return { sql, encoded, kind: value.kind, decode };
    };
    const select: string[] = [];
    const groups: string[] = [];
    const results = new Map<string, ResultCell>();
    const checks: ((row: RecordRow) => boolean)[] = [];
    const project = (expression: string) => {
        const alias = `v${select.length}`;
        select.push(`${expression} AS ${alias}`);
        return alias;
    };
    for (const { name, expression } of query.keys) {
        const input = operand(expression);
        if (!input || input.kind === "date" || input.kind === "timestamp") return;
        const result = project(input.sql);
        groups.push(input.sql);
        if (input.kind === "string" && !input.encoded) checks.push((row) => row[result] != null);
        results.set(name, (row) => (row[result] == null ? undefined : input.decode(row[result])));
    }
    let needsBound = false;
    for (const { name, expression } of query.measures) {
        const { kind, value } = expression;
        if (kind !== "count" && kind !== "min" && kind !== "max" && kind !== "sum" && kind !== "avg") return;
        const input = value.expression && operand(value.expression);
        if (value.expression && !input) return;
        if (!input && (kind !== "count" || value.distinct)) return;
        const arg = !input
            ? "*"
            : input.encoded
              ? `CASE WHEN ${input.sql} IN ('0','1') THEN NULL ELSE ${input.sql} END`
              : input.sql;
        const distinct = kind === "count" && value.distinct ? "DISTINCT " : "";
        const measure = (fn: "COUNT" | "SUM" | "MIN" | "MAX", column = arg) => {
            let sql = `${fn}(${distinct}${column})`;
            if (value.where) {
                const where = condition(value.where);
                if (!where) return;
                sql += ` FILTER (WHERE ${where})`;
            }
            return project(sql);
        };
        if (kind === "count") {
            if (input?.kind === "string" && !input.encoded) {
                const missing = project(`COUNT(*) - COUNT(${input.sql})`);
                checks.push((row) => Number(row[missing]) === 0);
            }
            const result = measure("COUNT");
            if (!result) return;
            results.set(name, (row) => Number(row[result]));
            continue;
        }
        if (!input) return;
        if (kind === "min" || kind === "max") {
            if (input.kind !== "integer" && input.kind !== "double" && !input.encoded) return;
            const result = measure(kind === "min" ? "MIN" : "MAX");
            if (!result) return;
            results.set(name, (row) => (row[result] == null ? undefined : input.decode(row[result])));
            continue;
        }
        // A sum of at most 2^22 - 1 signed 32-bit integers is exact in
        // any order in binary64. Cast before summing to avoid SQLite integer
        // overflow even for a group we discover is too large. Divide in JS.
        if (input.kind !== "integer") return;
        needsBound = true;
        const result = measure("SUM", `CAST(${arg} AS DOUBLE PRECISION)`);
        if (!result) return;
        const count = kind === "avg" ? measure("COUNT") : undefined;
        if (kind === "avg" && !count) return;
        results.set(name, (row) =>
            row[result] == null ? undefined : Number(row[result]) / (count ? Number(row[count]) : 1)
        );
    }
    if (needsBound) {
        const count = project("COUNT(*)");
        checks.push((row) => Number(row[count]) < 2 ** 22);
    }
    if (!select.length) project("COUNT(*)");
    const where = condition(query.where);
    if (!where || params.length > Math.min(500, budget)) return;
    const groupBy = groups.length ? ` GROUP BY ${groups.join(",")}` : "";
    return {
        statement: `SELECT ${select.join(",")} FROM ${identifier(layout.name)} WHERE table_name=${literal(dialect, layout.spec.table)} AND (${where})${groupBy}`,
        params,
        decode(rows: readonly RecordRow[]): AggregateResult | undefined {
            if (rows.some((row) => checks.some((check) => !check(row)))) return;
            return {
                rows: rows.map((row) =>
                    Object.fromEntries(Array.from(results, ([name, read]) => [name, read(row)]))
                ),
                approximate: false,
                truncated: false,
            };
        },
    };
}
