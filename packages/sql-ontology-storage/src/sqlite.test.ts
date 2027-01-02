import { DatabaseSync } from "node:sqlite";
import { layer as sqliteLayer } from "@effect/sql-sqlite-node/SqliteClient";
import { byteChunks } from "@party-stack/ontology-storage/blobs";
import { Table } from "@party-stack/ontology-storage/tables";
import { Context, Effect, Exit, Stream } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import { expect, test } from "vitest";
import { makeBytes } from "./sqlite-bytes.js";
import { layer, makeClient, makeStorage, type SQLiteDatabase } from "./sqlite.js";
import { make } from "./tables.js";

test("storage composes with an Effect-owned SQLite client and carries its namespace", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const storage = yield* makeStorage({
                    namespace: "owned-sqlite",
                    attachmentBytesRetentionMode: "authoritative",
                });
                expect(storage.namespace).toBe("owned-sqlite");
                const rows = Table.make<{ id: string }>({ name: "effect-client" });
                yield* storage.tables.put(rows, "one", { id: "one" });
                expect(yield* storage.tables.get(rows, "one")).toEqual({ id: "one" });
                yield* storage.blobs.stage("photo", new Blob(["photo bytes"]));
                const blob = yield* storage.blobs.read("photo");
                expect(yield* Effect.promise(() => blob!.text())).toBe("photo bytes");
            }).pipe(Effect.provide(sqliteLayer({ filename: ":memory:" })))
        )
    );
});

test("native transaction services are scoped to the callback and preserve the caller context", async () => {
    const local = Context.Reference<number>("test/native", { defaultValue: () => 0 });
    const caller = Context.Reference<string>("test/caller", { defaultValue: () => "none" });
    let attempt = 0;
    const database: SQLiteDatabase = {
        prepare: () => {
            throw new Error("Unexpected query");
        },
        exec: () => {},
        transactionAsync: (body) => body(Context.make(local, ++attempt)),
    };
    await Effect.runPromise(
        Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const values = Effect.gen(function* () {
                return [yield* caller, yield* local];
            });
            expect(yield* sql.withTransaction(values)).toEqual(["outer", 1]);
            expect(yield* values).toEqual(["outer", 0]);
            expect(yield* sql.withTransaction(values)).toEqual(["outer", 2]);
            expect(yield* local).toBe(0);
        }).pipe(Effect.provide(layer(database)), Effect.provideService(caller, "outer"))
    );
});

for (const native of [false, true])
    test(`existing SQLite bridge preserves async rollback and cancellation (native=${native})`, async () => {
        const db = new DatabaseSync(":memory:");
        let commits = 0;
        let rollbacks = 0;
        const database: SQLiteDatabase = {
            prepare: (query) => db.prepare(query) as unknown as ReturnType<SQLiteDatabase["prepare"]>,
            exec: (query) => db.exec(query),
            ...(native
                ? {
                      transactionAsync: async <A>(body: () => Promise<A>) => {
                          db.exec("BEGIN IMMEDIATE");
                          try {
                              const value = await body();
                              db.exec("COMMIT");
                              commits++;
                              return value;
                          } catch (error) {
                              db.exec("ROLLBACK");
                              rollbacks++;
                              throw error;
                          }
                      },
                  }
                : {}),
        };
        try {
            await Effect.runPromise(
                Effect.gen(function* () {
                    const sql = yield* SqlClient.SqlClient;
                    const tables = yield* make();
                    const table = Table.make<number>({ name: "bridge" });
                    yield* tables.put(table, "before", 1);
                    const outcome = yield* Effect.exit(
                        tables.transaction((tx) =>
                            Effect.gen(function* () {
                                yield* tx.put(table, "failed", 2);
                                const context = yield* Effect.context<never>();
                                // TanStack callbacks must inherit the SQL transaction, including across Promises.
                                yield* Effect.promise(() =>
                                    Effect.runPromiseWith(context)(tables.put(table, "callback", 3))
                                );
                                yield* Effect.fail("rollback");
                            })
                        )
                    );
                    expect(Exit.isFailure(outcome)).toBe(true);
                    expect(yield* tables.get(table, "failed")).toBeUndefined();
                    expect(yield* tables.get(table, "callback")).toBeUndefined();
                    const controller = new AbortController();
                    const context = yield* Effect.context<never>();
                    const cancelled = Effect.runPromiseExitWith(context)(
                        tables.transaction((tx) =>
                            Effect.gen(function* () {
                                yield* tx.put(table, "cancelled", 4);
                                controller.abort();
                                yield* Effect.never;
                            })
                        ),
                        { signal: controller.signal }
                    );
                    expect(Exit.isFailure(yield* Effect.promise(() => cancelled))).toBe(true);
                    expect(yield* tables.get(table, "cancelled")).toBeUndefined();
                    expect(yield* tables.get(table, "before")).toBe(1);
                    yield* sql.withTransaction(sql`SELECT 1`);
                }).pipe(Effect.provide(layer(database)))
            );
            expect(native ? commits > 0 : commits === 0).toBe(true);
            expect(rollbacks).toBe(native ? 2 : 0);
        } finally {
            db.close();
        }
    });

test("SQLite byte IO streams large objects through bounded BLOB rows", async () => {
    const db = new DatabaseSync(":memory:");
    const database: SQLiteDatabase = {
        prepare: (query) => db.prepare(query) as unknown as ReturnType<SQLiteDatabase["prepare"]>,
        exec: (query) => db.exec(query),
    };
    try {
        await Effect.runPromise(
            Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                const bytes = yield* makeBytes(sql);
                yield* bytes.write("large", {
                    type: "application/octet-stream",
                    stream: Stream.succeed(new Uint8Array(3 * 1024 * 1024)),
                });
                const stats = yield* sql<{
                    maximum: number;
                    count: number;
                }>`SELECT MAX(length(bytes)) AS maximum, COUNT(*) AS count FROM party_blob_chunks`;
                expect(stats[0]).toEqual({ maximum: 64 * 1024, count: 48 });
                const source = yield* bytes.read("large");
                expect(source?.size).toBe(3 * 1024 * 1024);
                expect(
                    yield* byteChunks(source!).pipe(
                        Stream.runFold(
                            () => 0,
                            (total, chunk) => total + chunk.length
                        )
                    )
                ).toBe(3 * 1024 * 1024);
                yield* bytes.delete("large");
                expect(yield* bytes.read("large")).toBeUndefined();
                expect(
                    (yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM party_blob_chunks`)[0]?.count
                ).toBe(0);
            }).pipe(Effect.provide(layer(database)))
        );
    } finally {
        db.close();
    }
});

test("statement reuse is bounded per connection and respects unprepared execution", async () => {
    const db = new DatabaseSync(":memory:");
    let prepared = 0;
    const adapter: SQLiteDatabase = {
        exec: (q) => db.exec(q),
        prepare: (q) => {
            prepared++;
            return db.prepare(q) as unknown as ReturnType<SQLiteDatabase["prepare"]>;
        },
    };
    try {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const sql = yield* makeClient(adapter, { statementCacheSize: 2 });
                    const query = "SELECT ? AS item";
                    const item = (n: number) => sql.unsafe<{ item: number }>(query, [n]);
                    expect((yield* item(1))[0]?.item).toBe(1);
                    expect(yield* item(2).values).toEqual([[2]]);
                    expect((yield* item(3))[0]?.item).toBe(3);
                    expect(prepared).toBe(1);
                    expect(yield* item(4).valuesUnprepared).toEqual([[4]]);
                    expect((yield* item(5).unprepared)[0]?.item).toBe(5);
                    expect(prepared).toBe(3);
                    yield* sql.unsafe("SELECT 1");
                    yield* item(6);
                    yield* sql.unsafe("SELECT 2");
                    yield* item(7);
                    expect(prepared).toBe(5);
                    yield* sql.unsafe("SELECT 1");
                    expect(prepared).toBe(6);
                    const other = yield* makeClient(adapter, { statementCacheSize: 2 });
                    yield* other.unsafe(query, [1]);
                    expect(prepared).toBe(7);
                    expect(yield* Effect.isFailure(makeClient(adapter, { statementCacheSize: -1 }))).toBe(
                        true
                    );
                })
            ).pipe(Effect.provide(Reactivity.layer))
        );
    } finally {
        db.close();
    }
});
