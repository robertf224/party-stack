import {
    makeBlobStorage,
    type BlobBytesService,
    type BlobStorageOptions,
} from "@party-stack/ontology-storage/blobs";
import { Context, Effect, Exit, Layer, Semaphore, Stream, Scheduler } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import { classifySqliteError, SqlError } from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";
import { makeBytes } from "./sqlite-bytes.js";
import * as SqlTables from "./tables.js";
import type { Cause, Scope } from "effect";
import type { Connection } from "effect/sql/SqlConnection";

export interface SQLiteStatement {
    all(...parameters: unknown[]): unknown[];
    run(...parameters: unknown[]): unknown;
    readonly reader?: boolean;
}
export interface SQLiteDatabase {
    prepare(sql: string): SQLiteStatement;
    exec(sql: string): unknown;
    /** A native transaction can bind platform services for this body only. */
    transactionAsync?<A>(body: (services?: Context.Context<never>) => Promise<A>): Promise<A>;
}
class NativeTransactionFailure {
    constructor(readonly cause: Cause.Cause<unknown>) {}
}
const sqlError = (cause: unknown) =>
    new SqlError({
        reason: classifySqliteError(cause, { message: "SQLite execution failed", operation: "execute" }),
    });
const gates = new WeakMap<SQLiteDatabase, ReturnType<typeof Semaphore.makeUnsafe>>();

/** Adapt an existing synchronous SQLite connection without assuming ownership of its lifetime. */
export const makeClient = Effect.fnUntraced(function* (
    database: SQLiteDatabase,
    options: {
        /** Maximum number of reusable synchronous statements. Leave unset for one-use adapters. */
        readonly statementCacheSize?: number;
    } = {}
) {
    const limit = options.statementCacheSize ?? 0;
    if (!Number.isSafeInteger(limit) || limit < 0)
        return yield* sqlError(new RangeError("Expected a nonnegative SQLite statement cache size."));
    // A statement is scoped to its connection and is only used while the
    // connection is held. Keep generated bulk VALUES lists out of the cache.
    const cache = new Map<string, SQLiteStatement>();
    const prepare = (sql: string, reusable: boolean) => {
        if (!limit || !reusable || sql.length > 8192 || !/^(SELECT|INSERT|UPDATE|DELETE)\b/iu.test(sql))
            return database.prepare(sql);
        const prior = cache.get(sql);
        if (prior) cache.delete(sql);
        const statement = prior ?? database.prepare(sql);
        if (cache.size >= limit) cache.delete(cache.keys().next().value!);
        cache.set(sql, statement);
        return statement;
    };
    const gate = yield* Effect.sync(() => {
        const existing = gates.get(database);
        if (existing) return existing;
        const created = Semaphore.makeUnsafe(1);
        gates.set(database, created);
        return created;
    });
    const execute = (sql: string, parameters: readonly unknown[], reusable = true) =>
        Effect.try({
            try: () => {
                const statement = prepare(sql, reusable);
                if (statement.reader === false) {
                    statement.run(...parameters);
                    return [] as readonly Record<string, unknown>[];
                }
                return statement.all(...parameters) as readonly Record<string, unknown>[];
            },
            catch: sqlError,
        });
    const connection: Connection = {
        execute: (sql, parameters, transform) =>
            transform ? Effect.map(execute(sql, parameters), transform) : execute(sql, parameters),
        executeRaw: execute,
        executeUnprepared: (sql, parameters, transform) =>
            transform
                ? Effect.map(execute(sql, parameters, false), transform)
                : execute(sql, parameters, false),
        executeValues: (sql, parameters) =>
            Effect.map(execute(sql, parameters), (rows) => rows.map(Object.values)),
        executeValuesUnprepared: (sql, parameters) =>
            Effect.map(execute(sql, parameters, false), (rows) => rows.map(Object.values)),
        executeStream: (sql, parameters, transform) =>
            Stream.fromEffect(
                transform ? Effect.map(execute(sql, parameters), transform) : execute(sql, parameters)
            ).pipe(Stream.flatMap(Stream.fromIterable)),
    };
    const acquirer = Effect.acquireRelease(gate.take(1), () => gate.release(1)).pipe(Effect.as(connection));
    const client = yield* SqlClient.make({
        acquirer,
        driver: "sqlite",
        compiler: Statement.makeCompilerSqlite(),
        beginTransaction: "BEGIN IMMEDIATE",
        releaseSavepoint: (name) => `RELEASE SAVEPOINT ${name}`,
        spanAttributes: [["db.system.name", "sqlite"]],
    });
    if (database.transactionAsync) {
        const transactionAsync = database.transactionAsync.bind(database);
        // Request-owned scheduler timers can be blocked or discarded by a Durable
        // Object transaction. Keep fiber dispatch synchronous inside the native gate.
        const transactionScheduler = new Scheduler.MixedScheduler("sync");
        const native = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | SqlError, R> =>
            gate.withPermits(1)(
                Effect.flatMap(Effect.context<R>(), (context) =>
                    Effect.callback<A, E | SqlError>((resume) => {
                        const controller = new AbortController();
                        const pending = transactionAsync(async (services) => {
                            const active = services ? Context.merge(context, services) : context;
                            const exit = await Effect.runPromiseExitWith(active)(
                                effect.pipe(
                                    Effect.provideService(client.transactionService, [connection, 0]),
                                    Effect.provideService(Scheduler.Scheduler, transactionScheduler)
                                ),
                                { signal: controller.signal }
                            );
                            if (Exit.isFailure(exit)) throw new NativeTransactionFailure(exit.cause);
                            return exit.value;
                        }).then(
                            (value) => Exit.succeed(value),
                            (cause): Exit.Exit<A, E | SqlError> =>
                                cause instanceof NativeTransactionFailure
                                    ? Exit.failCause(cause.cause as Cause.Cause<E>)
                                    : Exit.fail(sqlError(cause))
                        );
                        void pending.then((exit) => resume(exit));
                        // Native rollback must finish before the connection's scope can close.
                        return Effect.promise(async () => {
                            controller.abort();
                            await pending;
                        });
                    })
                )
            );
        return Object.assign(client, { withTransaction: native, withoutTransforms: () => client });
    }
    return client;
});

export const layer = (database: SQLiteDatabase) =>
    Layer.effect(SqlClient.SqlClient, makeClient(database)).pipe(Layer.provide(Reactivity.layer));

/** SQLite byte storage is replaceable independently of Tables. */
export { makeBytes } from "./sqlite-bytes.js";

export interface SQLiteStorageOptions {
    readonly namespace: string;
    readonly bytes?: BlobBytesService;
    /** Attachment byte retention only. Replica caches can evict downloadable copies;
     * authoritative storage preserves referenced bytes. Defaults to cache.
     */
    readonly attachmentBytesRetentionMode?: BlobStorageOptions["attachmentBytesRetentionMode"];
    readonly ownerLiveness?: Pick<BlobStorageOptions, "registerOwner" | "isOwnerAlive">;
}
const makeStorageFromClient = Effect.fn("SQLiteStorage.make")(function* (options: SQLiteStorageOptions) {
    const sql = yield* SqlClient.SqlClient;
    const tables = yield* SqlTables.make();
    const bytes = options.bytes ?? (yield* makeBytes(sql));
    const blobs = yield* makeBlobStorage({
        namespace: options.namespace,
        attachmentBytesRetentionMode: options.attachmentBytesRetentionMode,
        tables,
        bytes,
        ...options.ownerLiveness,
    });
    return { namespace: options.namespace, tables, blobs, bytes };
});

/** Compose storage using an Effect SQL SQLite client, or adapt an existing platform database. */
export function makeStorage(options: SQLiteStorageOptions): ReturnType<typeof makeStorageFromClient>;
export function makeStorage(
    database: SQLiteDatabase,
    options: SQLiteStorageOptions
): Effect.Effect<
    Omit<Effect.Success<ReturnType<typeof makeStorageFromClient>>, "namespace">,
    Effect.Error<ReturnType<typeof makeStorageFromClient>> | SqlError,
    Scope.Scope
>;
export function makeStorage(
    databaseOrOptions: SQLiteDatabase | SQLiteStorageOptions,
    options?: SQLiteStorageOptions
) {
    if (!options) return makeStorageFromClient(databaseOrOptions as SQLiteStorageOptions);
    return makeClient(databaseOrOptions as SQLiteDatabase).pipe(
        Effect.provide(Reactivity.layer),
        Effect.flatMap((sql) =>
            makeStorageFromClient(options).pipe(Effect.provideService(SqlClient.SqlClient, sql))
        ),
        Effect.map(({ tables, blobs, bytes }) => ({ tables, blobs, bytes }))
    );
}
