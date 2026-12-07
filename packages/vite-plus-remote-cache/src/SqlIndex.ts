/*
 * One project's index of entries, written once against a synchronous SQLite driver so the
 * same code runs in a Durable Object (`ctx.storage.sql`) and in Node (`node:sqlite`).
 *
 * A generation is one stored entry: a key, its value (inline or as an object) and an
 * optional blob. A key keeps its newest `entriesPerKey` live generations. Retiring a
 * generation hides it at once; its objects are deleted once `retiredGraceMs` has passed, so
 * a client that just fetched a blob ID can still download it.
 */

export type SqlValue = string | number | null | Uint8Array;
export type SqlRow = Record<string, SqlValue>;

/** A synchronous SQLite connection. Implementations return BLOB columns as `Uint8Array`. */
export interface SqlDriver {
    readonly query: <Row extends SqlRow>(sql: string, ...bindings: ReadonlyArray<SqlValue>) => Row[];
    /** Runs `body` atomically: all of its writes commit, or none do. */
    readonly transaction: <A>(body: () => A) => A;
}

export interface IndexSettings {
    /** Live entries kept per key, newest first. */
    readonly entriesPerKey: number;
    /** How long an entry stays live after it's stored. */
    readonly retentionMs: number;
    /** How long a retired entry's objects stay downloadable. */
    readonly retiredGraceMs: number;
    /** Live bytes and entries beyond which the oldest entries are retired. */
    readonly maxBytes: number;
    readonly maxEntries: number;
}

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

const MIGRATIONS = [
    `CREATE TABLE IF NOT EXISTS generations (
        id TEXT PRIMARY KEY,
        key BLOB NOT NULL,
        seq INTEGER NOT NULL UNIQUE,
        value BLOB,
        value_object TEXT,
        blob_id TEXT,
        bytes INTEGER NOT NULL,
        stored_at INTEGER NOT NULL,
        retired_at INTEGER
    )`,
    `CREATE INDEX IF NOT EXISTS generations_live_key ON generations (key, seq) WHERE retired_at IS NULL`,
    `CREATE INDEX IF NOT EXISTS generations_live_seq ON generations (seq) WHERE retired_at IS NULL`,
    `CREATE INDEX IF NOT EXISTS generations_retired ON generations (retired_at) WHERE retired_at IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS generations_key ON generations (key)`,
    `CREATE TABLE IF NOT EXISTS associations (secondary_key BLOB PRIMARY KEY, key BLOB NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS associations_key ON associations (key)`,
    `CREATE TABLE IF NOT EXISTS totals (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        live_bytes INTEGER NOT NULL,
        live_entries INTEGER NOT NULL,
        next_seq INTEGER NOT NULL
    )`,
    `INSERT OR IGNORE INTO totals VALUES (1, 0, 0, 1)`,
    `CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL)`,
];

export interface SqlIndex {
    readonly lookup: (
        key: Uint8Array,
        secondaryKey: Uint8Array,
        now: number,
        settings: IndexSettings
    ) => Lookup | undefined;
    readonly publish: (publication: Publication, now: number, settings: IndexSettings) => void;
    readonly collect: (now: number, settings: IndexSettings, limit: number) => Collected;
    readonly totals: () => { readonly liveBytes: number; readonly liveEntries: number };
    /** Whether any generation, live or retired, remains to collect eventually. */
    readonly hasGenerations: () => boolean;
    /** The settings of the last publish, which background collection uses. */
    readonly savedSettings: () => IndexSettings | undefined;
}

export const makeSqlIndex = (sql: SqlDriver): SqlIndex => {
    sql.transaction(() => {
        for (const statement of MIGRATIONS) sql.query(statement);
    });

    const totals = () => {
        const row = sql.query<{ live_bytes: number; live_entries: number }>(
            "SELECT live_bytes, live_entries FROM totals WHERE id = 1"
        )[0]!;
        return { liveBytes: Number(row.live_bytes), liveEntries: Number(row.live_entries) };
    };

    /** Retires the live generations `ids` names, keeping totals in step. */
    const retire = (rows: ReadonlyArray<{ id: string; bytes: number }>, now: number) => {
        let bytes = 0;
        for (const row of rows) {
            sql.query(
                "UPDATE generations SET retired_at = ? WHERE id = ? AND retired_at IS NULL",
                now,
                row.id
            );
            bytes += Number(row.bytes);
        }
        if (rows.length > 0)
            sql.query(
                "UPDATE totals SET live_bytes = live_bytes - ?, live_entries = live_entries - ? WHERE id = 1",
                bytes,
                rows.length
            );
    };

    const lookup: SqlIndex["lookup"] = (key, secondaryKey, now, settings) => {
        const since = now - settings.retentionMs;
        const entries = sql.query<{
            value: Uint8Array | null;
            value_object: string | null;
            blob_id: string | null;
        }>(
            `SELECT value, value_object, blob_id FROM generations
             WHERE key = ? AND retired_at IS NULL AND stored_at > ?
             ORDER BY seq DESC LIMIT ?`,
            key,
            since,
            settings.entriesPerKey
        );
        if (entries.length > 0)
            return {
                kind: "exact",
                entries: entries.map((row) => ({
                    value: row.value,
                    valueObject: row.value_object,
                    blobId: row.blob_id,
                })),
            };
        const fallback = sql.query<{ key: Uint8Array }>(
            `SELECT a.key FROM associations a
             WHERE a.secondary_key = ? AND EXISTS (
                 SELECT 1 FROM generations g WHERE g.key = a.key AND g.retired_at IS NULL AND g.stored_at > ?
             )`,
            secondaryKey,
            since
        )[0];
        return fallback ? { kind: "fallback", key: fallback.key } : undefined;
    };

    const publish: SqlIndex["publish"] = (publication, now, settings) =>
        sql.transaction(() => {
            sql.query(
                "INSERT INTO settings (id, json) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json",
                JSON.stringify(settings)
            );
            const { next_seq: seq } = sql.query<{ next_seq: number }>(
                "SELECT next_seq FROM totals WHERE id = 1"
            )[0]!;
            sql.query(
                `INSERT INTO generations (id, key, seq, value, value_object, blob_id, bytes, stored_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                publication.id,
                publication.key,
                seq,
                publication.value,
                publication.valueObject,
                publication.blobId,
                publication.bytes,
                now
            );
            sql.query(
                `UPDATE totals SET next_seq = next_seq + 1, live_bytes = live_bytes + ?, live_entries = live_entries + 1
                 WHERE id = 1`,
                publication.bytes
            );
            sql.query(
                `INSERT INTO associations (secondary_key, key) VALUES (?, ?)
                 ON CONFLICT (secondary_key) DO UPDATE SET key = excluded.key`,
                publication.secondaryKey,
                publication.key
            );
            // Keep the key's newest entries.
            retire(
                sql.query<{ id: string; bytes: number }>(
                    `SELECT id, bytes FROM generations WHERE key = ? AND retired_at IS NULL
                     ORDER BY seq DESC LIMIT -1 OFFSET ?`,
                    publication.key,
                    settings.entriesPerKey
                ),
                now
            );
            // Over budget, retire the oldest entries, never the one just stored.
            for (;;) {
                const current = totals();
                if (current.liveBytes <= settings.maxBytes && current.liveEntries <= settings.maxEntries)
                    break;
                const oldest = sql.query<{ id: string; bytes: number }>(
                    "SELECT id, bytes FROM generations WHERE retired_at IS NULL AND id != ? ORDER BY seq LIMIT 64",
                    publication.id
                );
                if (oldest.length === 0) break;
                let { liveBytes, liveEntries } = current;
                const batch = [];
                for (const row of oldest) {
                    if (liveBytes <= settings.maxBytes && liveEntries <= settings.maxEntries) break;
                    batch.push(row);
                    liveBytes -= Number(row.bytes);
                    liveEntries -= 1;
                }
                retire(batch, now);
            }
        });

    const collect: SqlIndex["collect"] = (now, settings, limit) =>
        sql.transaction(() => {
            const expired = sql.query<{ id: string; bytes: number }>(
                "SELECT id, bytes FROM generations WHERE retired_at IS NULL AND stored_at <= ? ORDER BY seq LIMIT ?",
                now - settings.retentionMs,
                limit
            );
            // Expired entries are already invisible, so they need no grace period.
            retire(expired, now - settings.retiredGraceMs);
            const doomed = sql.query<{
                id: string;
                key: Uint8Array;
                value_object: string | null;
                blob_id: string | null;
            }>(
                `SELECT id, key, value_object, blob_id FROM generations
                 WHERE retired_at IS NOT NULL AND retired_at <= ? ORDER BY retired_at LIMIT ?`,
                now - settings.retiredGraceMs,
                limit
            );
            const objects: string[] = [];
            const keys = new Map<string, Uint8Array>();
            for (const row of doomed) {
                sql.query("DELETE FROM generations WHERE id = ?", row.id);
                if (row.value_object !== null) objects.push(row.value_object);
                if (row.blob_id !== null) objects.push(blobObject(row.blob_id));
                keys.set(Array.from(row.key).join(","), row.key);
            }
            for (const key of keys.values())
                if (sql.query("SELECT 1 FROM generations WHERE key = ? LIMIT 1", key).length === 0)
                    sql.query("DELETE FROM associations WHERE key = ?", key);
            return { objects, more: expired.length === limit || doomed.length === limit };
        });

    const savedSettings = () => {
        const row = sql.query<{ json: string }>("SELECT json FROM settings WHERE id = 1")[0];
        return row ? (JSON.parse(row.json) as IndexSettings) : undefined;
    };

    const hasGenerations = () => sql.query("SELECT 1 FROM generations LIMIT 1").length > 0;

    return { lookup, publish, collect, totals, savedSettings, hasGenerations };
};
