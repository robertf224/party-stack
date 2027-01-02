import { byteChunks, byteSource, configureNativeSha256 } from "@party-stack/ontology-storage/blobs";
import * as MemoryTables from "@party-stack/ontology-storage/memory/tables";
import { Runtime, RuntimeError, RuntimePartition, makeKeyMaterialStoreKeyring } from "@party-stack/runtime";
import { Platform, MemoryBlobBytesStore, type KeyMaterialStore } from "@party-stack/runtime";
import * as SqlTables from "@party-stack/sql-ontology-storage/tables";
import { Effect, Layer, Stream } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { CryptoDigestAlgorithm, digest } from "expo-crypto";
import { Paths } from "expo-file-system";
import { createExpoBrowserAuthentication } from "./createExpoBrowserAuthentication.js";
import { createExpoGeolocation } from "./createExpoGeolocation.js";
import { nativeKeyCodec } from "./encryptionKeys.js";
import { ExpoFileSystemBlobBytesStore } from "./ExpoFileSystemBlobBytesStore.js";
import { makeKeyMaterialStore } from "./ExpoKeyMaterialStore.js";
import { makeExpoNetworkLinks } from "./ExpoNetworkConnectivity.js";
import { hashStorageName } from "./hashStorageName.js";
import { openSqlite, deleteSqliteDatabase } from "./internal/sqlite.js";
import type { Geolocation } from "@party-stack/runtime";

// Content digests use the platform SHA-256; portable JavaScript hashing costs
// hundreds of milliseconds per MiB on Hermes. Bounded inputs only; see digestBytes.
configureNativeSha256((bytes) => digest(CryptoDigestAlgorithm.SHA256, bytes));

class ExpoMemoryBlobBytesStore extends MemoryBlobBytesStore {
    override readonly read = (id: string) =>
        Effect.sync(() => {
            const blob = this.blobs.get(id);
            if (blob === undefined) return;
            // Expo Blob.stream() enqueues views of one buffer. On Hermes the streams
            // polyfill can clone that whole buffer per view. Read it once per playback
            // and copy only the bounded chunks the consumer pulls.
            return {
                ...byteSource(blob),
                stream: byteChunks({
                    type: blob.type,
                    stream: Stream.fromEffect(Effect.tryPromise(() => blob.bytes())),
                }),
            };
        });
}

export interface ExpoRuntimeOptions {
    /** Persistent SQLite/filesystem storage by default; memory keeps native platform capabilities. */
    readonly storage?: "persistent" | "memory";
    /** Device location through expo-location by default. Permission is requested on
     * first use; add expo-location's config plugin for the platform purpose strings.
     * Pass `false` for none. */
    readonly geolocation?: Geolocation | false;
}

const geolocationOf = (options: ExpoRuntimeOptions) =>
    options.geolocation === false ? undefined : (options.geolocation ?? createExpoGeolocation());

export const make = Effect.fn("ExpoRuntime.make")(function* (options: ExpoRuntimeOptions = {}) {
    const { owner, namespace } = yield* RuntimePartition;
    const networkLinks = yield* makeExpoNetworkLinks();
    if (options.storage === "memory") {
        const materials = new Map<string, string>();
        const secrets: KeyMaterialStore = {
            get: (id) => Effect.sync(() => materials.get(id)),
            set: (id, value) =>
                Effect.sync(() => {
                    materials.set(id, value);
                }),
            delete: (id) =>
                Effect.sync(() => {
                    materials.delete(id);
                }),
        };
        return yield* Runtime.make({
            tables: yield* MemoryTables.make(),
            blobBytes: new ExpoMemoryBlobBytesStore(),
            encryptionKeyring: yield* makeKeyMaterialStoreKeyring(secrets, nativeKeyCodec),
            browserAuthentication: createExpoBrowserAuthentication(),
            geolocation: geolocationOf(options),
            networkLinks,
            capacity: { memory: Effect.succeed(undefined), storage: Effect.succeed(undefined) },
        });
    }
    const name = `party-stack:${owner}:${namespace}`;
    const storageName = `party-stack-${yield* Effect.tryPromise({ try: () => hashStorageName(JSON.stringify([owner, namespace])), catch: (cause) => new RuntimeError({ operation: "expoRuntime.name", cause }) })}`;
    const blobBytes = new ExpoFileSystemBlobBytesStore({
        directoryName: `${storageName}-blobs`,
    });
    const tables = Effect.gen(function* () {
        const { client, withAsyncPageRead } = yield* openSqlite(`${storageName}-storage.db`);
        // Batch native calls while staying within SQLite's legacy parameter limit.
        const storage = yield* SqlTables.make({ maxParameters: 900 }).pipe(
            Effect.provideService(SqlClient.SqlClient, client)
        );
        return { ...storage, withAsyncPageRead };
    });
    const secrets = makeKeyMaterialStore(`${name}:secrets`);
    const ownedTables = yield* tables;
    const encryptionKeyring = yield* makeKeyMaterialStoreKeyring(secrets, nativeKeyCodec);
    return yield* Runtime.make({
        blobBytes,
        capacity: {
            memory: Effect.succeed(undefined),
            storage: Effect.try({
                try: () => ({
                    scope: "filesystem" as const,
                    limitBytes: Paths.totalDiskSpace,
                    availableBytes: Paths.availableDiskSpace,
                }),
                catch: (cause) => new RuntimeError({ operation: "capacity.storage", cause }),
            }),
        },
        browserAuthentication: createExpoBrowserAuthentication(),
        geolocation: geolocationOf(options),
        encryptionKeyring,
        networkLinks,

        tables: ownedTables,
        destroy: Effect.gen(function* () {
            yield* Effect.try({
                try: () => deleteSqliteDatabase(`${storageName}-storage.db`),
                catch: (cause) => new RuntimeError({ operation: "destroy", cause }),
            });
            yield* blobBytes
                .clear()
                .pipe(Effect.mapError((cause) => new RuntimeError({ operation: "destroy", cause })));
        }),
    });
});
export const layer = (options: ExpoRuntimeOptions = {}) => Layer.effect(Runtime, make(options));
export const expoPlatform = (options: ExpoRuntimeOptions = {}) =>
    Platform.layer(layer(options), {
        browserAuthentication: createExpoBrowserAuthentication(),
        geolocation: geolocationOf(options),
    });
