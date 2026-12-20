import {
    decodeValue,
    digestBytesSync,
    encodeValue,
    instantText,
    parseInstant,
    parsePlainDate,
    scalarKey,
    sizeKey,
    utf8Bytes,
    type ColumnLayout,
    type StoredRow,
} from "@party-stack/ontology-storage/driver";
import type { Dialect } from "./compiler.js";
import type { Field, Index } from "@party-stack/ontology-storage";

type Column = ColumnLayout["columns"][number];
type Prop = Exclude<Column["kind"], "encoded">;
type Cell = number | string | null;
type Data = Record<string, unknown>;
type FieldCell = { field: string; column: string; kind: Prop };
export type ColumnRow = { row_key: string; data: string };
export const identifier = (name: string) => `"${name.replaceAll('"', '""')}"`;
const encoder = new TextEncoder();
const hash = (...id: readonly unknown[]) => digestBytesSync(encoder.encode(JSON.stringify(id))).slice(0, 32);
const safeValue = (value: string) => !value.includes("\0") && !/[\ud800-\udfff]/u.test(value);

const toCell = (kind: Prop, value: unknown): Cell => {
    if (value == null) return null;
    switch (kind) {
        case "integer":
        case "double":
            if (typeof value === "number" && Number.isFinite(value)) return value;
            break;
        case "string":
            if (typeof value === "string") return safeValue(value) ? value : null;
            break;
        case "boolean":
            if (typeof value === "boolean") return value ? 1 : 0;
            break;
        case "date":
            if (Object.prototype.toString.call(value) === "[object Temporal.PlainDate]") return String(value);
            break;
        case "timestamp":
            if (Object.prototype.toString.call(value) === "[object Temporal.Instant]")
                return instantText(value);
            break;
    }
    throw new Error("Encoded value does not match the installed column type.");
};

const fromCell = (kind: Prop, value: unknown) => {
    switch (kind) {
        case "integer":
        case "double":
            return Number(value);
        case "boolean":
            return Number(value) === 1;
        case "string":
            return String(value);
        case "timestamp":
            return parseInstant(String(value));
        case "date":
            return parsePlainDate(String(value));
    }
};

type SortField = { name: string; size: boolean; column: string };
type MemberField = { name: string; table: string };
const path = (field: Field) => (field.path.length === 1 ? field.path[0] : undefined);
const portableColumn = (kind: Prop, text: string, dialect: Dialect) => {
    switch (kind) {
        case "double":
            return dialect === "pg" ? "DOUBLE PRECISION" : "REAL";
        case "integer":
        case "boolean":
            return "INTEGER";
        default:
            return text;
    }
};

/** SQL object rows have real scalar columns, plus a sparse portable remainder
 * for lists, objects, absent/null distinctions, and strings SQL cannot represent.
 * Sort columns preserve the portable total order, including UTF-16 and Temporal
 * nanoseconds. Only declared access paths incur the cost of these keys. */
export function compileColumns(prefix: string, spec: ColumnLayout, dialect: Dialect) {
    const name = `${prefix.slice(0, 20)}_o_${hash(prefix, spec.table)}`;
    const text = dialect === "pg" ? 'TEXT COLLATE "C"' : "TEXT COLLATE BINARY";
    const fields: FieldCell[] = [];
    const columns = new Map<string, string>();
    const order = new Map<string, SortField>();
    const numbers = new Map<string, string>();
    const members = new Map<string, MemberField>();
    const sizes = new Map<string, SortField>();
    const indexes = new Map<string, { name: string; columns: string[] }>();
    const properties = new Map(spec.columns.map((p) => [p.name, p]));
    for (const p of spec.columns) {
        if (p.kind === "encoded") continue;
        const column = `c_${hash(p.id)}`;
        columns.set(column, portableColumn(p.kind, text, dialect));
        fields.push({ field: p.name, kind: p.kind, column });
    }
    const key = (property: string, size: boolean) => {
        if (!size && property === spec.primaryKey) return "row_key";
        const prop = properties.get(property)!;
        // Required finite numbers already have the portable value order. Reuse
        // the physical value in the B-tree, including as a compound suffix.
        if (!size && !prop.optional && (prop.kind === "integer" || prop.kind === "double")) {
            const native = `c_${hash(prop.id)}`;
            numbers.set(property, native);
            return native;
        }
        const column = `${size ? "n" : "s"}_${hash(properties.get(property)!.id)}`;
        (size ? sizes : order).set(property, { name: property, size, column });
        columns.set(column, text);
        return column;
    };
    for (const index of spec.indexes) {
        if (index.kind === "membership") {
            members.set(index.property, {
                name: index.property,
                table: `${prefix.slice(0, 20)}_m_${hash(name, properties.get(index.property)!.id)}`,
            });
            continue;
        }
        const keys =
            index.kind === "ordered"
                ? index.properties.map((p) => key(p, false))
                : [key(index.property, true)];
        if (!keys.includes("row_key")) keys.push("row_key");
        indexes.set(index.name, {
            name: `${prefix.slice(0, 20)}_a_${hash(name, index.name, keys)}`,
            columns: keys,
        });
    }
    const orderBy = (field: Field) => {
        const prop = path(field);
        return prop === spec.primaryKey ? "row_key" : prop && order.get(prop)?.column;
    };
    const numeric = (field: Field) => numbers.get(path(field) ?? "");
    const member = (field: Field) => members.get(path(field) ?? "")?.table;
    const size = (field: Field) => sizes.get(path(field) ?? "")?.column;
    const covers = (index: Index) => {
        if (index.name === "primaryKey" && index.unique) return path(index.field) === spec.primaryKey;
        if (index.unique || !(index.name.startsWith("query:") || index.name.startsWith('["module",')))
            return false;
        return !!(index.multiEntry
            ? member(index.field)
            : index.size
              ? size(index.field)
              : (numeric(index.field) ?? orderBy(index.field)));
    };

    const storedAs = (name: string) => properties.get(name)?.storedAs ?? name;
    const sorting = [...order.values(), ...sizes.values()];
    const pack = (row: StoredRow, projection: string) => {
        const object = decodeValue(row.data) as Data;
        const residual = { ...object };
        const attrs: Record<string, Cell> = {
            table_name: spec.table,
            row_key: row.key,
            data: "",
            projection,
            stored_bytes: utf8Bytes(row.data),
        };
        const get = (name: string) => {
            const key = storedAs(name);
            return Object.hasOwn(object, key) ? object[key] : undefined;
        };
        for (const { field, column, kind } of fields) {
            const cell = toCell(kind, get(field));
            attrs[column] = cell;
            if (cell !== null) delete residual[storedAs(field)];
        }
        attrs.data = encodeValue(residual);
        for (const { name, size, column } of sorting) {
            const value = get(name);
            attrs[column] = scalarKey(size ? sizeKey(value) : value);
        }
        const membership = new Map<string, Set<string>>();
        for (const field of members.values()) {
            const list = get(field.name);
            if (list != null && !Array.isArray(list))
                throw new Error("Expected a list for a membership index.");
            membership.set(field.table, new Set((list ?? []).map(scalarKey)));
        }
        return { attrs, membership };
    };
    const unpack = (row: ColumnRow) => {
        const entries = Object.entries(decodeValue(row.data) as Data);
        for (const { field, column, kind } of fields) {
            const value = (row as Data)[column];
            if (value != null) entries.push([storedAs(field), fromCell(kind, value)]);
        }
        return encodeValue(Object.fromEntries(entries));
    };
    const select = ["row_key", "data", ...fields.map((f) => f.column)].map(identifier).join(",");
    const project = (names: readonly string[]) => {
        const wanted = new Set(names);
        const cells = fields.filter((f) => wanted.has(f.field));
        // A null cell can mean absent, explicit undefined, or a text value
        // SQL cannot encode. Fetch the sparse remainder only for those rows.
        const payload =
            cells.length !== wanted.size || !cells.length
                ? "data"
                : `CASE WHEN ${cells.map((c) => `${identifier(c.column)} IS NULL`).join(" OR ")} THEN data ELSE '${encodeValue({})}' END AS data`;
        return ["row_key", payload, ...cells.map((c) => identifier(c.column))].join(",");
    };
    return {
        name,
        spec,
        columns,
        members,
        indexes,
        orderBy,
        numeric,
        size,
        member,
        covers,
        select,
        project,
        pack,
        unpack,
    };
}
export type ObjectColumns = ReturnType<typeof compileColumns>;
