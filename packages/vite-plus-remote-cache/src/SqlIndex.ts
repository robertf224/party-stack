import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import * as Migrator from "effect/sql/Migrator";
import type { SqlError } from "effect/sql/SqlError";

/*
 * One project's index of entries, on any Effect SQL SQLite client: a Durable Object's
 * storage on Cloudflare (`@effect/sql-sqlite-do`), `node:sqlite` in tests.
 *
 * A generation is one stored entry: a key, its value (inline or as an object) and an
 * optional blob. A key keeps its newest `entriesPerKey` live generations. Retiring a
 * generation hides it at once; its objects are deleted once `retiredGraceMs` has passed, so
 * a client that just fetched a blob ID can still download it.
 */

export const IndexSettings = Schema.Struct({
    /** Live entries kept per key, newest first. */
    entriesPerKey: Schema.Int,
    /** How long an entry stays live after it's stored. */
    retentionMs: Schema.Number,
    /** How long a retired entry's objects stay downloadable. */
    retiredGraceMs: Schema.Number,
    /** Live bytes and entries beyond which the oldest entries are retired. */
    maxBytes: Schema.Number,
    maxEntries: Schema.Number,
});
export type IndexSettings = typeof IndexSettings.Type;

export interface IndexEntry {
    /** The value, when it's stored inline. */
    readonly value: Uint8Array | null;
    /** The value's object name, when it isn't inline. */
    readonly valueObject: string | null;
    readonly blobId: string | null;
}

export type Lookup =
    | { readonly kind: "exact"; readonly entries: ReadonlyArray<IndexEntry> }
    | { readonly kind: "fallback"; readonly key: Uint8Array };

export interface Publication {
    readonly id: string;
    readonly key: Uint8Array;
    readonly secondaryKey: Uint8Array;
    readonly value: Uint8Array | null;
    readonly valueObject: string | null;
    readonly blobId: string | null;
    /** Value and blob bytes, charged against `maxBytes`. */
    readonly bytes: number;
}

export interface Collected {
    /** Object names of deleted generations, for the caller to delete. */
    readonly objects: ReadonlyArray<string>;
    /** Whether a pass found more work than its limit allowed. */
    readonly more: boolean;
}

export const blobObject = (blobId: string) => `blobs/${blobId}`;
export const valueObject = (id: string) => `values/${id}`;

/**
 * Creates the index's tables. A later schema change is a new migration. Idempotent, so it
 * adopts a database whose tables an earlier version created without the migrations table.
 */
export const migrate = Migrator.make({})({
    table: "index_migrations",
    loader: Migrator.fromRecord({
        "1_index": Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`CREATE TABLE IF NOT EXISTS generations (
                id TEXT PRIMARY KEY,
                key BLOB NOT NULL,
                seq INTEGER NOT NULL UNIQUE,
                value BLOB,
                value_object TEXT,
                blob_id TEXT,
                bytes INTEGER NOT NULL,
                stored_at INTEGER NOT NULL,
                retired_at INTEGER
            )`;
            yield* sql`CREATE INDEX IF NOT EXISTS generations_live_key ON generations (key, seq) WHERE retired_at IS NULL`;
            yield* sql`CREATE INDEX IF NOT EXISTS generations_live_seq ON generations (seq) WHERE retired_at IS NULL`;
            yield* sql`CREATE INDEX IF NOT EXISTS generations_retired ON generations (retired_at) WHERE retired_at IS NOT NULL`;
            yield* sql`CREATE INDEX IF NOT EXISTS generations_key ON generations (key)`;
            yield* sql`CREATE TABLE IF NOT EXISTS associations (secondary_key BLOB PRIMARY KEY, key BLOB NOT NULL)`;
            yield* sql`CREATE INDEX IF NOT EXISTS associations_key ON associations (key)`;
            yield* sql`CREATE TABLE IF NOT EXISTS totals (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                live_bytes INTEGER NOT NULL,
                live_entries INTEGER NOT NULL,
                next_seq INTEGER NOT NULL
            )`;
            yield* sql`INSERT OR IGNORE INTO totals VALUES (1, 0, 0, 1)`;
            yield* sql`CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL)`;
        }),
    }),
});

export interface SqlIndex {
    readonly lookup: (
        key: Uint8Array,
        secondaryKey: Uint8Array,
        now: number,
        settings: IndexSettings
    ) => Effect.Effect<Lookup | undefined, SqlError>;
    readonly publish: (
        publication: Publication,
        now: number,
        settings: IndexSettings
    ) => Effect.Effect<void, SqlError>;
    readonly collect: (
        now: number,
        settings: IndexSettings,
        limit: number
    ) => Effect.Effect<Collected, SqlError>;
    readonly totals: Effect.Effect<{ readonly liveBytes: number; readonly liveEntries: number }, SqlError>;
    /** The settings of the last publish, which background collection uses. */
    readonly savedSettings: Effect.Effect<IndexSettings | undefined, SqlError>;
    /** Whether any generation, live or retired, remains to collect eventually. */
    readonly hasGenerations: Effect.Effect<boolean, SqlError>;
}

interface Retirable {
    readonly id: string;
    readonly bytes: number;
}

const decodeSettings = Schema.decodeUnknownOption(Schema.fromJsonString(IndexSettings));

/** The index over the current `SqlClient`, after migrating it. */
export const makeSqlIndex = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* migrate;

    const totals = sql<{ live_bytes: number; live_entries: number }>`
        SELECT live_bytes, live_entries FROM totals WHERE id = 1
    `.pipe(
        Effect.map(([row]) => ({
            liveBytes: Number(row!.live_bytes),
            liveEntries: Number(row!.live_entries),
        }))
    );

    /** Retires live generations, keeping totals in step. */
    const retire = Effect.fnUntraced(function* (rows: ReadonlyArray<Retirable>, now: number) {
        if (rows.length === 0) return;
        let bytes = 0;
        for (const row of rows) {
            yield* sql`UPDATE generations SET retired_at = ${now} WHERE id = ${row.id} AND retired_at IS NULL`;
            bytes += Number(row.bytes);
        }
        yield* sql`
            UPDATE totals SET live_bytes = live_bytes - ${bytes}, live_entries = live_entries - ${rows.length}
            WHERE id = 1
        `;
    });

    const lookup: SqlIndex["lookup"] = Effect.fnUntraced(function* (key, secondaryKey, now, settings) {
        const since = now - settings.retentionMs;
        const entries = yield* sql<{
            value: Uint8Array | null;
            value_object: string | null;
            blob_id: string | null;
        }>`
            SELECT value, value_object, blob_id FROM generations
            WHERE key = ${key} AND retired_at IS NULL AND stored_at > ${since}
            ORDER BY seq DESC LIMIT ${settings.entriesPerKey}
        `;
        if (entries.length > 0)
            return {
                kind: "exact",
                entries: entries.map((row) => ({
                    value: row.value,
                    valueObject: row.value_object,
                    blobId: row.blob_id,
                })),
            } satisfies Lookup;
        const [fallback] = yield* sql<{ key: Uint8Array }>`
            SELECT a.key FROM associations a
            WHERE a.secondary_key = ${secondaryKey} AND EXISTS (
                SELECT 1 FROM generations g WHERE g.key = a.key AND g.retired_at IS NULL AND g.stored_at > ${since}
            )
        `;
        return fallback ? ({ kind: "fallback", key: fallback.key } satisfies Lookup) : undefined;
    });

    const publish: SqlIndex["publish"] = (publication, now, settings) =>
        Effect.gen(function* () {
            yield* sql`
                INSERT INTO settings (id, json) VALUES (1, ${JSON.stringify(settings)})
                ON CONFLICT (id) DO UPDATE SET json = excluded.json
            `;
            const [next] = yield* sql<{ next_seq: number }>`SELECT next_seq FROM totals WHERE id = 1`;
            yield* sql`
                INSERT INTO generations (id, key, seq, value, value_object, blob_id, bytes, stored_at)
                VALUES (${publication.id}, ${publication.key}, ${next!.next_seq}, ${publication.value},
                    ${publication.valueObject}, ${publication.blobId}, ${publication.bytes}, ${now})
            `;
            yield* sql`
                UPDATE totals SET next_seq = next_seq + 1, live_bytes = live_bytes + ${publication.bytes},
                    live_entries = live_entries + 1
                WHERE id = 1
            `;
            yield* sql`
                INSERT INTO associations (secondary_key, key) VALUES (${publication.secondaryKey}, ${publication.key})
                ON CONFLICT (secondary_key) DO UPDATE SET key = excluded.key
            `;
            // Keep the key's newest entries.
            yield* retire(
                yield* sql<Retirable>`
                    SELECT id, bytes FROM generations WHERE key = ${publication.key} AND retired_at IS NULL
                    ORDER BY seq DESC LIMIT -1 OFFSET ${settings.entriesPerKey}
                `,
                now
            );
            // Over budget, retire the oldest entries, never the one just stored.
            for (;;) {
                let { liveBytes, liveEntries } = yield* totals;
                if (liveBytes <= settings.maxBytes && liveEntries <= settings.maxEntries) break;
                const oldest = yield* sql<Retirable>`
                    SELECT id, bytes FROM generations WHERE retired_at IS NULL AND id != ${publication.id}
                    ORDER BY seq LIMIT 64
                `;
                if (oldest.length === 0) break;
                const batch: Retirable[] = [];
                for (const row of oldest) {
                    if (liveBytes <= settings.maxBytes && liveEntries <= settings.maxEntries) break;
                    batch.push(row);
                    liveBytes -= Number(row.bytes);
                    liveEntries -= 1;
                }
                yield* retire(batch, now);
            }
        }).pipe(sql.withTransaction);

    const collect: SqlIndex["collect"] = (now, settings, limit) =>
        Effect.gen(function* () {
            const expired = yield* sql<Retirable>`
                SELECT id, bytes FROM generations
                WHERE retired_at IS NULL AND stored_at <= ${now - settings.retentionMs}
                ORDER BY seq LIMIT ${limit}
            `;
            // Expired entries are already invisible, so they need no grace period.
            yield* retire(expired, now - settings.retiredGraceMs);
            const doomed = yield* sql<{
                id: string;
                key: Uint8Array;
                value_object: string | null;
                blob_id: string | null;
            }>`
                SELECT id, key, value_object, blob_id FROM generations
                WHERE retired_at IS NOT NULL AND retired_at <= ${now - settings.retiredGraceMs}
                ORDER BY retired_at LIMIT ${limit}
            `;
            const objects: string[] = [];
            const keys = new Map<string, Uint8Array>();
            for (const row of doomed) {
                yield* sql`DELETE FROM generations WHERE id = ${row.id}`;
                if (row.value_object !== null) objects.push(row.value_object);
                if (row.blob_id !== null) objects.push(blobObject(row.blob_id));
                keys.set(Array.from(row.key).join(","), row.key);
            }
            for (const key of keys.values())
                if ((yield* sql`SELECT 1 FROM generations WHERE key = ${key} LIMIT 1`).length === 0)
                    yield* sql`DELETE FROM associations WHERE key = ${key}`;
            return { objects, more: expired.length === limit || doomed.length === limit };
        }).pipe(sql.withTransaction);

    const savedSettings = sql<{ json: string }>`SELECT json FROM settings WHERE id = 1`.pipe(
        Effect.map(([row]) => (row ? Option.getOrUndefined(decodeSettings(row.json)) : undefined))
    );

    const hasGenerations = sql`SELECT 1 FROM generations LIMIT 1`.pipe(Effect.map((rows) => rows.length > 0));

    return { lookup, publish, collect, totals, savedSettings, hasGenerations } satisfies SqlIndex;
});
