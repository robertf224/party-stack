import {
    cloudflareCapacity,
    Runtime,
    RuntimePartition,
    type ResourceCapacity,
    type RuntimeError,
    type RuntimeService,
} from "@party-stack/runtime";
import { makeBytes } from "@party-stack/sql-ontology-storage/sqlite";
import { make as makeTables } from "@party-stack/sql-ontology-storage/tables";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { makeNativeAlarm } from "./nativeAlarm.js";
import { sqlLayer, type DurableObjectSQLiteStorage } from "./sqlite.js";
import type { BlobBytesService } from "@party-stack/ontology-storage/blobs";
import type { EncryptionKeyringService } from "@party-stack/ontology-storage/encrypted";

export interface DurableObjectRuntimeStorage extends DurableObjectSQLiteStorage {
    readonly sql: DurableObjectSQLiteStorage["sql"] & { readonly databaseSize: number };
    readonly transaction: NonNullable<DurableObjectSQLiteStorage["transaction"]>;
}

export interface DurableObjectRuntimeOptions {
    /** The object's `state.storage`. */
    readonly storage: DurableObjectRuntimeStorage;
    /** The runtime partition; a single-tenant object can use a fixed owner. */
    readonly owner: string;
    readonly namespace: string;
    /** Attachment bytes, such as R2 (`makeR2Bytes`). Defaults to bytes inline in the object's SQLite. */
    readonly bytes?: BlobBytesService;
    /** Keys for encrypted properties and credentials, such as from Workers secrets. */
    readonly encryptionKeyring?: EncryptionKeyringService;
    /** Optional SQLite budget for capacity estimates. Does not enforce a limit or count R2 bytes. */
    readonly storageLimitBytes?: number;
}

export interface DurableObjectRuntime extends RuntimeService {
    readonly capacity: ResourceCapacity;
    /** Await from the object's alarm handler. Failures propagate for native retry. */
    readonly alarm: Effect.Effect<void, RuntimeError>;
}

/** Acquire once per object, install all sources, then start runtime.scheduler. */
export const makeDurableObjectRuntime = Effect.fn("DurableObjectRuntime.make")(function* (
    options: DurableObjectRuntimeOptions
) {
    const capacity = cloudflareCapacity({
        sql: options.storage.sql,
        storageLimitBytes: options.storageLimitBytes,
    });
    const { bind, alarm } = makeNativeAlarm(options.storage);
    const sql = yield* Layer.build(sqlLayer(options.storage));
    const runtime = yield* Effect.gen(function* () {
        const client = yield* SqlClient.SqlClient;
        return yield* Runtime.make({
            tables: yield* makeTables(),
            blobBytes: options.bytes ?? (yield* makeBytes(client)),
            encryptionKeyring: options.encryptionKeyring,
            capacity,
            alarm: bind,
        });
    }).pipe(
        Effect.provideContext(sql),
        Effect.provideService(RuntimePartition, { owner: options.owner, namespace: options.namespace })
    );
    const result: DurableObjectRuntime = { ...runtime, capacity, alarm };
    return result;
});
