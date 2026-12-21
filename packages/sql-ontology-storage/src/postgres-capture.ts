import { compiledModel, configurationError } from "@party-stack/ontology-storage/driver";
import { Effect, Option } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { failure, replayLog, validateLog, type PostgresLog } from "./replication.js";
export { makePostgresReplicationManager, type ReplicationOptions } from "./replication.js";
import { storedColumns } from "./columns.js";
import { decodeCommits, imageBindings } from "./pgoutput.js";
import type { CaptureTag, StoreCapture } from "@party-stack/ontology-storage";

/** Experimental pgoutput reader for a dedicated, independently provisioned
 * logical slot. The publication must cover the complete physical rows table.
 * No replication privilege is required to open a new journal-backed store.
 *
 * Direct mode repeatedly peeks at retained WAL. Shared mode reads a
 * bounded replay log populated by a separate replication manager. The
 * reader never creates, drops or advances a slot. */
export const makePostgresCapture = Effect.fn("Postgres.capture")(function* (
    options: PostgresLog & { readonly mode?: "direct" | "shared" }
) {
    const sql = yield* SqlClient.SqlClient;
    const { publication, slot, prefix = "party_tables" } = options;
    yield* validateLog(options);
    if (options.mode !== undefined && options.mode !== "direct" && options.mode !== "shared")
        return yield* configurationError("capture", "Unsupported replication mode.");
    const shared = options.mode === "shared" ? replayLog(sql, options) : undefined;
    const table = `${prefix}_rows`;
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
          JOIN pg_catalog.pg_class c ON c.oid=to_regclass(format('%I.%I', p.schemaname,p.tablename))
         WHERE (${!!shared} OR r.rolreplication OR r.rolsuper)
         AND (${!shared} OR (c.relreplident='f' AND p.schemaname=current_schema()))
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
        if (!schema) {
            if (shared)
                return yield* configurationError(
                    "capture",
                    "Shared replay requires a complete publication with REPLICA IDENTITY FULL."
                );
            return;
        }
        const available = new Map(
            published.map((row) => [row.relation_name, new Set(JSON.parse(row.attributes) as string[])])
        );
        const tables = new Set([...compiledModel(model).stores.values()].map((store) => store.table.name));
        const physical = yield* sql<{ data: string }>`SELECT data FROM ${sql(`${prefix}_definitions`)}
            WHERE index_name='' AND table_name IN (SELECT json_array_elements_text(${JSON.stringify([...tables])}::json))`.pipe(
            Effect.mapError(failure)
        );
        const columns = new Map<string, ReturnType<typeof storedColumns>>();
        for (const { data } of physical) {
            const layout = storedColumns(prefix, data, "pg");
            const fields = available.get(layout.name);
            if (
                !fields ||
                [...layout.columns.keys()].some((name) => name.startsWith("c_") && !fields.has(name))
            ) {
                if (shared)
                    return yield* configurationError(
                        "capture",
                        "Missing a published physical object table or column."
                    );
                return;
            }
            columns.set(layout.name, layout);
            tables.delete(layout.spec.table);
        }
        if (tables.size && !available.has(table)) {
            if (shared)
                return yield* configurationError("capture", "Missing the published generic rows table.");
            return;
        }
        const epoch = shared && (yield* shared.identity)[0]?.epoch;
        if (shared && !epoch)
            return yield* configurationError("capture", "Initialize the shared replication manager first.");
        const marker = "party-stack:" + slot + (epoch ? ":" + epoch : "");
        const binding = { schema, table, columns, prefix: marker, source, generation, model };
        const targets = shared && imageBindings(binding);
        const replay = shared && shared.read(epoch!, binding);
        return {
            id: JSON.stringify(["pgoutput", schema, table, publication, slot, ...(epoch ? [epoch] : [])]),
            tag: Effect.fnUntraced(function* (commit: CaptureTag) {
                yield* transaction;
                const bindings =
                    targets &&
                    [...new Set(commit.keys.map((k) => k.objectType))].map((name) => targets.get(name));
                const body = JSON.stringify({ source, generation, ...commit, bindings });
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
                if (replay) return yield* replay(range);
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
                    try: () => decodeCommits(messages, { ...binding, ...range }),
                    catch: failure,
                });
            }),
        };
    });
    return open;
});
