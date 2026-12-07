import { DatabaseSync } from "node:sqlite";
import { Effect, Layer, Option, Stream } from "effect";
import { concat } from "./Cbor.js";
import { makeSqlIndex, type SqlDriver, type SqlIndex, type SqlValue } from "./SqlIndex.js";
import { CacheIndex, ObjectStore } from "./Storage.js";

/*
 * In-process storage for tests and local experiments, on Node's built-in SQLite. Everything
 * is lost when the process exits.
 */

const toBytes = (value: unknown) => (value instanceof Uint8Array ? new Uint8Array(value) : value);

/** A `node:sqlite` connection as an index driver. */
export const nodeSqliteDriver = (database: DatabaseSync): SqlDriver => ({
    query: <Row extends Record<string, SqlValue>>(sql: string, ...bindings: ReadonlyArray<SqlValue>) => {
        const statement = database.prepare(sql);
        const rows = statement.all(...(bindings as Array<SqlValue>)) as Array<Record<string, unknown>>;
        return rows.map((row) =>
            Object.fromEntries(Object.entries(row).map(([key, value]) => [key, toBytes(value)]))
        ) as Row[];
    },
    transaction: <A>(body: () => A): A => {
        if (database.isTransaction) return body();
        database.exec("BEGIN IMMEDIATE");
        try {
            const result = body();
            database.exec("COMMIT");
            return result;
        } catch (error) {
            database.exec("ROLLBACK");
            throw error;
        }
    },
});

export interface MemoryStorage {
    readonly objects: Map<string, Uint8Array>;
    readonly indexes: Map<string, SqlIndex>;
    readonly index: (project: string) => SqlIndex;
}

export const makeMemoryStorage = (): MemoryStorage => {
    const objects = new Map<string, Uint8Array>();
    const indexes = new Map<string, SqlIndex>();
    const index = (project: string) => {
        let found = indexes.get(project);
        if (!found) {
            found = makeSqlIndex(nodeSqliteDriver(new DatabaseSync(":memory:")));
            indexes.set(project, found);
        }
        return found;
    };
    return { objects, indexes, index };
};

/** Provides {@link ObjectStore} and {@link CacheIndex} over `storage`. */
export const layer = (storage: MemoryStorage = makeMemoryStorage()) =>
    Layer.mergeAll(
        Layer.succeed(
            ObjectStore,
            ObjectStore.of({
                upload: (name) =>
                    Effect.sync(() => {
                        const chunks: Uint8Array[] = [];
                        return {
                            write: (chunk) => Effect.sync(() => void chunks.push(chunk.slice())),
                            close: Effect.sync(() => {
                                const bytes = concat(chunks);
                                storage.objects.set(name, bytes);
                                return bytes.length;
                            }),
                        };
                    }),
                put: (name, bytes) => Effect.sync(() => void storage.objects.set(name, bytes.slice())),
                get: (name) =>
                    Effect.sync(() =>
                        Option.map(Option.fromUndefinedOr(storage.objects.get(name)), (bytes) => ({
                            size: bytes.length,
                            body: Stream.make(bytes),
                        }))
                    ),
                getBytes: (name) => Effect.sync(() => Option.fromUndefinedOr(storage.objects.get(name))),
                delete: (names) =>
                    Effect.sync(() => {
                        for (const name of names) storage.objects.delete(name);
                    }),
            })
        ),
        Layer.succeed(
            CacheIndex,
            CacheIndex.of({
                lookup: (project, key, secondaryKey, settings) =>
                    Effect.clockWith((clock) =>
                        Effect.sync(() =>
                            storage
                                .index(project)
                                .lookup(key, secondaryKey, clock.currentTimeMillisUnsafe(), settings)
                        )
                    ),
                publish: (project, publication, settings) =>
                    Effect.clockWith((clock) =>
                        Effect.sync(() =>
                            storage
                                .index(project)
                                .publish(publication, clock.currentTimeMillisUnsafe(), settings)
                        )
                    ),
            })
        )
    );
