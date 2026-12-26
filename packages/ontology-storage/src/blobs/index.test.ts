import { expect, it } from "@effect/vitest";
import { Type as IRType, type OntologyIR } from "@party-stack/ontology-spec";
import { Arbitrary, Schema, Effect, Deferred, Fiber, Exit, Result, Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import * as Memory from "../memory/tables.js";
import { Table } from "../model.js";
import { byteSource } from "./bytes.js";
import { blobSpans } from "./ranges.js";
import {
    makeBlobStorage,
    collectActionAttachments,
    collectByteBlob,
    byteIO,
    type BlobBytesService,
} from "./index.js";

function memoryBytes() {
    const values = new Map<string, Blob>();
    const bytes: BlobBytesService = {
        read: (key) =>
            Effect.sync(() => {
                const value = values.get(key);
                return value === undefined ? undefined : byteSource(value);
            }),
        write: (key, value) =>
            collectByteBlob(value).pipe(
                Effect.map((blob) => {
                    values.set(key, blob);
                })
            ),
        delete: (key) =>
            Effect.sync(() => {
                values.delete(key);
            }),
    };
    return { values, bytes };
}

it.effect("native and streamed slices agree with Blob.slice and never replace full coverage", () =>
    Effect.gen(function* () {
        const content = new Blob(["abcdef"], { type: "text/plain" });
        for (const native of [false, true]) {
            const { values, bytes } = memoryBytes();
            const ranges: unknown[] = [];
            const blobs = yield* makeBlobStorage({
                namespace: "ranges",
                tables: yield* Memory.make(),
                bytes: native
                    ? {
                          ...bytes,
                          readRange: (key, range) =>
                              Effect.sync(() => {
                                  ranges.push(range);
                                  return byteSource(
                                      values.get(key)!.slice(range.offset, range.offset + range.length)
                                  );
                              }),
                      }
                    : bytes,
            });
            yield* blobs.stage("a", content);
            for (const range of [
                { offset: 1, length: 3 },
                { offset: 4 },
                { offset: 5, length: 100 },
                { offset: 6 },
                { offset: 30 },
                { offset: 1, length: 0 },
                { offset: 0 },
            ]) {
                const source = yield* blobs.readScoped("a", range);
                const expected = content.slice(
                    range.offset,
                    range.length === undefined ? undefined : range.offset + range.length
                );
                expect(source!.size).toBe(expected.size);
                expect(source!.type).toBe(content.type);
                const actual = yield* collectByteBlob(source!);
                expect(yield* Effect.promise(() => actual.text())).toBe(
                    yield* Effect.promise(() => expected.text())
                );
            }
            expect(ranges).toEqual(
                native
                    ? [
                          { offset: 1, length: 3 },
                          { offset: 4, length: 2 },
                          { offset: 5, length: 1 },
                      ]
                    : []
            );
            expect(Result.isFailure(yield* Effect.result(blobs.readScoped("a", { offset: -1 })))).toBe(true);
            expect((yield* blobs.metadata("a"))?.size).toBe(6);
        }
    })
);
const ownerBatch = Schema.Array(
    Schema.Struct({
        owner: Schema.Literals(["one", "two", "three", "four"]),
        bytes: Schema.Boolean,
        group: Schema.Literals(["a", "b"]),
        ids: Schema.Array(Schema.Literals(["x", "y", "z", "shared"])),
    })
);
it.effect.prop(
    "retention flags match the remaining owner graph after replacement, group release and abort",
    [
        Arbitrary.schema(
            Schema.Array(
                Schema.Struct({
                    changes: ownerBatch,
                    rollback: Schema.Boolean,
                    release: Schema.Literals(["a", "b", "skip"]),
                })
            )
        ),
    ],
    ([steps]) =>
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const storage = yield* makeBlobStorage({
                namespace: "graph",
                tables,
                bytes: memoryBytes().bytes,
            });
            const graph = new Map<string, (typeof ownerBatch.Type)[number]>();
            const seen = new Set<string>();
            for (const { changes, rollback, release } of steps) {
                const updates = new Map(changes.map((change) => [change.owner, change]));
                const result = yield* Effect.result(
                    tables.transaction((tx) =>
                        Effect.gen(function* () {
                            const roots = storage.in(tx);
                            yield* roots.retainMany([...updates.values()]);
                            if (release !== "skip") yield* roots.releaseGroup(release);
                            if (rollback) return yield* Effect.fail("rollback");
                        })
                    )
                );
                if (rollback) expect(result).toEqual(Result.fail("rollback"));
                else {
                    expect(Result.isSuccess(result)).toBe(true);
                    for (const [owner, change] of updates) {
                        graph.set(owner, change);
                        for (const id of change.ids) seen.add(id);
                    }
                    for (const [owner, s] of graph) if (s.group === release) graph.delete(owner);
                }
                const records = yield* storage.records();
                expect(new Set(records.map(({ value }) => value.id))).toEqual(seen);
                for (const { value } of records) {
                    const referencing = [...graph.values()].filter((s) =>
                        s.ids.some((id) => id === value.id)
                    );
                    expect(value.bytesRetained).toBe(referencing.some((s) => s.bytes));
                    expect(value.unreferencedAt === undefined).toBe(referencing.length > 0);
                }
            }
        }),
    { arbitrary: { runs: 150, size: 8, seed: "retention-graph-v1" } }
);

it.effect("one batch resolves aliases once and reconciles owners across pages and other pins", () =>
    Effect.gen(function* () {
        const tables = yield* Memory.make();
        const blobs = yield* makeBlobStorage({ namespace: "owners", tables, bytes: memoryBytes().bytes });
        yield* blobs.stage("local", new Blob(["bytes"]));
        yield* blobs.bindRemoteId("local", "remote");
        const owners = Array.from({ length: 263 }, (_, i) => ({
            owner: "owner-" + i,
            ids: ["remote", "local", "remote", "id-" + i],
            bytes: false,
            group: "rows",
        }));
        let reads = 0,
            writes = 0;
        const initial = yield* tables.transaction((tx) =>
            Effect.gen(function* () {
                const batch = blobs.in({
                    ...tx,
                    get: (table, key) => {
                        reads++;
                        return tx.get(table, key);
                    },
                    getMany: (table, keys) => {
                        reads++;
                        return tx.getMany(table, keys);
                    },
                    query: ((...args: Parameters<typeof tx.query>) => {
                        reads++;
                        return tx.query(...args);
                    }) as typeof tx.query,
                    put: (table, key, value) => {
                        writes++;
                        return tx.put(table, key, value);
                    },
                    putMany: (table, rows) => {
                        writes++;
                        return tx.putMany(table, rows);
                    },
                });
                yield* batch.retainMany(owners);
                const counts = { reads, writes };
                writes = 0;
                yield* batch.retainMany(owners.slice().reverse());
                expect(writes).toBe(0);
                yield* batch.retain("offline", ["remote"]);
                return counts;
            })
        );
        expect(initial.reads).toBeLessThanOrEqual(8);
        expect(initial.writes).toBe(2);
        expect(yield* blobs.metadata("local")).toMatchObject({
            bytesRetained: true,
            unreferencedAt: undefined,
        });
        expect((yield* blobs.records()).length).toBe(264);
        yield* tables.transaction((tx) =>
            blobs.in(tx).retainMany(owners.map(({ owner }) => ({ owner, ids: [] })))
        );
        expect(yield* blobs.metadata("remote")).toMatchObject({
            bytesRetained: true,
            unreferencedAt: undefined,
        });
        expect((yield* blobs.metadata("id-259"))?.unreferencedAt).toBeDefined();
        yield* tables.transaction((tx) => blobs.in(tx).release("offline"));
        expect((yield* blobs.metadata("remote"))?.unreferencedAt).toBeDefined();
    })
);
it.effect(
    "caught invalid batches have no partial roots and an aborted replacement leaves the graph intact",
    () =>
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const blobs = yield* makeBlobStorage({
                namespace: "atomic-roots",
                tables,
                bytes: memoryBytes().bytes,
            });
            yield* tables.transaction((tx) =>
                Effect.gen(function* () {
                    const roots = blobs.in(tx);
                    yield* roots.retain("old", ["kept"]);
                    for (const invalid of [
                        { owner: "bad", ids: [""] },
                        { owner: "old", ids: ["duplicate"] },
                    ]) {
                        const result = yield* Effect.result(
                            roots.retainMany([{ owner: "old", ids: ["new"] }, invalid])
                        );
                        expect(Result.isFailure(result)).toBe(true);
                    }
                })
            );
            const rolledBack = yield* Effect.result(
                tables.transaction((tx) =>
                    blobs
                        .in(tx)
                        .retainMany([{ owner: "old", ids: ["new"] }])
                        .pipe(Effect.andThen(Effect.fail("abort")))
                )
            );
            expect(Result.isFailure(rolledBack)).toBe(true);
            expect(yield* blobs.metadata("new")).toBeUndefined();
            expect(yield* blobs.metadata("kept")).toMatchObject({
                bytesRetained: true,
                unreferencedAt: undefined,
            });
        })
);

it("durable outbox roots compose atomically, survive reopen and preserve aliases after byte eviction", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const tables = yield* Memory.make();
                const { bytes, values } = memoryBytes();
                const blobs = yield* makeBlobStorage({ namespace: "retention", tables, bytes });
                yield* blobs.stage("local", new Blob(["payload"]));
                yield* tables.transaction((tx) => blobs.in(tx).retain("action:one", ["local"]));
                yield* blobs.bindRemoteId("local", "remote");
                const reopened = yield* makeBlobStorage({ namespace: "retention", tables, bytes });
                yield* tables.transaction((tx) => reopened.in(tx).retain("action:two", ["remote"]));
                expect(yield* reopened.collectGarbage({ olderThanMs: 0 })).toBe(0);
                yield* tables.transaction((tx) => reopened.in(tx).release("action:one"));
                expect(yield* reopened.collectGarbage({ olderThanMs: 0 })).toBe(0);
                yield* tables.transaction((tx) => reopened.in(tx).release("action:two"));
                expect(yield* reopened.collectGarbage({ olderThanMs: 0 })).toBe(1);
                expect(values.size).toBe(0);
                expect(yield* reopened.metadata("remote")).toMatchObject({
                    id: "local",
                    remoteId: "remote",
                    size: 7,
                });
                expect(yield* reopened.read("local")).toBeUndefined();
                yield* reopened.cache("remote", new Blob(["fetched"]));
                expect(
                    yield* Effect.promise(() =>
                        Effect.runPromise(reopened.read("local")).then((blob) => blob!.text())
                    )
                ).toBe("fetched");
            })
        )
    );
});

it.effect("retaining an unchanged graph through aliases avoids rewrites and preserves byte retention", () =>
    Effect.gen(function* () {
        const tables = yield* Memory.make();
        let writes = 0;
        const instrumented: typeof tables = {
            ...tables,
            transaction: (body) =>
                tables.transaction((tx) =>
                    body({
                        ...tx,
                        put: (table, key, value) => {
                            writes++;
                            return tx.put(table, key, value);
                        },
                        putMany: (table, rows) => {
                            writes += rows.length;
                            return tx.putMany(table, rows);
                        },
                        delete: (table, key) => {
                            writes++;
                            return tx.delete(table, key);
                        },
                    })
                ),
        };
        const { bytes } = memoryBytes();
        const blobs = yield* makeBlobStorage({ namespace: "unchanged-roots", tables: instrumented, bytes });
        yield* blobs.stage("local", new Blob(["payload"]));
        yield* blobs.bindRemoteId("local", "remote");
        yield* instrumented.transaction((tx) => blobs.in(tx).retain("pin", ["local"], { group: "offline" }));
        writes = 0;
        yield* instrumented.transaction((tx) =>
            blobs.in(tx).retain("pin", ["remote", "local", "remote"], { group: "offline" })
        );
        expect(writes).toBe(0);
        expect(yield* blobs.metadata("remote")).toMatchObject({
            bytesRetained: true,
            unreferencedAt: undefined,
        });
        expect(yield* blobs.collectGarbage({ olderThanMs: 0 })).toBe(0);
        yield* instrumented.transaction((tx) =>
            blobs.in(tx).retain("pin", ["remote"], { bytes: false, group: "offline" })
        );
        expect(yield* blobs.metadata("remote")).toMatchObject({
            bytesRetained: false,
            unreferencedAt: undefined,
        });
        expect(yield* blobs.collectGarbage({ olderThanMs: 0 })).toBe(1);
        expect(yield* blobs.metadata("local")).toBeDefined();
        yield* instrumented.transaction((tx) => blobs.in(tx).retain("pin", []));
        expect((yield* blobs.metadata("local"))?.unreferencedAt).toEqual(expect.any(Number));
    }).pipe(Effect.scoped)
);

it("failed enqueue transactions roll back roots and sole staged copies survive the cache eviction policy", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const tables = yield* Memory.make();
                const { bytes, values } = memoryBytes();
                const blobs = yield* makeBlobStorage({ namespace: "rollback", tables, bytes });
                yield* blobs.stage("staged", new Blob(["only-copy"]));
                yield* blobs.cache("remote", new Blob(["cache"]));
                const result = yield* Effect.result(
                    tables.transaction((tx) =>
                        blobs
                            .in(tx)
                            .retain("action", ["remote"])
                            .pipe(Effect.andThen(Effect.fail("enqueue rejected")))
                    )
                );
                expect(Result.isFailure(result)).toBe(true);
                expect(yield* blobs.collectGarbage({ olderThanMs: 0 })).toBe(1);
                expect(values.size).toBe(1);
                expect((yield* blobs.read("staged"))?.size).toBe(9);
            })
        )
    );
});

it("an old deletion cannot remove a newly cached generation", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const tables = yield* Memory.make();
                const { bytes, values } = memoryBytes();
                const deleting = yield* Deferred.make<void>();
                const finish = yield* Deferred.make<void>();
                let held = true;
                const blobs = yield* makeBlobStorage({
                    namespace: "generations",
                    tables,
                    bytes: {
                        ...bytes,
                        delete: (key) =>
                            Effect.gen(function* () {
                                if (held) {
                                    held = false;
                                    yield* Deferred.succeed(deleting, undefined);
                                    yield* Deferred.await(finish);
                                }
                                yield* bytes.delete(key);
                            }),
                    },
                });
                yield* blobs.cache("remote", new Blob(["old"]));
                const gc = yield* Effect.forkScoped(blobs.collectGarbage({ olderThanMs: 0 }));
                yield* Deferred.await(deleting);
                yield* blobs.cache("remote", new Blob(["new"]));
                yield* Deferred.succeed(finish, undefined);
                expect(yield* Fiber.join(gc)).toBe(1);
                expect(values.size).toBe(1);
                expect(
                    yield* Effect.promise(() =>
                        Effect.runPromise(blobs.read("remote")).then((blob) => blob!.text())
                    )
                ).toBe("new");
            })
        )
    );
});

it("a reader protects its generation while external byte IO is in flight", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const tables = yield* Memory.make();
                const { bytes } = memoryBytes();
                const reading = yield* Deferred.make<void>();
                const finish = yield* Deferred.make<void>();
                const blobs = yield* makeBlobStorage({
                    namespace: "readers",
                    tables,
                    bytes: {
                        ...bytes,
                        read: (key) =>
                            Deferred.succeed(reading, undefined).pipe(
                                Effect.andThen(Deferred.await(finish)),
                                Effect.andThen(bytes.read(key))
                            ),
                    },
                });
                yield* blobs.cache("remote", new Blob(["bytes"]));
                const reader = yield* Effect.forkScoped(blobs.read("remote"));
                yield* Deferred.await(reading);
                expect(yield* blobs.collectGarbage({ olderThanMs: 0 })).toBe(0);
                yield* Deferred.succeed(finish, undefined);
                expect((yield* Fiber.join(reader))?.size).toBe(5);
                expect(yield* blobs.collectGarbage({ olderThanMs: 0 })).toBe(1);
            })
        )
    );
});

it("cancellation waits for a non-cancelable writer and never publishes its late bytes", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const tables = yield* Memory.make();
                const { bytes, values } = memoryBytes();
                let started!: () => void;
                const writing = new Promise<void>((resolve) => {
                    started = resolve;
                });
                let finish!: () => void;
                const done = new Promise<void>((resolve) => {
                    finish = resolve;
                });
                const blobs = yield* makeBlobStorage({
                    namespace: "cancel",
                    tables,
                    bytes: {
                        ...bytes,
                        write: (key, value) =>
                            byteIO(async () => {
                                const blob = await Effect.runPromise(collectByteBlob(value));
                                started();
                                await done;
                                values.set(key, blob);
                            }),
                    },
                });
                const writer = yield* Effect.forkScoped(blobs.stage("local", new Blob(["late"])));
                yield* Effect.promise(() => writing);
                const interrupted = yield* Effect.forkScoped(Fiber.interrupt(writer));
                yield* Effect.yieldNow;
                finish();
                yield* Fiber.join(interrupted);
                expect(Exit.isFailure(yield* Fiber.await(writer))).toBe(true);
                expect((yield* blobs.metadata("local"))?.byteKey).toBeUndefined();
                yield* blobs.recover;
                expect(values.size).toBe(0);
            })
        )
    );
});

it("GC retries durable deletion intents after a byte-store failure", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const tables = yield* Memory.make();
                const { bytes, values } = memoryBytes();
                let fail = true;
                const blobs = yield* makeBlobStorage({
                    namespace: "delete-retry",
                    tables,
                    bytes: {
                        ...bytes,
                        delete: (key) => (fail ? Effect.fail("offline byte store") : bytes.delete(key)),
                    },
                });
                yield* blobs.cache("remote", new Blob(["cache"]));
                expect(Result.isFailure(yield* Effect.result(blobs.collectGarbage({ olderThanMs: 0 })))).toBe(
                    true
                );
                expect((yield* blobs.metadata("remote"))?.byteKey).toBeUndefined();
                expect(values.size).toBe(1);
                fail = false;
                const reopened = yield* makeBlobStorage({ namespace: "delete-retry", tables, bytes });
                yield* reopened.recover;
                expect(values.size).toBe(0);
            })
        )
    );
});

it("roots reject replacement writes, and recovery only removes abandoned owners", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const tables = yield* Memory.make();
                const { bytes, values } = memoryBytes();
                const alive = new Set<string>();
                const blobs = yield* makeBlobStorage({
                    namespace: "recovery",
                    tables,
                    bytes,
                    registerOwner: (owner) =>
                        Effect.acquireRelease(
                            Effect.sync(() => {
                                alive.add(owner);
                            }),
                            () =>
                                Effect.sync(() => {
                                    alive.delete(owner);
                                })
                        ),
                    isOwnerAlive: (owner) => Effect.sync(() => alive.has(owner)),
                });
                yield* blobs.stage("local", new Blob(["original"]));
                yield* tables.transaction((tx) => blobs.in(tx).retain("action", ["local"]));
                const result = yield* Effect.result(blobs.stage("local", new Blob(["replacement"])));
                expect(
                    Result.isFailure(result) &&
                        result.failure._tag === "BlobStorageError" &&
                        result.failure.kind
                ).toBe("Conflict");
                const writes = Table.make<{ id: string; byteKey: string; owner: string }>({
                    name: JSON.stringify(["ontology", "recovery", "blobs", "writes"]),
                });
                values.set("orphan", new Blob(["orphan"]));
                yield* tables.put(writes, "abandoned", {
                    id: "unused",
                    byteKey: "orphan",
                    owner: "dead-process",
                });
                alive.add("live-process");
                values.set("active", new Blob(["active"]));
                yield* tables.put(writes, "active", {
                    id: "unused",
                    byteKey: "active",
                    owner: "live-process",
                });
                yield* blobs.recover;
                expect(values.has("orphan")).toBe(false);
                expect(values.has("active")).toBe(true);
                expect(yield* tables.get(writes, "active")).toBeDefined();
                yield* tables.transaction((tx) => blobs.in(tx).release("action"));
            })
        )
    );
});

it("attachment dependencies follow nested ontology unions, results, maps and lists", () => {
    const ir: OntologyIR = {
        types: [],
        objectTypes: [],
        linkTypes: [],
        functions: [],
        actionTypes: [
            {
                name: "upload",
                displayName: "Upload",
                logic: [],
                parameters: [
                    {
                        name: "payload",
                        displayName: "Payload",
                        type: IRType.union({
                            variants: [
                                {
                                    name: "files",
                                    type: IRType.result({
                                        okType: IRType.map({
                                            keyType: IRType.string({}),
                                            valueType: IRType.list({ elementType: IRType.attachment({}) }),
                                        }),
                                        errType: IRType.string({}),
                                    }),
                                },
                            ],
                        }),
                    },
                ],
            },
        ],
    };
    const refs = collectActionAttachments(ir, "upload", {
        payload: {
            kind: "files",
            value: { kind: "ok", value: { first: [{ id: "one" }, { id: "two" }, { id: "one" }] } },
        },
    });
    expect(refs.map((ref) => ref.attachment.id)).toEqual(["one", "two"]);
});

it.effect("orphan grace expires raw staged bytes, and renewed ownership restarts the grace", () =>
    Effect.gen(function* () {
        const tables = yield* Memory.make();
        const { bytes, values } = memoryBytes();
        const blobs = yield* makeBlobStorage({ namespace: "orphan-grace", tables, bytes });
        yield* blobs.stage("raw", new Blob(["raw"]));
        yield* TestClock.adjust(59 * 60_000);
        expect(yield* blobs.collectGarbage({ olderThanMs: 0 })).toBe(0);
        yield* tables.transaction((tx) => blobs.in(tx).retain("draft", ["raw"], { bytes: false }));
        yield* TestClock.adjust(2 * 60_000);
        expect(yield* blobs.collectGarbage({ olderThanMs: 0 })).toBe(0);
        yield* tables.transaction((tx) => blobs.in(tx).release("draft"));
        expect(yield* blobs.collectGarbage({ olderThanMs: 0 })).toBe(0);
        yield* TestClock.adjust(60 * 60_000);
        expect(yield* blobs.collectGarbage({ olderThanMs: 0 })).toBe(1);
        expect(yield* blobs.metadata("raw")).toBeUndefined();
        expect(values.size).toBe(0);
    }).pipe(Effect.scoped)
);

it.effect(
    "identity roots permit cache eviction, byte pins do not; authoritative storage preserves referenced bytes",
    () =>
        Effect.gen(function* () {
            for (const retentionMode of ["cache", "authoritative"] as const) {
                const tables = yield* Memory.make();
                const { bytes } = memoryBytes();
                const blobs = yield* makeBlobStorage({
                    namespace: retentionMode,
                    tables,
                    bytes,
                    attachmentBytesRetentionMode: retentionMode,
                });
                yield* blobs.cache("remote", new Blob(["cache"]));
                yield* tables.transaction((tx) =>
                    blobs.in(tx).retain("object", ["remote"], { bytes: false })
                );
                yield* tables.transaction((tx) => blobs.in(tx).retain("offline", ["remote"]));
                expect(yield* blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 })).toBe(0);
                yield* tables.transaction((tx) => blobs.in(tx).release("offline"));
                expect(yield* blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 })).toBe(
                    retentionMode === "cache" ? 1 : 0
                );
                expect(yield* blobs.metadata("remote")).toBeDefined();
                yield* tables.transaction((tx) => blobs.in(tx).release("object"));
                expect(yield* blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 })).toBe(1);
                expect(yield* blobs.metadata("remote")).toBeUndefined();
            }
        }).pipe(Effect.scoped)
);

it.effect("transactional aliases merge a prior remote cache and transfer its retention roots", () =>
    Effect.gen(function* () {
        const tables = yield* Memory.make();
        const { bytes, values } = memoryBytes();
        const blobs = yield* makeBlobStorage({ namespace: "merge", tables, bytes });
        yield* blobs.stage("local", new Blob(["uploaded"]));
        yield* blobs.cache("remote", new Blob(["cached"]));
        yield* tables.transaction((tx) => blobs.in(tx).retain("remote-pin", ["remote"]));
        const failed = yield* Effect.result(
            tables.transaction((tx) =>
                blobs
                    .in(tx)
                    .bindRemoteId("local", "remote")
                    .pipe(Effect.andThen(Effect.fail("rollback")))
            )
        );
        expect(Result.isFailure(failed)).toBe(true);
        expect((yield* blobs.metadata("remote"))?.id).toBe("remote");
        yield* tables.transaction((tx) => blobs.in(tx).bindRemoteId("local", "remote"));
        yield* blobs.recover;
        expect(values.size).toBe(1);
        expect((yield* blobs.metadata("remote"))?.id).toBe("local");
        expect(yield* blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 })).toBe(0);
        yield* tables.transaction((tx) => blobs.in(tx).release("remote-pin"));
        expect(yield* blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 })).toBe(1);
    }).pipe(Effect.scoped)
);

it.effect("scoped reads pin file-backed content until the consumer finishes or is interrupted", () =>
    Effect.gen(function* () {
        const tables = yield* Memory.make();
        const { bytes } = memoryBytes();
        const blobs = yield* makeBlobStorage({ namespace: "stream-reader", tables, bytes });
        yield* blobs.cache("remote", new Blob(["streamable"]));
        const reader = yield* Scope.make();
        const content = yield* Scope.provide(blobs.readScoped("remote"), reader);
        expect(content).toBeDefined();
        expect(yield* blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 })).toBe(0);
        const received = yield* Effect.tryPromise(() =>
            new Response(Stream.toReadableStream(content!.stream)).text()
        );
        expect(received).toBe("streamable");
        yield* Scope.close(reader, Exit.void);
        expect(yield* blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 })).toBe(1);
    }).pipe(Effect.scoped)
);

it.effect("only cache retention may retain an attachment whose bytes are not local", () =>
    Effect.gen(function* () {
        const tables = yield* Memory.make();
        const { bytes } = memoryBytes();
        for (const retentionMode of ["cache", "authoritative"] as const) {
            const blobs = yield* makeBlobStorage({
                namespace: `availability:${retentionMode}`,
                tables,
                bytes,
                attachmentBytesRetentionMode: retentionMode,
            });
            const retained = yield* Effect.result(
                tables.transaction((tx) => blobs.in(tx).retain("object", ["missing"], { bytes: false }))
            );
            expect(Result.isFailure(retained)).toBe(retentionMode === "authoritative");
            if (Result.isFailure(retained)) expect(retained.failure).toMatchObject({ kind: "NotFound" });
            expect(yield* blobs.metadata("missing")).toEqual(
                retentionMode === "authoritative" ? undefined : expect.objectContaining({ id: "missing" })
            );
        }
    }).pipe(Effect.scoped)
);

it.effect("stages a generated stream incrementally and publishes its measured size only at EOF", () =>
    Effect.gen(function* () {
        const tables = yield* Memory.make();
        const { bytes } = memoryBytes();
        const blobs = yield* makeBlobStorage({ namespace: "recording", tables, bytes });
        const first = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const stream = Stream.concat(
            Stream.fromEffect(Deferred.succeed(first, undefined).pipe(Effect.as(new Uint8Array([1, 2])))),
            Stream.fromEffect(Deferred.await(finish).pipe(Effect.as(new Uint8Array([3]))))
        );
        const writer = yield* Effect.forkScoped(blobs.stage("audio", { type: "audio/webm", stream }));
        yield* Deferred.await(first);
        expect(yield* blobs.metadata("audio")).toMatchObject({ writing: expect.any(String) });
        expect((yield* blobs.metadata("audio"))?.byteKey).toBeUndefined();
        expect(yield* blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 })).toBe(0);
        yield* Deferred.succeed(finish, undefined);
        yield* Fiber.join(writer);
        expect(yield* blobs.metadata("audio")).toMatchObject({
            size: 3,
            type: "audio/webm",
            writing: undefined,
        });
    }).pipe(Effect.scoped)
);

it.effect(
    "rejects truncated streams and releases interrupted recording writes without publishing bytes",
    () =>
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const { bytes, values } = memoryBytes();
            const blobs = yield* makeBlobStorage({ namespace: "incomplete-streams", tables, bytes });
            expect(
                Result.isFailure(
                    yield* Effect.result(
                        blobs.stage("truncated", {
                            type: "",
                            size: 2,
                            stream: Stream.succeed(new Uint8Array([1])),
                        })
                    )
                )
            ).toBe(true);
            const started = yield* Deferred.make<void>();
            const stream = Stream.concat(
                Stream.fromEffect(Deferred.succeed(started, undefined).pipe(Effect.as(new Uint8Array([1])))),
                Stream.never
            );
            const writer = yield* Effect.forkScoped(blobs.stage("interrupted", { type: "", stream }));
            yield* Deferred.await(started);
            yield* Fiber.interrupt(writer);
            expect((yield* blobs.metadata("interrupted"))?.writing).toBeUndefined();
            expect((yield* blobs.metadata("interrupted"))?.byteKey).toBeUndefined();
            yield* blobs.recover;
            expect(values.size).toBe(0);
        }).pipe(Effect.scoped)
);

it("byte budgets reclaim toward the target while preserving staged and pinned bytes", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const tables = yield* Memory.make();
                const { bytes } = memoryBytes();
                const blobs = yield* makeBlobStorage({ namespace: "budget", tables, bytes });
                for (const id of ["one", "two", "pinned"]) {
                    yield* blobs.cache(id, new Blob(["x".repeat(100)]));
                    yield* blobs.bindRemoteId(id, id);
                }
                yield* tables.transaction((tx) => blobs.in(tx).retain("pin", ["pinned"], { bytes: true }));
                yield* blobs.stage("staged", new Blob(["s".repeat(100)]));
                expect(yield* blobs.usage).toBe(400);
                yield* blobs.updateMetadata("one", { size: 1 });
                expect(yield* blobs.usage).toBe(400);
                expect((yield* blobs.metadata("one"))?.size).toBe(100);
                yield* blobs.collectGarbage({
                    olderThanMs: 24 * 60 * 60_000,
                    maxBytes: 250,
                    targetBytes: 200,
                });
                expect(yield* blobs.usage).toBe(200);
                expect(yield* blobs.read("pinned")).toBeDefined();
                expect(yield* blobs.read("staged")).toBeDefined();
                const reopened = yield* makeBlobStorage({ namespace: "budget", tables, bytes });
                expect(yield* reopened.usage).toBe(200);
            })
        )
    );
});

it.effect("attachment eviction ranks age times size while excluding byte-retained data", () =>
    Effect.gen(function* () {
        const tables = yield* Memory.make();
        const { bytes } = memoryBytes();
        const blobs = yield* makeBlobStorage({ namespace: "score", tables, bytes });
        yield* blobs.cache("old-small", new Blob(["x"]));
        yield* blobs.bindRemoteId("old-small", "old-small");
        yield* TestClock.adjust(10_000);
        yield* blobs.cache("new-large", new Blob(["x".repeat(5000)]));
        yield* blobs.bindRemoteId("new-large", "new-large");
        yield* blobs.cache("pinned", new Blob(["x".repeat(20_000)]));
        yield* blobs.bindRemoteId("pinned", "pinned");
        yield* tables.transaction((tx) => blobs.in(tx).retain("offline-pin", ["pinned"], { bytes: true }));
        yield* TestClock.adjust(10_000);
        expect(yield* blobs.collectGarbage({ olderThanMs: 0, limit: 1 })).toBe(1);
        expect((yield* blobs.metadata("new-large"))?.byteKey).toBeUndefined();
        expect((yield* blobs.metadata("old-small"))?.byteKey).toBeDefined();
        expect((yield* blobs.metadata("pinned"))?.byteKey).toBeDefined();
    })
);

it("splits every interval into exactly the covered bytes and missing bytes", () => {
    for (let mask = 0; mask < 64; mask++) {
        const parts = Array.from({ length: 6 }, (_, offset) => ({
            offset,
            length: 1,
            byteKey: String(offset),
        })).filter((p) => mask & (1 << p.offset));
        for (let offset = 0; offset <= 7; offset++)
            for (let length = 0; length <= 7; length++) {
                const spans = blobSpans({ parts, size: 6 }, { offset, length });
                const actual = spans.flatMap((span) =>
                    Array.from({ length: span.length! }, (_, i) => [span.offset + i, span.part?.byteKey])
                );
                const expected = Array.from({ length: 6 }, (_, i) => i)
                    .slice(offset, offset + length)
                    .map((i) => [i, mask & (1 << i) ? String(i) : undefined]);
                expect(actual).toEqual(expected);
            }
    }
});

it.effect(
    "eviction splits immutable files, preserves disjoint ranges across reopen and releases exact bytes",
    () =>
        Effect.gen(function* () {
            const { bytes, values } = memoryBytes();
            const tables = yield* Memory.make();
            const open = makeBlobStorage({ namespace: "trim", bytes, tables });
            const blobs = yield* open;
            yield* blobs.cache("x", new Blob(["abcdefghij"]));
            const pin = (ranges: { offset: number; length?: number }[]) =>
                tables.transaction((tx) =>
                    blobs.in(tx).retain(
                        "pin",
                        ranges.map((range) => ({ id: "x", range }))
                    )
                );
            yield* pin([{ offset: 7 }, { offset: 1, length: 2 }, { offset: 2, length: 2 }]);
            const evict = blobs.collectGarbage({ olderThanMs: 0, maxBytes: 0 });
            const contents = () =>
                Effect.promise(() => Promise.all([...values.values()].map((file) => file.text())));
            const reader = yield* Scope.fork(yield* Effect.scope);
            yield* Scope.provide(blobs.readScoped("x"), reader);
            expect(yield* evict).toBe(0);
            yield* Scope.close(reader, Exit.void);
            expect(yield* evict).toBe(1);
            expect(yield* contents()).toEqual(["bcd", "hij"]);
            const reopened = yield* open;
            yield* pin([{ offset: 2, length: 2 }]);
            expect(yield* reopened.collectGarbage({ olderThanMs: 0, maxBytes: 0 })).toBe(1);
            expect(yield* contents()).toEqual(["cd"]);
            expect(yield* reopened.usage).toBe(2);
            yield* blobs.cacheRange("x", { offset: 0, length: 2 }, new Blob(["ab"]));
            expect(yield* evict).toBe(1);
            expect(yield* contents()).toEqual(["cd"]);
            yield* pin([]);
            expect(yield* evict).toBe(1);
            expect(values.size).toBe(0);
        })
);

it.effect("a new claim during a native cache cut keeps the original generation and discards the copy", () =>
    Effect.gen(function* () {
        const { bytes, values } = memoryBytes();
        const tables = yield* Memory.make();
        const entered = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const blobs = yield* makeBlobStorage({
            namespace: "race",
            tables,
            bytes: {
                ...bytes,
                readRange: (key, { offset, length }) =>
                    Effect.gen(function* () {
                        yield* Deferred.succeed(entered, undefined);
                        yield* Deferred.await(resume);
                        return byteSource(values.get(key)!.slice(offset, offset + length));
                    }),
            },
        });
        yield* blobs.cache("x", new Blob(["abcdefgh"]));
        yield* blobs.hold("x", { length: 2 });
        const evict = blobs.collectGarbage({ olderThanMs: 0, maxBytes: 0 });
        const running = yield* Effect.forkScoped(evict);
        yield* Deferred.await(entered);
        yield* tables.transaction((tx) => blobs.in(tx).retain("new", ["x"]));
        yield* Deferred.succeed(resume, undefined);
        expect(yield* Fiber.join(running)).toBe(0);
        expect(values.size).toBe(1);
        expect(yield* blobs.usage).toBe(8);
        yield* tables.transaction((tx) => blobs.in(tx).release("new"));
        expect(yield* evict).toBe(1);
        expect(values.size).toBe(1);
        expect(yield* blobs.usage).toBe(2);
    })
);
