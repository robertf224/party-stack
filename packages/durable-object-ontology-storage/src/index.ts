import { BackendError } from "@party-stack/ontology-backend";
import { exclusiveOwnerLiveness, type BlobBytesService } from "@party-stack/ontology-storage/blobs";
import { Table, type TablesService } from "@party-stack/ontology-storage/tables";
import * as SQLite from "@party-stack/sql-ontology-storage/sqlite";
import { Context, Effect } from "effect";
import { durableObjectCapacity } from "./capacity.js";
import { NativeAlarm, type DurableObjectAlarmStorage } from "./nativeAlarm.js";
export { makeR2Bytes, r2BytesLayer, destroyDurableObjectOntologyStorage } from "./r2.js";
export type { R2BytesOptions } from "./r2.js";
import type { SQLiteDatabase, SQLiteStatement } from "@party-stack/sql-ontology-storage/sqlite";

export interface DurableObjectSqlCursor {
    toArray(): Record<string, unknown>[];
}

export type DurableObjectSqlBinding = ArrayBuffer | string | number | null;

export interface DurableObjectSqlStorage {
    readonly databaseSize?: number;
    exec(query: string, ...bindings: DurableObjectSqlBinding[]): DurableObjectSqlCursor;
}

export interface DurableObjectSQLiteStorage {
    readonly sql: DurableObjectSqlStorage;
    transactionSync<Result>(callback: () => Result): Result;
    transaction?<Result>(callback: (txn: DurableObjectAlarmStorage) => Promise<Result>): Promise<Result>;
    deleteAll(): Promise<void>;
}

export interface DurableObjectSQLiteDatabase extends SQLiteDatabase {
    prepare(sql: string): SQLiteStatement & { get(...parameters: unknown[]): unknown };
    transaction(body: () => void): () => void;
    destroy(): Promise<void>;
}

function normalizeBinding(binding: unknown): DurableObjectSqlBinding {
    if (ArrayBuffer.isView(binding)) {
        return new Uint8Array(binding.buffer, binding.byteOffset, binding.byteLength).slice().buffer;
    }
    if (
        binding === null ||
        typeof binding === "string" ||
        typeof binding === "number" ||
        binding instanceof ArrayBuffer
    ) {
        return binding;
    }
    throw new TypeError(`Unsupported Durable Object SQL binding: ${typeof binding}.`);
}

function createStatement(
    sql: DurableObjectSqlStorage,
    query: string
): SQLiteStatement & { get(...parameters: unknown[]): unknown } {
    const execute = (bindings: unknown[]) => sql.exec(query, ...bindings.map(normalizeBinding));
    return {
        all: (...bindings) => execute(bindings).toArray(),
        get: (...bindings) => execute(bindings).toArray()[0],
        run: (...bindings) => execute(bindings),
    };
}

const databases = new WeakMap<DurableObjectSQLiteStorage, DurableObjectSQLiteDatabase>();
export function createDurableObjectSQLiteDatabase(
    storage: DurableObjectSQLiteStorage
): DurableObjectSQLiteDatabase {
    const previous = databases.get(storage);
    if (previous) return previous;
    const database: DurableObjectSQLiteDatabase = {
        exec: (sql) => storage.sql.exec(sql),
        prepare: (sql) => createStatement(storage.sql, sql),
        transaction: (callback) => () => {
            storage.transactionSync(callback);
        },
        ...(storage.transaction
            ? {
                  transactionAsync: <A>(callback: (services?: Context.Context<never>) => Promise<A>) =>
                      storage.transaction!((txn) => callback(Context.make(NativeAlarm, { storage, txn }))),
              }
            : {}),
        destroy: () => storage.deleteAll(),
    };
    databases.set(storage, database);
    return database;
}

/** Supply the standard Effect SQL client from DO SQL and its native transaction boundary. */
export const sqlLayer = (storage: DurableObjectSQLiteStorage) =>
    SQLite.layer(createDurableObjectSQLiteDatabase(storage));

export interface DurableObjectOntologyStorageOptions {
    /** Quota depends on the deployment plan; omitted quotas remain unknown. */
    readonly storageLimitBytes?: number;
    readonly storage: DurableObjectSQLiteStorage;
    readonly ontologyId: string;
    readonly namespace?: string;
    /** Defaults to the shared inline SQLite byte store. */
    readonly bytes?: BlobBytesService;
}

const identity = Table.make<{ ontologyId: string }>({ name: "party-stack:durable-object:ontology" });

/** Records which ontology an object hosts, and refuses a different one: one ontology per object. */
export const claimDurableObjectOntology = (tables: TablesService, ontologyId: string) =>
    tables.transaction((tx) =>
        Effect.gen(function* () {
            const previous = yield* tx.get(identity, "identity");
            if (previous && previous.ontologyId !== ontologyId)
                return yield* new BackendError({
                    operation: "ontology",
                    kind: "Conflict",
                    message:
                        "A Durable Object hosts one ontology; use a different object for another ontology.",
                    retryable: false,
                });
            if (!previous) yield* tx.put(identity, "identity", { ontologyId });
        })
    );

/** Shared SQL Tables/blob composition. Platform bridges add no action or GC implementation. */
export const makeDurableObjectOntologyStorage = Effect.fn("DurableObjectStorage.make")(function* (
    options: DurableObjectOntologyStorageOptions
) {
    const namespace = options.namespace ?? options.ontologyId;
    const storage = yield* SQLite.makeStorage(createDurableObjectSQLiteDatabase(options.storage), {
        namespace,
        bytes: options.bytes,
        attachmentBytesRetentionMode: "authoritative",
        ownerLiveness: exclusiveOwnerLiveness(options.storage),
    });
    yield* claimDurableObjectOntology(storage.tables, options.ontologyId);
    return {
        ...storage,
        capacity: durableObjectCapacity(options.storage, options.storageLimitBytes),
    };
});
