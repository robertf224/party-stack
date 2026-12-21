import { configurationError, digestBytesSync, storageError } from "@party-stack/ontology-storage/driver";
import { Effect, Option } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { isSqlError } from "effect/sql/SqlError";
import { decodeBatch, decodeBatches, readBatch, type Binding } from "./pgoutput.js";
import type { NativeCapture, OntologyStorageError } from "@party-stack/ontology-storage";
import type { SqlError } from "effect/sql/SqlError";

export interface PostgresLog {
    readonly prefix?: string;
    readonly publication: string;
    readonly slot: string;
}

export interface ReplicationOptions extends PostgresLog {
    /** Target messages per peek. PostgreSQL always finishes a transaction. */
    readonly maxMessages?: number;
    /** Upper bound per source and physical generation, applied on new commits. */
    readonly maxCommits: number;
    /** Delay between polls when caught up. Defaults to 250 ms. */
    readonly pollMs?: number;
}

const invalid = (message: string) => configurationError("postgres-replication", message);
export const failure = (cause: unknown) =>
    storageError("sql", "logical-replication", cause, isSqlError(cause) && cause.isRetryable);
const boundary = (cause: OntologyStorageError | SqlError) => (isSqlError(cause) ? failure(cause) : cause);
const encoder = new TextEncoder();
const streamId = (source: string) => digestBytesSync(encoder.encode(JSON.stringify(source)));
export const validateLog = ({ slot, publication, prefix = "party_tables" }: PostgresLog) =>
    [publication, slot].every((name) => /^[a-z][a-z0-9_]{0,62}$/.test(name)) &&
    /^[a-z][a-z0-9_]{0,39}$/.test(prefix)
        ? Effect.void
        : Effect.fail(invalid("Invalid PostgreSQL slot, publication or table prefix."));

export function replayLog(sql: SqlClient.SqlClient, options: PostgresLog) {
    const { prefix = "party_tables", slot, publication } = options;
    // A slot belongs to one log even when tenants have multiple Tables prefixes.
    const state = sql("party_stack_replay_slots");
    const commits = sql(`${prefix}_replay_commits`);
    const identity = sql<{ epoch: string }>`SELECT epoch FROM ${state}
        WHERE slot=${slot} AND publication=${publication} AND owner_prefix=${prefix}`.pipe(
        Effect.mapError(failure)
    );
    const read = (epoch: string, binding: Binding): NativeCapture["read"] => {
        const id = streamId(binding.source);
        return Effect.fnUntraced(function* ({ after, through, limit }) {
            if (after === through) return [];
            const values = yield* sql<{ revision: string; payload: string }>`
                SELECT revision::text AS revision, payload FROM ${commits} b
                WHERE epoch=${epoch} AND source=${id} AND generation=${binding.generation}
                  AND revision > ${after} AND revision <= ${through}
                ORDER BY b.revision LIMIT ${limit}`.pipe(Effect.mapError(failure));
            if (!values.length) {
                // A newer retained batch proves the requested page aged out.
                // A writer may also have committed before the manager caught up.
                const [position] = yield* sql<{ expired: boolean; alive: boolean }>`
                    SELECT EXISTS(SELECT 1 FROM ${commits} WHERE epoch=${epoch} AND source=${id}
                        AND generation=${binding.generation} AND revision > ${through}) AS expired,
                        EXISTS(SELECT 1 FROM ${state} WHERE slot=${slot} AND epoch=${epoch}) AS alive`.pipe(
                    Effect.mapError(failure)
                );
                if (!position?.alive || position.expired) return undefined;
                return yield* storageError(
                    "sql",
                    "logical-replication",
                    new Error("Replication has not reached the requested revision."),
                    true
                );
            }
            return yield* Effect.try({
                try: () =>
                    values.map((row) => {
                        const batch = decodeBatch(row.payload);
                        if (batch.revision !== Number(row.revision))
                            throw new Error("Mismatched replay revision.");
                        return readBatch(batch, binding);
                    }),
                catch: failure,
            });
        });
    };
    return { state, commits, identity, read };
}

const outside = (sql: SqlClient.SqlClient) =>
    Effect.gen(function* () {
        if (Option.isSome(yield* Effect.serviceOption(sql.transactionService)))
            return yield* invalid("Replication must own the transaction that commits the checkpoint.");
    });

/** An explicit operator, never started by opening a reader. One assigned
 * pgoutput slot and publication cover all authorities sharing this prefix.
 * A slot may only be advanced to a checkpoint committed by an earlier transaction. */
export const makePostgresReplicationManager = Effect.fn("Postgres.replicationManager")(function* (
    options: ReplicationOptions
) {
    yield* validateLog(options);
    const {
        slot,
        publication,
        prefix = "party_tables",
        maxMessages = 2048,
        maxCommits,
        pollMs = 250,
    } = options;
    if (![maxMessages, maxCommits, pollMs].every((n) => Number.isSafeInteger(n) && n >= 1 && n <= 2147483647))
        return yield* invalid("Expected positive PostgreSQL integer bounds for replication.");
    const sql = yield* SqlClient.SqlClient;
    yield* outside(sql);
    const { state, commits } = replayLog(sql, options);
    // The checkpoint SELECT must see commits from the previous holder even
    // when the connection's default isolation is repeatable read.
    const lock = Effect.andThen(
        sql`SET TRANSACTION ISOLATION LEVEL READ COMMITTED`,
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${"party-stack:" + slot}, 0))`
    );
    const setup = yield* sql
        .withTransaction(
            Effect.gen(function* () {
                yield* lock;
                yield* sql`SET LOCAL synchronous_commit=on`;
                // Serialize catalog creation across different slots on a fresh database.
                yield* sql`SELECT pg_advisory_xact_lock(hashtextextended('party-stack:replication-setup', 0))`;
                yield* sql`CREATE TABLE IF NOT EXISTS ${state} (
            slot TEXT PRIMARY KEY, publication TEXT NOT NULL, owner_prefix TEXT NOT NULL,
            max_commits INT NOT NULL, epoch TEXT NOT NULL UNIQUE, saved pg_lsn NOT NULL
        )`;
                yield* sql`CREATE TABLE IF NOT EXISTS ${commits} (
            epoch TEXT NOT NULL, source TEXT NOT NULL, generation BIGINT NOT NULL,
            revision BIGINT NOT NULL, ordinal BIGINT NOT NULL, payload TEXT NOT NULL,
            PRIMARY KEY(epoch,source,generation,revision), UNIQUE(epoch,source,generation,ordinal)
        )`;
                yield* sql`INSERT INTO ${state}(slot,publication,owner_prefix,max_commits,epoch,saved)
            SELECT ${slot},${publication},${prefix},${maxCommits},${crypto.randomUUID()},confirmed_flush_lsn
              FROM pg_catalog.pg_replication_slots WHERE slot_name=${slot} AND plugin='pgoutput'
              AND database=current_database() AND wal_status IS DISTINCT FROM 'lost'
            ON CONFLICT(slot) DO NOTHING`;
                const [row] = yield* sql<{ epoch: string; schema_name: string }>`
            SELECT r.epoch, current_schema()::text AS schema_name FROM ${state} r
            JOIN pg_catalog.pg_replication_slots s ON s.slot_name=r.slot
            JOIN pg_catalog.pg_publication p ON p.pubname=r.publication
            JOIN pg_catalog.pg_roles u ON u.rolname=current_user
            WHERE (u.rolreplication OR u.rolsuper) AND r.slot=${slot} AND r.publication=${publication}
                AND r.owner_prefix=${prefix} AND r.max_commits=${maxCommits}
                AND s.plugin='pgoutput' AND s.database=current_database() AND s.wal_status IS DISTINCT FROM 'lost'
                AND s.confirmed_flush_lsn <= r.saved
                AND p.pubinsert AND p.pubupdate AND p.pubdelete
                AND NOT EXISTS (SELECT FROM pg_catalog.pg_publication_tables t WHERE
                    t.pubname=p.pubname AND t.schemaname=current_schema()
                    AND t.tablename IN ('party_stack_replay_slots',${prefix + "_replay_commits"}))`;
                if (!row)
                    return yield* invalid(
                        "Missing or incompatible pgoutput slot, publication, role or replication checkpoint."
                    );
                return row;
            })
        )
        .pipe(Effect.mapError(boundary));
    const { epoch, schema_name: schema } = setup;
    const marker = "party-stack:" + slot + ":" + epoch;
    const table = prefix + "_rows";
    const typed = (name: string) => name.startsWith(prefix.slice(0, 20) + "_o_");
    const guarded = Effect.gen(function* () {
        yield* lock;
        const [row] = yield* sql<{ saved: string; pending: boolean }>`
            SELECT r.saved::text AS saved, s.confirmed_flush_lsn < r.saved AS pending
            FROM ${state} r JOIN pg_catalog.pg_replication_slots s ON s.slot_name=r.slot
            WHERE r.slot=${slot} AND r.epoch=${epoch} AND r.publication=${publication}
                AND r.owner_prefix=${prefix} AND r.max_commits=${maxCommits}
                AND s.plugin='pgoutput' AND s.database=current_database() AND s.wal_status IS DISTINCT FROM 'lost'
                AND s.confirmed_flush_lsn <= r.saved`;
        if (!row) return yield* invalid("Replication lost its slot, epoch or confirmed position.");
        if (row.pending) {
            const [advanced] = yield* sql<{
                reached: boolean;
            }>`SELECT end_lsn = ${row.saved}::pg_lsn AS reached FROM pg_replication_slot_advance(${slot},${row.saved}::pg_lsn)`;
            if (!advanced?.reached) return yield* invalid("Cannot confirm the saved replication position.");
        }
        return row.saved;
    });
    const stage = sql.withTransaction(
        Effect.gen(function* () {
            // A lost reply or crash can leave the slot behind the spool. Finish
            // the old acknowledgement under the same lock before peeking again.
            const saved = yield* guarded;
            yield* sql`SET LOCAL synchronous_commit=on`;
            const [bound] = yield* sql<{ tail: string; idle: boolean }>`
            SELECT pg_current_wal_flush_lsn()::text AS tail,
                pg_current_wal_flush_lsn()-${saved}::pg_lsn >= 16777216 AS idle`;
            const messages = yield* sql<{
                data: Uint8Array;
            }>`SELECT data FROM pg_logical_slot_peek_binary_changes(
            ${slot},${bound!.tail}::pg_lsn,${maxMessages},
            'proto_version','1','publication_names',${publication},'messages','true')`;
            const { batches, end } = yield* Effect.try({
                try: () =>
                    decodeBatches(messages, {
                        schema,
                        table,
                        prefix: marker,
                        exclusiveSlot: slot,
                        typed,
                        bindings: (tag) => {
                            if (!tag.bindings) throw new Error("Missing shared capture bindings.");
                            return new Map(tag.bindings.map((b) => [b.objectType, b]));
                        },
                    }),
                catch: failure,
            });
            // An idle publication can still pin unrelated WAL. A small threshold
            // avoids emitting a checkpoint write on every idle poll.
            const next = end ?? (messages.length === 0 && bound!.idle ? bound!.tail : saved);
            if (batches.length) {
                // An indexed last-row lookup per touched stream makes eviction
                // independent of the size of its retained history. Native
                // revision numbers can have gaps, so count actual commits.
                const input = batches.map((batch) => ({
                    source: streamId(batch.source),
                    generation: batch.generation,
                    batch,
                }));
                const streams = new Map(
                    input.map(({ source, generation }) => [
                        source + ":" + generation,
                        { source, generation, revision: undefined as number | undefined, ordinal: 0 },
                    ])
                );
                const prior = yield* sql<{
                    source: string;
                    generation: string;
                    revision: string;
                    ordinal: string;
                }>`
                    SELECT t.source,t.generation::text,last.revision::text,last.ordinal::text
                    FROM json_to_recordset(${JSON.stringify([...streams.values()])}::json) AS t(source text,generation bigint)
                    CROSS JOIN LATERAL (SELECT revision,ordinal FROM ${commits} c
                        WHERE c.epoch=${epoch} AND c.source=t.source AND c.generation=t.generation
                        ORDER BY c.revision DESC LIMIT 1) AS last`;
                for (const value of prior) {
                    const stream = streams.get(value.source + ":" + value.generation)!;
                    stream.revision = Number(value.revision);
                    stream.ordinal = Number(value.ordinal);
                }
                const staged = [];
                for (const { source, generation, batch } of input) {
                    const stream = streams.get(source + ":" + generation)!;
                    if (
                        (stream.revision !== undefined && batch.previous !== stream.revision) ||
                        batch.revision <= batch.previous
                    )
                        return yield* invalid("Broken commit chain in the incoming WAL.");
                    stream.revision = batch.revision;
                    staged.push({
                        source,
                        generation,
                        revision: batch.revision,
                        ordinal: ++stream.ordinal,
                        payload: JSON.stringify(batch),
                    });
                }
                yield* sql`INSERT INTO ${commits}(epoch,source,generation,revision,ordinal,payload)
                    SELECT ${epoch}, source,generation,revision,ordinal,payload
                    FROM json_to_recordset(${JSON.stringify(staged)}::json)
                    AS b(source text,generation bigint,revision bigint,ordinal bigint,payload text)`;
                const expired = [...streams.values()].filter((s) => s.ordinal > maxCommits);
                if (expired.length)
                    yield* sql`DELETE FROM ${commits} c USING
                    json_to_recordset(${JSON.stringify(expired)}::json) AS t(source text,generation bigint,ordinal bigint)
                    WHERE c.epoch=${epoch} AND c.source=t.source AND c.generation=t.generation
                      AND c.ordinal <= t.ordinal - ${maxCommits}`;
            }
            if (next !== saved)
                yield* sql`UPDATE ${state} SET saved=${next}::pg_lsn WHERE slot=${slot} AND epoch=${epoch}`;
            return {
                messages: messages.length,
                commits: batches.length,
                checkpoint: next,
                advanced: next !== saved,
            };
        })
    );
    const step = Effect.gen(function* () {
        yield* outside(sql);
        const result = yield* stage;
        // Re-read the checkpoint. Another worker may have progressed. A
        // rollback of this second transaction cannot undo slot advancement.
        if (result.advanced) yield* sql.withTransaction(guarded);
        return result;
    }).pipe(Effect.mapError(boundary), Effect.withSpan("Postgres.replication.step"));
    const run = Effect.forever(
        Effect.flatMap(step, (result) =>
            result.messages >= maxMessages ? Effect.yieldNow : Effect.sleep(pollMs)
        )
    );
    const status = Effect.gen(function* () {
        const [row] = yield* sql<{ saved: string; confirmed: string; lag: string; retained: string }>`
            SELECT r.saved::text AS saved, s.confirmed_flush_lsn::text AS confirmed,
                GREATEST(pg_current_wal_flush_lsn()-r.saved,0)::text AS lag,
                (pg_current_wal_lsn()-s.restart_lsn)::text AS retained
            FROM ${state} r JOIN pg_catalog.pg_replication_slots s ON s.slot_name=r.slot
            WHERE r.slot=${slot} AND r.epoch=${epoch} AND s.plugin='pgoutput'
                AND s.database=current_database() AND s.wal_status IS DISTINCT FROM 'lost'
                AND s.restart_lsn IS NOT NULL AND s.confirmed_flush_lsn <= r.saved`;
        if (!row) return yield* invalid("Missing replication checkpoint or slot.");
        return {
            checkpoint: row.saved,
            confirmed: row.confirmed,
            lagBytes: Number(row.lag),
            retainedWalBytes: Number(row.retained),
        };
    }).pipe(Effect.mapError(boundary));
    return { step, run, status };
});
