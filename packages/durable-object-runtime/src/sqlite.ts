import * as SQLite from "@party-stack/sql-ontology-storage/sqlite";
import { Context } from "effect";
import { NativeAlarm, type DurableObjectAlarmStorage } from "./nativeAlarm.js";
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
