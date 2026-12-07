import { SqliteClient } from "@effect/sql-sqlite-node";
import { Effect, Layer, Option, Scope, Semaphore, Stream } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";
import { concat } from "./Cbor.js";
import { Unavailable } from "./Errors.js";
import { makeSqlIndex, type SqlIndex } from "./SqlIndex.js";
import { CacheIndex, ObjectStore } from "./Storage.js";

/*
 * In-process storage for tests and local experiments: objects in a map, each project's
 * index in its own in-memory `node:sqlite` database. Everything lives until the process
 * exits. Index operations are serialized, as a Durable Object serializes them.
 */

export interface MemoryStorage {
    readonly objects: Map<string, Uint8Array>;
    /** Runs `use` with `project`'s index, creating it on first use. */
    readonly withIndex: <A, E>(
        project: string,
        use: (index: SqlIndex) => Effect.Effect<A, E>
    ) => Effect.Effect<A, E | Unavailable>;
}

/** A project's in-memory index, on its own `node:sqlite` database. */
export const makeMemoryIndex = makeSqlIndex.pipe(
    Effect.provideServiceEffect(SqlClient.SqlClient, SqliteClient.make({ filename: ":memory:" })),
    Effect.provide(Reactivity.layer)
);

export const makeMemoryStorage = (): MemoryStorage => {
    const objects = new Map<string, Uint8Array>();
    const indexes = new Map<string, SqlIndex>();
    const scope = Scope.makeUnsafe();
    const lock = Semaphore.makeUnsafe(1);
    const index = (project: string) =>
        Effect.suspend(() => {
            const found = indexes.get(project);
            if (found) return Effect.succeed(found);
            return makeMemoryIndex.pipe(
                Scope.provide(scope),
                Effect.tap((created) => Effect.sync(() => indexes.set(project, created))),
                Effect.mapError((cause) => new Unavailable({ message: "Could not open the index.", cause }))
            );
        });
    return {
        objects,
        withIndex: (project, use) => lock.withPermits(1)(Effect.flatMap(index(project), use)),
    };
};

const unavailable = (cause: unknown) => new Unavailable({ message: "The project index failed.", cause });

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
                        storage.withIndex(project, (index) =>
                            index
                                .lookup(key, secondaryKey, clock.currentTimeMillisUnsafe(), settings)
                                .pipe(Effect.mapError(unavailable))
                        )
                    ),
                publish: (project, publication, settings) =>
                    Effect.clockWith((clock) =>
                        storage.withIndex(project, (index) =>
                            index
                                .publish(publication, clock.currentTimeMillisUnsafe(), settings)
                                .pipe(Effect.mapError(unavailable))
                        )
                    ),
            })
        )
    );
