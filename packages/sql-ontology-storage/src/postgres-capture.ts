import {
    compiledModel,
    type ColumnLayout,
    configurationError,
    storageError,
} from "@party-stack/ontology-storage/driver";
import { Effect, Option } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { isSqlError } from "effect/sql/SqlError";
import { compileColumns } from "./columns.js";
import { decodeCommits } from "./pgoutput.js";
import type { CaptureTag, StoreCapture } from "@party-stack/ontology-storage";

const failure = (cause: unknown) =>
    storageError("sql", "logical-replication", cause, isSqlError(cause) && cause.isRetryable);

/** Experimental pgoutput reader for a dedicated, independently provisioned
 * logical slot. The publication must cover the complete physical rows table.
 * No replication privilege is required to open a new journal-backed store.
 *
 * Reading peeks at retained WAL. This adapter never creates, drops, consumes
 * or advances a slot. Limit retention externally, including during outages.
 * Use an isolated database for tests. A large backlog requires a streaming
 * consumer and durable fan-out before this is suitable for production. */
export const makePostgresCapture = Effect.fn("Postgres.capture")(function* (options: {
    readonly prefix?: string;
    readonly publication: string;
    readonly slot: string;
}) {
    const sql = yield* SqlClient.SqlClient;
    const { publication, slot, prefix = "party_tables" } = options;
    if (
        ![publication, slot].every((name) => /^[a-z][a-z0-9_]{0,62}$/.test(name)) ||
        !/^[a-z][a-z0-9_]{0,39}$/.test(prefix)
    )
        return yield* configurationError("capture", "Invalid PostgreSQL slot, publication or table prefix.");
    const table = `${prefix}_rows`;
    const marker = `party-stack:${slot}`;
    const transaction = Effect.gen(function* () {
        if (Option.isNone(yield* Effect.serviceOption(sql.transactionService)))
            return yield* configurationError(
                "capture",
                "Use the same SQL client for Tables and logical capture."
            );
    });
    const ready = sql<{ schema_name: string; relation_name: string; attributes: string }>`
        SELECT p.schemaname::text AS schema_name, p.tablename::text AS relation_name, array_to_json(p.attnames)::text AS attributes
          FROM pg_catalog.pg_publication_tables p
          JOIN pg_catalog.pg_publication pub ON pub.pubname = p.pubname
          JOIN pg_catalog.pg_replication_slots s ON s.database = current_database()
          JOIN pg_catalog.pg_roles r ON r.rolname = current_user
         WHERE (r.rolreplication OR r.rolsuper)
         AND s.slot_name = ${slot} AND s.plugin = 'pgoutput'
         AND current_setting('wal_level') = 'logical'
         AND s.wal_status IS DISTINCT FROM 'lost'
         AND p.pubname = ${publication} AND p.rowfilter IS NULL
         AND p.schemaname = (SELECT n.nspname FROM pg_catalog.pg_namespace n
              JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid WHERE c.oid = to_regclass(${table}))
         AND ARRAY['table_name','row_key','data']::name[] <@ p.attnames
         AND pub.pubinsert AND pub.pubupdate AND pub.pubdelete`.pipe(Effect.mapError(failure));
    const open: StoreCapture = Effect.fnUntraced(function* ({ source, model, generation }) {
        yield* transaction;
        const published = yield* ready;
        const schema = published[0]?.schema_name;
        if (!schema) return;
        const available = new Map(
            published.map((row) => [row.relation_name, new Set(JSON.parse(row.attributes) as string[])])
        );
        const tables = new Set([...compiledModel(model).stores.values()].map((store) => store.table.name));
        const physical = yield* sql<{ data: string }>`SELECT data FROM ${sql(`${prefix}_definitions`)}
            WHERE index_name='' AND table_name IN (SELECT json_array_elements_text(${JSON.stringify([...tables])}::json))`.pipe(
            Effect.mapError(failure)
        );
        const columns = new Map<string, ReturnType<typeof compileColumns>>();
        for (const { data } of physical) {
            const layout = compileColumns(prefix, JSON.parse(data) as ColumnLayout, "pg");
            const fields = available.get(layout.name);
            if (
                !fields ||
                [...layout.columns.keys()].some((name) => name.startsWith("c_") && !fields.has(name))
            )
                return;
            columns.set(layout.name, layout);
            tables.delete(layout.spec.table);
        }
        if (tables.size && !available.has(table)) return;
        return {
            id: JSON.stringify(["pgoutput", schema, table, publication, slot]),
            tag: Effect.fnUntraced(function* (commit: CaptureTag) {
                yield* transaction;
                const body = JSON.stringify({ source, generation, ...commit });
                const tagged = yield* sql`SELECT pg_logical_emit_message(true, ${marker}, ${body})::text
                    FROM pg_catalog.pg_replication_slots WHERE slot_name=${slot}
                    AND database=current_database() AND plugin='pgoutput' AND wal_status IS DISTINCT FROM 'lost'`.pipe(
                    Effect.mapError(failure)
                );
                if (!tagged.length)
                    return yield* configurationError(
                        "capture",
                        "PostgreSQL replication slot is no longer available."
                    );
            }),
            read: Effect.fnUntraced(function* (range) {
                yield* transaction;
                // A slot has one reader at a time, including non-consuming reads.
                yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${marker},0))`.pipe(
                    Effect.mapError(failure)
                );
                const messages = yield* sql<{ data: Uint8Array }>`
                    SELECT data FROM pg_logical_slot_peek_binary_changes(
                        ${slot}, NULL, NULL, 'proto_version','1','publication_names',${publication},'messages','true')`.pipe(
                    Effect.mapError(failure)
                );
                return yield* Effect.try({
                    try: () =>
                        decodeCommits(messages, {
                            schema,
                            table,
                            columns,
                            prefix: marker,
                            source,
                            generation,
                            model,
                            ...range,
                        }),
                    catch: failure,
                });
            }),
        };
    });
    return open;
});
