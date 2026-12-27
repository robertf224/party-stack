import { BackendError, makeOntologyBackend } from "@party-stack/ontology-backend";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { resolveType } from "@party-stack/ontology-spec/utils";
import { compileAggregate, compileSubset, UnsupportedSql } from "@party-stack/ontology-sql";
import { rebindFilter, rowBinding } from "@party-stack/ontology-storage";
import { Effect } from "effect";
import { Temporal } from "temporal-polyfill";
import { duckdb } from "./dialect.js";
import type { ActionBinding, OntologyBackendService } from "@party-stack/ontology-backend";
import type { Expression, ObjectTypeDef, OntologyIR, TypeDef } from "@party-stack/ontology-spec";
import type { AggregateSubset } from "@party-stack/ontology-spec/query/ir";
import type { SqlSource, SqlStatement } from "@party-stack/ontology-sql";
import type { AggregateQuery } from "@party-stack/ontology-storage";

export { duckdb } from "./dialect.js";

/** Runs one parameterized statement and returns its rows as plain objects. */
export interface DuckDbExecutor {
    readonly execute: (
        statement: SqlStatement
    ) => Effect.Effect<readonly Record<string, unknown>[], BackendError>;
}
/** Where an object type's rows live. */
export interface DuckDbTable {
    /** A FROM item, or one resolved per request: a table, a view, or `read_parquet([...])`. */
    readonly relation: string | Effect.Effect<string, BackendError>;
    /** The SQL for a property path. Quoted identifiers joined by `.` by default. */
    readonly column?: (path: readonly string[]) => string;
}
export interface DuckDbBackendOptions {
    readonly ir: OntologyIR;
    readonly executor: DuckDbExecutor;
    /** Object types this backend serves; others fail as unknown. */
    readonly tables: Readonly<Record<string, DuckDbTable>>;
    readonly sourceId?: string;
    readonly name?: string;
    /** Actions are opt-in. A readable relation does not imply an INSERT target.
     * The binding owns validation, the write transaction and its retry semantics. */
    readonly action?: (name: string) => ActionBinding | undefined;
}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const failure = (operation: string, kind: BackendError["kind"], message: string, cause?: unknown) =>
    new BackendError({ operation, kind, message, retryable: false, ...(cause ? { cause } : {}) });
const unsupported = (operation: string) => (cause: unknown) =>
    cause instanceof UnsupportedSql
        ? failure(operation, "NotImplemented", cause.message)
        : failure(operation, "Internal", "DuckDB query compilation failed.", cause);

/** A property type at a path, through optionals, named types and structs. */
const typeAt = (ir: OntologyIR, object: ObjectTypeDef, path: readonly string[]): TypeDef | undefined => {
    let type: TypeDef | undefined = object.properties.find((p) => p.name === path[0])?.type;
    for (const key of path.slice(1)) {
        const resolved = type && resolveType(ir, type);
        const struct = resolved?.kind === "optional" ? resolveType(ir, resolved.value.type) : resolved;
        type = struct?.kind === "struct" ? struct.value.fields.find((f) => f.name === key)?.type : undefined;
    }
    return type;
};
const number = (value: unknown) => (typeof value === "bigint" ? Number(value) : (value as number));
/** DuckDB's JS values back into ontology values. */
function decode(ir: OntologyIR, type: TypeDef | undefined, value: unknown): unknown {
    if (value === null || value === undefined) return undefined;
    if (!type) return typeof value === "bigint" ? Number(value) : value;
    const resolved = resolveType(ir, type);
    switch (resolved.kind) {
        case "optional":
            return decode(ir, resolved.value.type, value);
        case "timestamp":
            return value instanceof Date
                ? Temporal.Instant.fromEpochMilliseconds(value.getTime())
                : Temporal.Instant.from(String(value as string));
        case "date":
            return Temporal.PlainDate.from(
                value instanceof Date ? value.toISOString().slice(0, 10) : String(value as string)
            );
        case "integer":
        case "float":
        case "double":
            return number(value);
        case "list":
            return Array.isArray(value)
                ? value.map((item) => decode(ir, resolved.value.elementType, item))
                : value;
        case "struct":
            return typeof value === "object"
                ? Object.fromEntries(
                      resolved.value.fields.map((f) => [
                          f.name,
                          decode(ir, f.type, (value as Record<string, unknown>)[f.name]),
                      ])
                  )
                : value;
        default:
            return typeof value === "bigint" ? Number(value) : value;
    }
}
const field = (e: Expression) =>
    e.kind === "getAt" && e.value.source.kind === "localReference" && e.value.source.value.name === rowBinding
        ? e.value.path
        : undefined;

/**
 * A backend over DuckDB relations. Subsets and aggregates compile to SQL.
 * Relations are read-only unless an application supplies action bindings.
 * The caller chooses where to execute them (in process, a query service, WebAssembly).
 */
export function makeDuckDbBackend(options: DuckDbBackendOptions): OntologyBackendService {
    const { ir, executor, tables } = options;
    const objectType = (name: string) => ir.objectTypes.find((t) => t.name === name);
    const source = (operation: string, name: string) =>
        Effect.gen(function* () {
            const table = tables[name];
            const object = objectType(name);
            if (!table || !object)
                return yield* failure(operation, "InvalidRequest", `Unknown object type ${name}.`);
            const relation = typeof table.relation === "string" ? table.relation : yield* table.relation;
            const column = table.column ?? ((path: readonly string[]) => path.map(quote).join("."));
            const sql: SqlSource = {
                relation,
                column,
                temporalKind: (path) => {
                    const type = typeAt(ir, object, path);
                    const resolved = type && resolveType(ir, type);
                    const inner =
                        resolved?.kind === "optional" ? resolveType(ir, resolved.value.type) : resolved;
                    return inner?.kind === "date"
                        ? "date"
                        : inner?.kind === "timestamp"
                          ? "timestamp"
                          : undefined;
                },
            };
            return { object, sql };
        });
    return makeOntologyBackend({
        ir,
        name: options.name ?? "duckdb",
        sourceId: options.sourceId ?? "duckdb",
        action: options.action ?? (() => undefined),
        scan: (subset) =>
            Effect.gen(function* () {
                const compiled = yield* compileObjectSubset(ir, subset);
                const { object, sql } = yield* source("duckdb.loadSubset", compiled.objectType);
                const statement = yield* Effect.try({
                    try: () =>
                        compileSubset(duckdb, sql, compiled.query ?? {}, {
                            columns: object.properties.map((p) => ({ name: p.name, path: [p.name] })),
                            primaryKey: [object.primaryKey],
                        }),
                    catch: unsupported("duckdb.loadSubset"),
                });
                const rows = yield* executor.execute(statement);
                return {
                    rows: rows.map((row) => {
                        const value = Object.fromEntries(
                            object.properties.flatMap((p) => {
                                const decoded = decode(ir, p.type, row[p.name]);
                                return decoded === undefined ? [] : [[p.name, decoded]];
                            })
                        );
                        return { key: value[object.primaryKey] as string | number, value };
                    }),
                    complete: true,
                    fetchedRows: rows.length,
                };
            }),
        group: (subset: AggregateSubset) =>
            Effect.gen(function* () {
                const name = subset.from.source.objectType;
                const { object, sql } = yield* source("duckdb.aggregateSubset", name);
                const binding = subset.from.binding;
                const local = (e: Expression) => rebindFilter(e, rowBinding, binding);
                const query: AggregateQuery = {
                    ...(subset.where ? { where: local(subset.where) } : {}),
                    keys: subset.keys.map((k) => ({ name: k.name, expression: local(k.expression) })),
                    measures: subset.measures.map((m) => ({ name: m.name, expression: local(m.expression) })),
                    accuracy: subset.accuracy,
                };
                const statement = yield* Effect.try({
                    try: () => compileAggregate(duckdb, sql, query),
                    catch: unsupported("duckdb.aggregateSubset"),
                });
                const rows = yield* executor.execute(statement);
                // Keys decode as the property (or bucketed property) they read; counts and
                // averages are numbers; MIN and MAX decode as their argument.
                const keyType = (e: Expression): TypeDef | undefined => {
                    if (e.kind === "timeBucket") {
                        const inner = field(e.value.expression);
                        return inner && sql.temporalKind?.(inner) === "date"
                            ? { kind: "date", value: {} }
                            : { kind: "timestamp", value: {} };
                    }
                    const path = field(e);
                    return path ? typeAt(ir, object, path) : undefined;
                };
                const measureType = (e: Expression): TypeDef | undefined =>
                    e.kind === "min" || e.kind === "max"
                        ? keyType(e.value.expression)
                        : { kind: "double", value: {} };
                return {
                    rows: rows.map((row) =>
                        Object.fromEntries([
                            ...query.keys.map((k) => [
                                k.name,
                                decode(ir, keyType(k.expression), row[k.name]),
                            ]),
                            ...query.measures.map((m) => [
                                m.name,
                                decode(ir, measureType(m.expression), row[m.name]),
                            ]),
                        ])
                    ),
                    approximate: false,
                    truncated: false,
                };
            }),
        executeFunction: () =>
            Effect.fail(
                failure("duckdb.executeFunction", "NotImplemented", "No DuckDB function implementation.")
            ),
    });
}
