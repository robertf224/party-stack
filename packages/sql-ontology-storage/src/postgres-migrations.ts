import {
    configurationError,
    digestBytesSync,
    encodeValue,
    storageError,
    transactionError,
} from "@party-stack/ontology-storage/driver";
import { Effect, Option } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { isSqlError } from "effect/sql/SqlError";
import { compileColumns, identifier } from "./columns.js";
import { inspectIndex } from "./postgres-index.js";
import type { OntologyStorageError } from "@party-stack/ontology-storage";
import type {
    ManagedChange,
    ManagedRequest,
    ManagedObservation,
    StorageChange,
} from "@party-stack/ontology-storage/module";
import type { SqlError } from "effect/sql/SqlError";

interface Index {
    table: string;
    name: string;
    columns: string[];
}
const digest = (...values: readonly unknown[]) =>
    digestBytesSync(new TextEncoder().encode(encodeValue(values)));
const invalid = (message: string) => configurationError("postgres-migrations", message);
const failure = (cause: SqlError | OntologyStorageError) =>
    isSqlError(cause) ? storageError("sql", "postgres-migrations", cause, cause.isRetryable) : cause;

// A new sort key can need a column and a backfill. Only accept access paths
// entirely over the columns the serving writer is already maintaining.
function additions(prefix: string, step: StorageChange) {
    const before = step.source.columns;
    const after = step.target.columns;
    if (
        step.source.state.dataGeneration !== step.target.state.dataGeneration ||
        before.length !== after.length
    )
        return;
    const sources = new Map(before.map((spec) => [spec.table, spec]));
    const indexes: Index[] = [];
    for (const spec of after) {
        const old = sources.get(spec.table);
        if (
            !old ||
            old.primaryKey !== spec.primaryKey ||
            encodeValue(spec.columns) !== encodeValue(old.columns)
        )
            return;
        const desired = new Map(spec.indexes.map((i) => [i.name, i]));
        for (const index of old.indexes) {
            // Installed definitions use the canonical storage codec. Member
            // order can differ from an author's object literal after reopen.
            if (encodeValue(desired.get(index.name)) !== encodeValue(index)) return;
            desired.delete(index.name);
        }
        if (!desired.size) continue;
        const source = compileColumns(prefix, old, "pg");
        const target = compileColumns(prefix, spec, "pg");
        for (const index of desired.values()) {
            if (index.kind !== "ordered") return;
            const path = target.indexes.get(index.name)!;
            if (path.columns.some((k) => k !== "row_key" && !source.columns.has(k))) return;
            indexes.push({ table: source.name, ...path });
        }
    }
    return indexes.length ? indexes : undefined;
}

/** A native online executor for new B-trees on existing typed PostgreSQL
 * columns. Use the same SqlClient and prefix as Tables. Requires a direct
 * session or session-pooling connection for concurrent DDL and advisory locks. */
export const makePostgresMigrations = Effect.fn("Postgres.migrations")(function* (
    options: { prefix?: string } = {}
) {
    const sql = yield* SqlClient.SqlClient;
    const prefix = options.prefix ?? "party_tables";
    if (sql.driver !== "pg" || !/^[a-z][a-z0-9_]{0,39}$/.test(prefix))
        return yield* invalid("Use a PostgreSQL client and a valid Tables prefix.");
    const site = yield* sql<{
        db: string;
        schema_name: string;
    }>`SELECT current_database() AS db, current_schema() AS schema_name`.pipe(Effect.mapError(failure));
    const { db, schema_name: schema } = site[0]!;
    if (!schema) return yield* invalid("PostgreSQL must have a writable current schema.");
    const id = "pg-index-v1:" + digest(db, schema, prefix);
    const qualified = (name: string) => sql.literal(identifier(schema) + "." + identifier(name));
    const registry = qualified(prefix + "_index_builds");

    const plan: ManagedChange["plan"] = Effect.fnUntraced(function* (step) {
        const indexes = additions(prefix, step);
        if (!indexes) return;
        for (const table of new Set(indexes.map((i) => i.table))) {
            const physical = yield* sql`SELECT 1 FROM pg_catalog.pg_class t
              JOIN pg_catalog.pg_namespace n ON n.oid=t.relnamespace
              WHERE n.nspname=${schema} AND t.relname=${table} AND t.relkind='r'`.pipe(
                Effect.mapError(failure)
            );
            if (!physical.length) return;
        }
        return { cutover: "atomic" as const, payload: digest(indexes) };
    });

    const batch = (request: ManagedRequest) => {
        const { step, operationId } = request;
        const providerId = digest(id, step.namespace, operationId);
        const changes = additions(prefix, step);
        if (
            !changes ||
            request.plan.cutover !== "atomic" ||
            request.plan.payload !== digest(changes) ||
            (request.providerId !== undefined && providerId !== request.providerId)
        )
            return;
        const contract = digest(
            step.source.state.release,
            step.source.state.layout.generation,
            step.target.state.release,
            request.plan.payload
        );
        return {
            providerId,
            contract,
            indexes: changes.map((index) => ({
                ...index,
                stage: prefix.slice(0, 20) + "_build_" + digest(providerId, index.name).slice(0, 32),
            })),
        };
    };

    const inspect = (index: Index, name: string) =>
        inspectIndex(sql, index.table, name, index.columns, schema);

    const busy = () =>
        transactionError("Backend", "A PostgreSQL migration is already being reconciled.", undefined, true);

    // A late prepare must never recreate an index after cancellation. Keep a
    // small provider receipt on this database, independent of the host ledger.
    // Session locks span CREATE/DROP INDEX CONCURRENTLY, which cannot run in a
    // transaction block. No pooled connection may retain the session lock.
    const submit = Effect.fnUntraced(function* (
        request: ManagedRequest,
        work: NonNullable<ReturnType<typeof batch>>
    ) {
        const { providerId, contract, indexes } = work;
        yield* Effect.acquireRelease(
            sql<{
                locked: boolean;
            }>`SELECT pg_try_advisory_lock(hashtextextended(${providerId},0)) AS locked`,
            (rows) =>
                rows[0]!.locked
                    ? sql`SELECT pg_advisory_unlock(hashtextextended(${providerId},0))`.pipe(Effect.orDie)
                    : Effect.void
        ).pipe(Effect.flatMap((rows) => (rows[0]!.locked ? Effect.void : Effect.fail(busy()))));
        const [prior] = yield* sql<{ contract: string; phase: ManagedObservation["phase"] }>`
            SELECT contract,phase FROM ${registry} WHERE operation_id=${providerId}`;
        if (prior) {
            if (prior.contract !== contract)
                return yield* invalid("Conflicting PostgreSQL migration receipt.");
            if (prior.phase === "cancelled" || prior.phase === "active")
                return { providerId, phase: prior.phase };
        } else {
            for (const index of indexes)
                if ((yield* inspect(index, index.stage)) !== "absent")
                    return yield* invalid("A staging name already belongs to an unrelated index.");
            yield* sql`INSERT INTO ${registry} (operation_id,contract,phase)
               VALUES (${providerId},${contract},'preparing')`;
        }
        const cancel = request.desired === "cancelled";
        for (const index of indexes) {
            const state = yield* inspect(index, index.stage);
            if (state === "invalid" || (cancel && state === "ready"))
                yield* sql`DROP INDEX CONCURRENTLY ${qualified(index.stage)}`;
            if (cancel || state === "ready") continue;
            const columns = sql.literal(index.columns.map(identifier).join(","));
            yield* sql`CREATE INDEX CONCURRENTLY ${sql(index.stage)} ON ${qualified(index.table)} (${columns})`;
            if ((yield* inspect(index, index.stage)) !== "ready")
                return yield* invalid("The concurrent index build did not produce a ready index.");
        }
        const phase = cancel ? ("cancelled" as const) : ("ready" as const);
        yield* sql`UPDATE ${registry} SET phase=${phase} WHERE operation_id=${providerId}`;
        return { providerId, phase };
    });
    const reconcile: ManagedChange["reconcile"] = (request) =>
        Effect.scoped(
            Effect.gen(function* () {
                const work = batch(request);
                if (!work) return yield* invalid("Invalid PostgreSQL index plan.");
                if (Option.isSome(yield* Effect.serviceOption(sql.transactionService)))
                    return yield* invalid("Concurrent index creation requires an independent connection.");
                yield* sql.withTransaction(
                    Effect.gen(function* () {
                        yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${id},0))`;
                        yield* sql`CREATE TABLE IF NOT EXISTS ${registry}
                 (operation_id TEXT PRIMARY KEY,contract TEXT NOT NULL,phase TEXT NOT NULL)`;
                    })
                );
                const connection = yield* sql.reserve;
                // Route statements to one reserved session without issuing BEGIN.
                return yield* submit(request, work).pipe(
                    Effect.provideService(sql.transactionService, [connection, 0])
                );
            })
        ).pipe(Effect.mapError(failure));

    const activate: ManagedChange["activate"] = (_tx, request) =>
        Effect.gen(function* () {
            if (Option.isNone(yield* Effect.serviceOption(sql.transactionService)))
                return yield* invalid("Use the same SQL client as Tables for index activation.");
            const work = batch(request);
            if (!work) return yield* invalid("Invalid PostgreSQL index plan.");
            const { providerId, contract, indexes } = work;
            const [lock] = yield* sql<{
                locked: boolean;
            }>`SELECT pg_try_advisory_xact_lock(hashtextextended(${providerId},0)) AS locked`;
            if (!lock?.locked) return yield* busy();
            const result = yield* sql`UPDATE ${registry} SET phase='active' WHERE operation_id=${providerId}
           AND contract=${contract} AND phase='ready' RETURNING operation_id`;
            if (!result.length) return yield* invalid("Missing ready PostgreSQL index build.");
            for (const index of indexes) {
                if ((yield* inspect(index, index.stage)) !== "ready")
                    return yield* invalid("The staged index is unavailable.");
                yield* sql`ALTER INDEX ${qualified(index.stage)} RENAME TO ${sql(index.name)}`;
                if ((yield* inspect(index, index.name)) !== "ready")
                    return yield* invalid("The activated index is invalid.");
            }
        }).pipe(Effect.mapError(failure));

    return { id, plan, reconcile, activate } satisfies ManagedChange;
});
