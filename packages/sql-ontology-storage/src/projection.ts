import {
    castScalar,
    decodeKey,
    decodeValue,
    type ScalarProjection,
    type StoredIndex,
} from "@party-stack/ontology-storage/driver";
import { fromCell, identifier, type ObjectColumns } from "./columns.js";
import { compileQuery, literal, type Dialect } from "./compiler.js";
import type { Query } from "@party-stack/ontology-storage";

type Data = Record<string, unknown>;
type Cell = ObjectColumns["fields"][number];
type Cast = NonNullable<Extract<ScalarProjection, { property: string }>["cast"]>;

/** PostgreSQL rejects some text SQLite would silently truncate or replace
 * with zero. Only cast a proved lexical subset. Keep unusual values for
 * the same portable checker, in the same statement and on the same page. */
function conversion(dialect: Dialect, cell: Cell, column: string, cast: Cast) {
    if (cell.kind === "string" && cast === "integer") {
        // Up to ten decimal digits fit a signed BIGINT. The common checker
        // still enforces the narrower ontology integer range on the result.
        const digits =
            "CASE WHEN substr(" + column + ",1,1)='-' THEN substr(" + column + ",2) ELSE " + column + " END";
        const guard =
            dialect === "pg"
                ? column + " ~ '^-?[0-9]{1,10}$'"
                : "length(" + digits + ") BETWEEN 1 AND 10 AND (" + digits + ") NOT GLOB '*[^0-9]*'";
        return {
            guard,
            value: "CAST(" + column + " AS BIGINT)",
            decode: (v: unknown) => castScalar(Number(v), "integer"),
        };
    }
    if (cell.kind === "string" && cast === "boolean")
        return {
            guard: column + " IN ('true','false')",
            value: "CASE WHEN " + column + "='true' THEN 1 ELSE 0 END",
            decode: (v: unknown) => fromCell("boolean", v),
        };
    if (cell.kind === "integer" && cast === "double")
        return { value: "CAST(" + column + " AS DOUBLE PRECISION)", decode: Number };
    if (cell.kind === "integer" && cast === "string")
        return { value: "CAST(" + column + " AS TEXT)", decode: String };
    if (cell.kind === "boolean" && cast === "string")
        return {
            value:
                "CASE WHEN " + column + " IS NULL THEN NULL WHEN " + column + " THEN 'true' ELSE 'false' END",
            decode: String,
        };
    return undefined;
}

export function compileProjection(
    dialect: Dialect,
    columns: ObjectColumns | undefined,
    indexes: readonly StoredIndex[],
    query: Query,
    fields: readonly ScalarProjection[],
    maxParameters: number,
    useIndex?: (name: string) => void
) {
    if (!columns?.nativeValues || !fields.length || fields.length > 256) return;
    const select = ["row_key"];
    const nullable = new Set<string>();
    const read: ((row: Data, rest: Data) => unknown)[] = [];
    for (const [i, field] of fields.entries()) {
        if ("literal" in field) {
            read.push(() => field.literal);
            continue;
        }
        const cell = columns.fields.find((c) => c.field === field.property);
        if (!cell || cell.array) return;
        const property = columns.spec.columns.find((p) => p.name === field.property)!;
        const stored = property.storedAs ?? field.property;
        const column = identifier(cell.column);
        const key = "v" + i;
        const converted = field.cast && conversion(dialect, cell, column, field.cast);
        if (field.cast && !converted) return;
        const value = converted?.value ?? column;
        const guard = converted?.guard;
        const raw = "r" + i;
        if (guard) {
            select.push(
                "CASE WHEN " + guard + " THEN " + value + " END AS " + key,
                "CASE WHEN " + guard + " THEN NULL ELSE " + column + " END AS " + raw
            );
        } else select.push(value + " AS " + key);
        nullable.add(column + " IS NULL");
        read.push((row, rest) => {
            if (row[key] != null)
                return converted ? converted.decode(row[key]) : fromCell(cell.kind, row[key]);
            // Sparse payloads retain strings SQL cannot store and the
            // original spelling of aliased fields.
            const input = row[raw] ?? (Object.hasOwn(rest, stored) ? rest[stored] : undefined);
            return field.cast ? castScalar(input, field.cast) : input;
        });
    }
    const plan = compileQuery(dialect, indexes, query, columns, 0, useIndex);
    if (!plan.complete || plan.params.length > maxParameters) return;
    if (nullable.size) select.push("CASE WHEN " + [...nullable].join(" OR ") + " THEN data END AS rest");
    const statement =
        "SELECT " +
        select.join(",") +
        " FROM " +
        identifier(columns.name) +
        " WHERE table_name=" +
        literal(dialect, columns.spec.table) +
        " AND (" +
        plan.condition +
        ") ORDER BY " +
        plan.order +
        plan.pagination;
    return {
        statement,
        params: plan.params,
        decode: (rows: readonly Data[]) =>
            rows.map((row) => {
                if (typeof row.row_key !== "string" || (row.rest != null && typeof row.rest !== "string"))
                    throw new TypeError("Invalid SQL projection key or payload.");
                const rest = row.rest == null ? {} : (decodeValue(row.rest) as Data);
                const value: Data = Object.create(null);
                for (const [i, field] of fields.entries()) value[field.name] = read[i]!(row, rest);
                return { key: decodeKey(row.row_key), value };
            }),
    };
}
