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
import { parse as parseArray } from "postgres-array";
import { literal, type Dialect } from "./compiler.js";
import type { Field, Index } from "@party-stack/ontology-storage";

type Column = ColumnLayout["columns"][number];
type Prop = Exclude<Column["kind"], "encoded">;
type Cell = number | string | boolean | null;
type Data = Record<string, unknown>;
type FieldCell = { field: string; column: string; kind: Prop; array: boolean };
export interface NativeKey {
    readonly column: string;
    readonly kind: "number" | "boolean";
    readonly optional: boolean;
}
export interface OrderedIndex {
    name: string;
    columns: string[];
    /** Parallel to columns. Only the closed set of expressions below can enter DDL. */
    lengths?: (Dialect | null)[];
    /** PostgreSQL defaults to NULLS LAST. SQLite already sorts absent values first. */
    nullsFirst?: string[];
}
// Identifiers are generated from stable field IDs. Both the predicate and
// the index must use the identical expression, especially on SQLite.
function lengthSql(column: string, dialect: Dialect) {
    const count =
        dialect === "pg"
            ? "cardinality(" + identifier(column) + ")"
            : "json_array_length(" + identifier(column) + ", '$.value.value')";
    return "COALESCE(" + count + ", 0)";
}
export const indexKeys = ({ columns, nullsFirst, lengths }: OrderedIndex) =>
    columns
        .map((column, i) =>
            lengths?.[i]
                ? "(" + lengthSql(column, lengths[i]) + ")"
                : identifier(column) + (nullsFirst?.includes(column) ? " NULLS FIRST" : "")
        )
        .join(",");
type Domain = {
    base: string;
    label: string;
    check: string;
};
export type ColumnRow = { row_key: string; data: string };
export const identifier = (name: string) => `"${name.replaceAll('"', '""')}"`;
const encoder = new TextEncoder();
const hash = (...id: readonly unknown[]) => digestBytesSync(encoder.encode(JSON.stringify(id))).slice(0, 32);
export const safeValue = (value: string) => !value.includes("\0") && !/[\ud800-\udfff]/u.test(value);

const toCell = (kind: Prop, value: unknown, pg: boolean): Cell => {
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
            if (typeof value === "boolean") return pg ? value : value ? 1 : 0;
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

export const fromCell = (kind: Prop, value: unknown): unknown => {
    switch (kind) {
        case "integer":
        case "double":
            return Number(value);
        case "boolean":
            if (value === "t" || value === "true" || value === true || value === "1" || value === 1)
                return true;
            if (value === "f" || value === "false" || value === false || value === "0" || value === 0)
                return false;
            throw new Error("Invalid stored boolean.");
        case "string":
            return String(value);
        case "timestamp":
            return parseInstant(String(value));
        case "date":
            return parsePlainDate(String(value));
    }
};

// The same bound text works with native SQL parameters, json_populate_record
// for very wide rows and user-defined array OIDs. Never interpolate cell data.
function toArray(kind: Prop, value: unknown) {
    if (value == null) return null;
    if (!Array.isArray(value)) throw new Error("Expected a scalar list.");
    const cells: string[] = [];
    for (const item of value) {
        const cell = toCell(kind, item, true);
        if (cell === null) return null; // preserve the entire exceptional list in data
        cells.push('"' + String(cell).replaceAll("\\", "\\\\").replaceAll('"', '\\"') + '"');
    }
    return "{" + cells.join(",") + "}";
}

function fromArray(kind: Prop, value: unknown) {
    // Native drivers can decode built-in arrays. pgoutput and unknown domain
    // OIDs supply the PostgreSQL wire text, including escaped commas and quotes.
    const cells = typeof value === "string" ? parseArray(value) : value;
    if (!Array.isArray(cells)) throw new Error("Invalid stored array.");
    return cells.map((cell) => {
        if (cell == null || Array.isArray(cell)) throw new Error("Invalid stored array element.");
        return fromCell(kind, cell);
    });
}

type SortField = { name: string; size: boolean; column: string };
type MemberField = { name: string; table: string };
const path = (field: Field) => (field.path.length === 1 ? field.path[0] : undefined);
const portableColumn = (kind: Prop, text: string, dialect: Dialect) => {
    switch (kind) {
        case "double":
            return dialect === "pg" ? "DOUBLE PRECISION" : "REAL";
        case "integer":
            return "INTEGER";
        case "boolean":
            return dialect === "pg" ? "BOOLEAN" : "INTEGER";
        default:
            return text;
    }
};

/** SQL object rows have real scalar columns, plus a sparse portable remainder
 * for lists, objects, absent/null distinctions, and strings SQL cannot represent.
 * Sort columns preserve the portable total order, including UTF-16 and Temporal
 * nanoseconds. Only declared access paths incur the cost of these keys. */
export function compileColumns(
    prefix: string,
    spec: ColumnLayout,
    dialect: Dialect,
    legacy = false,
    nativeValues = !legacy,
    nativeLists = nativeValues,
    shared = false
) {
    const pg = dialect === "pg" && !legacy;
    // Shared relations are immutable per physical shape. The old and new
    // shapes can coexist during a rolling migration of independent instances.
    const suffix = shared
        ? hash(prefix, "shared-1", spec.objectType, spec.primaryKey, spec.columns, spec.indexes)
        : hash(prefix, spec.table);
    const name = `${prefix.slice(0, 20)}_o_${suffix}`;
    const text = dialect === "pg" ? 'TEXT COLLATE "C"' : "TEXT COLLATE BINARY";
    const fields: FieldCell[] = [];
    const columns = new Map<string, string>();
    const domains = new Map<string, Domain>();
    const order = new Map<string, SortField>();
    const direct = new Map<string, NativeKey>();
    const members = new Map<string, MemberField>();
    const sizes = new Map<string, SortField>();
    const indexes = new Map<string, OrderedIndex>();
    const properties = new Map(spec.columns.map((p) => [p.name, p]));
    for (const p of spec.columns) {
        const scalar = p.kind === "encoded" && (pg || nativeLists) ? p.element : p;
        if (!scalar || scalar.kind === "encoded") continue;
        const array = p.kind === "encoded";
        const column = `c_${hash(p.id)}`;
        const base =
            legacy && scalar.kind === "boolean" ? "INTEGER" : portableColumn(scalar.kind, text, dialect);
        let type = array ? (!pg ? text : base === text ? 'TEXT[] COLLATE "C"' : base + "[]") : base;
        const domain = scalar.domain;
        if (pg && domain) {
            // Each physical layout owns its domains. A retiring generation can
            // never invalidate an active table, even with a different enum.
            const label = domain.name;
            const values = domain.values?.filter((v) =>
                typeof v === "string"
                    ? safeValue(v)
                    : Number.isInteger(v) && v >= -2147483648 && v <= 2147483647
            );
            const check = !values
                ? ""
                : values.length
                  ? ` CHECK (VALUE IN (${values.map((v) => (typeof v === "number" ? String(v) : literal("pg", v))).join(",")}))`
                  : " CHECK (VALUE IS NULL)";
            const id = `${prefix.slice(0, 20)}_d_${hash(name, domain.id, base, check)}`;
            domains.set(id, { base, label, check });
            type = identifier(id) + (array ? "[]" : "");
        }
        columns.set(column, type);
        fields.push({ field: p.name, kind: scalar.kind, column, array });
        const number = p.kind === "integer" || p.kind === "double";
        if (
            p.name !== spec.primaryKey &&
            (nativeValues ? number || p.kind === "boolean" : number && !p.optional)
        )
            direct.set(p.name, { column, kind: number ? "number" : "boolean", optional: p.optional });
    }
    const byName = new Map(fields.map((f) => [f.field, f]));
    const lengths = new Map<string, string>();
    const materialized = new Set<string>();
    const nullable = new Set<string>();
    const key = (property: string, size: boolean) => {
        const field = byName.get(property);
        // A PG text array containing NUL or an unpaired surrogate lives in
        // the remainder. NULL then cannot distinguish it from a missing list.
        if (size && nativeLists && field?.array && (!pg || field.kind !== "string")) {
            lengths.set(property, field.column);
            return field.column;
        }
        if (!size && property === spec.primaryKey) return "row_key";
        // Typed optional object properties admit absence, never a second
        // explicit null. Numeric and boolean cells have no exceptional payload.
        const native = !size && direct.get(property);
        if (native) {
            materialized.add(property);
            if (native.optional) nullable.add(native.column);
            return native.column;
        }
        const column = `${size ? "n" : "s"}_${hash(properties.get(property)!.id)}`;
        (size ? sizes : order).set(property, { name: property, size, column });
        columns.set(column, text);
        return column;
    };
    for (const index of spec.indexes) {
        if (index.kind === "membership") {
            const { property } = index.keys[0]!;
            members.set(property, {
                name: property,
                table: `${prefix.slice(0, 20)}_m_${hash(name, properties.get(property)!.id)}`,
            });
            continue;
        }
        const keys = index.keys.map(({ property, size }) => key(property, size));
        if (!keys.includes("row_key")) keys.push("row_key");
        const nullsFirst = dialect === "pg" ? keys.filter((column) => nullable.has(column)) : [];
        const expressions = index.keys.map(({ property, size }) =>
            size && lengths.has(property) ? dialect : null
        );
        if (shared) {
            keys.unshift("table_name");
            expressions.unshift(null);
        }
        const computed = expressions.some(Boolean) ? expressions : undefined;
        const shape = computed
            ? { keys, lengths: computed, nullsFirst }
            : nullsFirst.length
              ? { keys, nullsFirst }
              : keys;
        indexes.set(index.name, {
            name: `${prefix.slice(0, 20)}_a_${hash(name, index.name, shape)}`,
            columns: keys,
            ...(computed && { lengths: computed }),
            ...(nullsFirst.length && { nullsFirst }),
        });
    }
    const scalar = (field: Field) => {
        const name = path(field);
        const f = name === undefined ? undefined : byName.get(name);
        return f && !f.array ? { ...f, optional: properties.get(f.field)!.optional } : undefined;
    };
    const orderBy = (field: Field) => {
        const prop = path(field);
        return prop === spec.primaryKey ? "row_key" : prop && order.get(prop)?.column;
    };
    const nativeKey = (field: Field, allowScan = false) => {
        const property = path(field);
        if (property === undefined) return;
        if (materialized.has(property) || (allowScan && nativeValues)) return direct.get(property);
    };
    const member = (field: Field) => members.get(path(field) ?? "")?.table;
    const length = (field: Field) => {
        const column = lengths.get(path(field) ?? "");
        return column ? { column, expression: lengthSql(column, dialect) } : undefined;
    };
    const size = (field: Field) => sizes.get(path(field) ?? "")?.column;
    const covers = (index: Index) => {
        if (index.name === "primaryKey" && index.unique) return path(index.field) === spec.primaryKey;
        if (index.unique || !(index.name.startsWith("query:") || index.name.startsWith('["module",')))
            return false;
        return !!(index.multiEntry
            ? member(index.field)
            : index.size
              ? (length(index.field) ?? size(index.field))
              : (nativeKey(index.field) ?? orderBy(index.field)));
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
        for (const { field, column, kind, array } of fields) {
            const item = get(field);
            const cell = array
                ? pg
                    ? toArray(kind, item)
                    : item == null
                      ? null
                      : encodeValue(item)
                : toCell(kind, item, pg);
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
        for (const { field, column, kind, array } of fields) {
            const value = (row as Data)[column];
            if (value != null)
                entries.push([
                    storedAs(field),
                    array
                        ? pg
                            ? fromArray(kind, value)
                            : decodeValue(String(value))
                        : fromCell(kind, value),
                ]);
        }
        return encodeValue(Object.fromEntries(entries));
    };
    // A domain recreated after rollback has a new OID. Expose built-in
    // types to cached statements and use text for unregistered array OIDs.
    // The explicit boolean cast also separates old INT and new BOOL reads.
    const selected = (f: FieldCell) => {
        const column = identifier(f.column);
        const prop = properties.get(f.field)!;
        const cast = f.array
            ? prop.element?.domain
                ? "TEXT"
                : undefined
            : prop.domain || f.kind === "boolean"
              ? portableColumn(f.kind, "TEXT", "pg")
              : undefined;
        return pg && cast ? `${column}::${cast} AS ${column}` : column;
    };
    const select = ["row_key", "data", ...fields.map(selected)].join(",");
    const project = (names: readonly string[]) => {
        const wanted = new Set(names);
        const cells = fields.filter((f) => wanted.has(f.field));
        // A null cell can mean absent, explicit undefined, or a text value
        // SQL cannot encode. Fetch the sparse remainder only for those rows.
        const payload =
            cells.length !== wanted.size || !cells.length
                ? "data"
                : `CASE WHEN ${cells.map((c) => `${identifier(c.column)} IS NULL`).join(" OR ")} THEN data ELSE '${encodeValue({})}' END AS data`;
        return ["row_key", payload, ...cells.map(selected)].join(",");
    };
    return {
        name,
        spec,
        shared,
        legacy,
        columns,
        fields,
        scalar,
        domains,
        members,
        indexes,
        orderBy,
        nativeKey,
        nativeValues,
        nativeLists,
        length,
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

type StoredIndex =
    | ColumnLayout["indexes"][number]
    | { name: string; kind: "ordered"; properties: string[] }
    | { name: string; kind: "membership" | "length"; property: string };

/** Before expression indexes, SQL metadata contained the module declaration.
 * Lower it on read so old tables can be opened before the first upgrade. */
function readIndex(index: StoredIndex): ColumnLayout["indexes"][number] {
    if ("keys" in index) return index;
    if (index.kind === "ordered")
        return {
            name: index.name,
            kind: index.kind,
            keys: index.properties.map((property) => ({ property, size: false })),
        };
    return {
        name: index.name,
        kind: index.kind === "membership" ? "membership" : "ordered",
        keys: [{ property: index.property, size: index.kind === "length" }],
    };
}

/** Initial SQL layouts represented booleans as 0/1 and lists in the sparse
 * remainder. Decode those layouts until their install transaction commits. */
export function storedColumns(prefix: string, data: string, dialect: Dialect) {
    const { postgresFormat, scalarFormat, listFormat, shared, indexes, ...spec } = JSON.parse(data) as Omit<
        ColumnLayout,
        "indexes"
    > & {
        indexes: StoredIndex[];
        postgresFormat?: number;
        scalarFormat?: number;
        listFormat?: number;
        shared?: true;
    };
    if (listFormat !== undefined && listFormat !== 1) throw new Error("Unsupported list key format.");
    if (scalarFormat !== undefined && scalarFormat !== 1) throw new Error("Unsupported scalar key format.");
    if (postgresFormat !== undefined && postgresFormat !== 2)
        throw new Error("Unsupported PostgreSQL column format.");
    return compileColumns(
        prefix,
        { ...spec, indexes: indexes.map(readIndex) },
        dialect,
        dialect === "pg" && postgresFormat === undefined,
        scalarFormat === 1,
        listFormat === 1,
        shared === true
    );
}
