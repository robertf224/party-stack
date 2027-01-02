import { classifyBackendFailure } from "@party-stack/ontology-backend";
import { BackendError } from "@party-stack/ontology-backend";
import { makeBlobStorage, exclusiveOwnerLiveness } from "@party-stack/ontology-storage/blobs";
import { collectByteBlob, byteSource, hasBlobBytes } from "@party-stack/ontology-storage/blobs";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Runtime } from "@party-stack/runtime";
import { MemoryBlobBytesStore } from "@party-stack/runtime";
import { runtimeFixtureContext } from "@party-stack/runtime/testing";
import { closeRuntimeFixture } from "@party-stack/runtime/testing";
import { Context, Exit, Fiber, Scope } from "effect";
import { Deferred, Effect, Stream } from "effect";
import { expect, test, vi } from "vite-plus/test";
import {
    makeBlobManagerFromStorage,
    type BlobManagerService,
    type BlobManagerOptions as NativeBlobManagerOptions,
} from "./manager.js";
import type {
    PartialBlobMetadata,
    BlobReadOptions,
    BlobMetadataOptions,
} from "@party-stack/ontology-replica/attachments";
import type { BlobStorageService, ByteInput, ByteSource } from "@party-stack/ontology-storage/blobs";
import type { RuntimeService } from "@party-stack/runtime";
import type { RuntimeFixtureOptions } from "@party-stack/runtime/testing";

const makeBlobManager = Effect.fnUntraced(function* (options: NativeBlobManagerOptions) {
    const runtime = yield* Runtime;
    const storage = yield* makeBlobStorage({
        namespace: JSON.stringify([runtime.owner, runtime.namespace]),
        tables: runtime.tables,
        bytes: runtime.bytes,
        ...exclusiveOwnerLiveness(runtime.tables),
    }).pipe(Effect.mapError((cause) => classifyBackendFailure("attachment.storage", cause)));
    return yield* makeBlobManagerFromStorage({ ...options, storage });
});

export interface BlobRemoteSource {
    metadata?: (id: string, opts?: BlobMetadataOptions) => Promise<PartialBlobMetadata>;
    read: (id: string, opts?: BlobReadOptions) => Promise<ByteInput>;
}

export interface BlobManager {
    /** Native transactional storage for composition with a replica outbox. */
    readonly storage: Promise<BlobStorageService>;
    /** Resolves once blob metadata persistence has finished starting. */
    readonly ready: Promise<void>;
    stage: (id: string, blob: ByteInput) => Promise<void>;
    metadata: (id: string, opts?: BlobMetadataOptions) => Promise<PartialBlobMetadata & { id: string }>;
    open: (id: string, opts?: BlobReadOptions) => Promise<ByteSource>;
    read: (id: string, opts?: BlobReadOptions) => Promise<Blob>;
    bindRemoteId: (localId: string, remoteId: string) => Promise<void>;
    cleanup: () => Promise<void>;
}

export interface BlobManagerOptions {
    runtime: RuntimeService;
    scope: Scope.Scope;
    remote: BlobRemoteSource;
    gcTime?: number;
}

/** Test-only Promise runner over the native manager and its Scope. */
function blobManagerClient(
    service: BlobManagerService,
    run: <A>(effect: Effect.Effect<A, BackendError, Scope.Scope>, signal?: AbortSignal) => Promise<A>,
    cleanup: () => Promise<void> = () => Promise.resolve()
): BlobManager {
    return {
        storage: Promise.resolve(service.storage),
        ready: Promise.resolve(),
        stage: (id, input) => run(service.stage(id, input)),
        bindRemoteId: (id, remoteId) => run(service.bindRemoteId(id, remoteId)),
        open: (id, options) => run(service.open(id, options), options?.signal),
        read: (id, options) => run(service.read(id, options), options?.signal),
        metadata: (id, options) => run(service.metadata(id, options), options?.signal),
        cleanup,
    };
}

function createBlobManager(options: BlobManagerOptions): BlobManager {
    const runtime = options.runtime;
    const owner = Effect.runSync(Scope.fork(options.scope));
    const run = Effect.runPromiseWith(Context.make(Runtime, runtime));
    const initialized = run(
        Effect.flatMap(
            Effect.forkIn(
                Scope.provide(
                    makeBlobManager({
                        gcTime: options.gcTime,
                        remote: {
                            read: (id, settings) =>
                                Effect.tryPromise({
                                    try: (signal) =>
                                        options.remote.read(id, {
                                            ...settings,
                                            signal: settings?.signal
                                                ? AbortSignal.any([settings.signal, signal])
                                                : signal,
                                        }),
                                    catch: (cause) => classifyBackendFailure("attachment.read", cause),
                                }),
                            metadata: options.remote.metadata
                                ? (id, settings) =>
                                      Effect.tryPromise({
                                          try: (signal) =>
                                              options.remote.metadata!(id, {
                                                  ...settings,
                                                  signal: settings?.signal
                                                      ? AbortSignal.any([settings.signal, signal])
                                                      : signal,
                                              }),
                                          catch: (cause) =>
                                              classifyBackendFailure("attachment.metadata", cause),
                                      })
                                : undefined,
                        },
                    }),
                    owner
                ),
                owner
            ),
            Fiber.join
        )
    );
    let closing: Promise<void> | undefined;
    const cleanup = () => (closing ??= Effect.runPromise(Scope.close(owner, Exit.void)));
    const client = initialized.then((service) =>
        blobManagerClient(service, (effect, signal) => run(Scope.provide(effect, owner), { signal }), cleanup)
    );
    const storage = initialized.then((service) => service.storage);
    const ready = initialized.then(() => undefined);
    void client.catch(() => undefined);
    void storage.catch(() => undefined);
    void ready.catch(() => undefined);
    return {
        storage,
        ready,
        cleanup,
        stage: async (id, input) => (await client).stage(id, input),
        bindRemoteId: async (id, remoteId) => (await client).bindRemoteId(id, remoteId),
        open: async (id, settings) => (await client).open(id, settings),
        read: async (id, settings) => (await client).read(id, settings),
        metadata: async (id, settings) => (await client).metadata(id, settings),
    };
}

test("native blob facade loads metadata on demand and preserves remote aliases after eviction", async () => {
    const tables = await Effect.runPromise(Memory.make());
    const bytes = new MemoryBlobBytesStore();
    const runtime: RuntimeFixtureOptions = {
        owner: "user",
        namespace: "native",
        tables: Effect.succeed(tables),

        blobBytes: bytes,
    };
    runtimeFixtureContext(runtime);
    const read = vi.fn(() => Promise.resolve(new Blob(["refetched"], { type: "text/plain" })));
    const manager = createBlobManager({
        runtime: runtimeFixtureContext(runtime).service,
        scope: runtimeFixtureContext(runtime).scope,
        remote: { read },
        gcTime: Infinity,
    });
    try {
        await manager.ready;
        await manager.stage("local", new File(["staged"], "file.txt", { type: "text/plain" }));
        expect(await manager.metadata("local")).toMatchObject({ id: "local", size: 6, name: "file.txt" });
        expect(read).not.toHaveBeenCalled();
        await manager.bindRemoteId("local", "remote");
        expect(await (await manager.read("remote")).text()).toBe("staged");
        const storage = await manager.storage!;
        await Effect.runPromise(storage.collectGarbage({ olderThanMs: 0 }));
        expect(bytes.blobs.size).toBe(0);
        expect(await (await manager.read("local")).text()).toBe("refetched");
        expect(read).toHaveBeenCalledWith("remote", expect.anything());
        const records = (await Effect.runPromise(storage.records())).map((row) => row.value);
        expect(records).toMatchObject([{ id: "local", remoteId: "remote" }]);
        await Effect.runPromise(tables.transaction((tx) => storage.in(tx).retain("pending", ["local"])));
        bytes.blobs.clear();
        expect(await (await manager.read("local")).text()).toBe("refetched");
        expect(await manager.metadata("local")).toMatchObject({ name: "file.txt" });
        await Effect.runPromise(tables.transaction((tx) => storage.in(tx).release("pending")));
    } finally {
        await manager.cleanup();
        await closeRuntimeFixture(runtime);
    }
});

test("native blob cleanup aborts remote work and fences a late non-cancelable response", async () => {
    const tables = await Effect.runPromise(Memory.make());
    const bytes = new MemoryBlobBytesStore();
    const runtime: RuntimeFixtureOptions = {
        owner: "user",
        namespace: "cancel",
        tables: Effect.succeed(tables),

        blobBytes: bytes,
    };
    runtimeFixtureContext(runtime);
    let signal: AbortSignal | undefined;
    let finish!: (value: Blob) => void;
    const response = new Promise<Blob>((resolve) => {
        finish = resolve;
    });
    const manager = createBlobManager({
        runtime: runtimeFixtureContext(runtime).service,
        scope: runtimeFixtureContext(runtime).scope,
        gcTime: Infinity,
        remote: {
            read: (_id, options) => {
                signal = options?.signal;
                return response;
            },
        },
    });
    const pending = manager.read("remote").catch((error: unknown) => error);
    try {
        await vi.waitFor(() => expect(signal).toBeDefined());
        await manager.cleanup();
        expect(signal?.aborted).toBe(true);
        finish(new Blob(["late"]));
        await pending;
        await new Promise<void>((resolve) => queueMicrotask(resolve));
        expect(bytes.blobs.size).toBe(0);
    } finally {
        finish(new Blob());
        await manager.cleanup();
        await closeRuntimeFixture(runtime);
    }
});

test("a cold read delivers its first bytes before EOF and commits the cache before completion", async () => {
    const runtime: RuntimeFixtureOptions = {
        owner: "user",
        namespace: "progressive",
        tables: Memory.make(),
        blobBytes: new MemoryBlobBytesStore(),
    };
    runtimeFixtureContext(runtime);
    const release = Effect.runSync(Deferred.make<void>());
    const received = Effect.runSync(Deferred.make<void>());
    let finished = false;
    const read = vi.fn(async () => ({
        type: "text/plain",
        stream: Stream.concat(
            Stream.make(new TextEncoder().encode("first")),
            Stream.fromEffect(
                Deferred.await(release).pipe(
                    Effect.map(() => {
                        finished = true;
                        return new TextEncoder().encode("last");
                    })
                )
            )
        ),
    }));
    const manager = createBlobManager({
        runtime: runtimeFixtureContext(runtime).service,
        scope: runtimeFixtureContext(runtime).scope,
        remote: { read },
        gcTime: Infinity,
    });
    try {
        const source = await manager.open("remote");
        expect(finished).toBe(false);
        const consuming = Effect.runPromise(
            collectByteBlob({
                ...source,
                stream: source.stream.pipe(Stream.tap(() => Deferred.succeed(received, undefined))),
            })
        );
        await Effect.runPromise(Deferred.await(received).pipe(Effect.timeout("2 seconds")));
        expect(finished).toBe(false);
        expect(
            (await Effect.runPromise((await manager.storage).metadata("remote")))?.byteKey
        ).toBeUndefined();
        await Effect.runPromise(Deferred.succeed(release, undefined));
        expect(await (await consuming).text()).toBe("firstlast");
        expect((await Effect.runPromise((await manager.storage).metadata("remote")))?.byteKey).toBeDefined();
        expect(await (await manager.read("remote")).text()).toBe("firstlast");
        expect(await (await Effect.runPromise(collectByteBlob(source))).text()).toBe("firstlast");
        expect(read).toHaveBeenCalledOnce();
    } finally {
        await Effect.runPromise(Deferred.succeed(release, undefined));
        await manager.cleanup();
        await closeRuntimeFixture(runtime);
    }
});

test("canceling a progressive reader settles its partial write before another reader retries", async () => {
    const bytes = new MemoryBlobBytesStore();
    const runtime: RuntimeFixtureOptions = {
        owner: "user",
        namespace: "progressive-cancel",
        tables: Memory.make(),
        blobBytes: bytes,
    };
    runtimeFixtureContext(runtime);
    const release = Effect.runSync(Deferred.make<void>());
    const read = vi.fn(async () => ({
        type: "text/plain",
        stream: Stream.concat(
            Stream.make(new Uint8Array([1])),
            Stream.fromEffect(Deferred.await(release).pipe(Effect.as(new Uint8Array([2]))))
        ),
    }));
    const manager = createBlobManager({
        runtime: runtimeFixtureContext(runtime).service,
        scope: runtimeFixtureContext(runtime).scope,
        remote: { read },
        gcTime: Infinity,
    });
    try {
        const source = await manager.open("remote");
        expect(await Effect.runPromise(Stream.runCollect(Stream.take(source.stream, 1)))).toEqual([
            new Uint8Array([1]),
        ]);
        expect(
            (await Effect.runPromise((await manager.storage).metadata("remote")))?.writing
        ).toBeUndefined();
        expect(bytes.blobs.size).toBe(0);
        await Effect.runPromise(Deferred.succeed(release, undefined));
        expect(new Uint8Array(await (await manager.read("remote")).arrayBuffer())).toEqual(
            new Uint8Array([1, 2])
        );
        expect(read).toHaveBeenCalledTimes(2);
    } finally {
        await Effect.runPromise(Deferred.succeed(release, undefined));
        await manager.cleanup();
        await closeRuntimeFixture(runtime);
    }
});

test.each(["Forbidden", "Unauthenticated", "Unavailable", "InvalidResponse"] as const)(
    "metadata propagates %s without downloading attachment bytes",
    async (kind) => {
        const runtime: RuntimeFixtureOptions = {
            owner: "user",
            namespace: `metadata-${kind}`,
            tables: Memory.make(),
            blobBytes: new MemoryBlobBytesStore(),
        };
        runtimeFixtureContext(runtime);
        const error = new BackendError({ operation: "metadata", kind, message: "Failed", retryable: false });
        const read = vi.fn(async () => new Blob(["private"]));
        const manager = createBlobManager({
            runtime: runtimeFixtureContext(runtime).service,
            scope: runtimeFixtureContext(runtime).scope,
            remote: {
                read,
                metadata: async () => {
                    throw error;
                },
            },
        });
        try {
            await expect(manager.metadata("remote")).rejects.toBe(error);
            expect(read).not.toHaveBeenCalled();
        } finally {
            await manager.cleanup();
            await closeRuntimeFixture(runtime);
        }
    }
);

test.each(["unconsumed", "consuming"])(
    "aborting a %s source after headers releases its partial cache write",
    async (mode) => {
        const bytes = new MemoryBlobBytesStore();
        const runtime: RuntimeFixtureOptions = {
            owner: "user",
            namespace: "abort-source",
            tables: Memory.make(),
            blobBytes: bytes,
        };
        runtimeFixtureContext(runtime);
        const started = Effect.runSync(Deferred.make<void>());
        const stopped = Effect.runSync(Deferred.make<void>());
        let attempts = 0;
        const manager = createBlobManager({
            runtime: runtimeFixtureContext(runtime).service,
            scope: runtimeFixtureContext(runtime).scope,
            remote: {
                read: async () => ({
                    type: "text/plain",
                    stream:
                        ++attempts === 1
                            ? Stream.concat(Stream.make(new Uint8Array([1])), Stream.never).pipe(
                                  Stream.tap(() => Deferred.succeed(started, undefined)),
                                  Stream.ensuring(Deferred.succeed(stopped, undefined))
                              )
                            : Stream.make(new Uint8Array([2])),
                }),
            },
        });
        try {
            const abort = new AbortController();
            const source = await manager.open("remote", { signal: abort.signal });
            if (mode === "unconsumed") {
                // Exercise cancellation of an acquired producer, rather than one
                // aborted before its stream/finalizer ever starts.
                await Effect.runPromise(Deferred.await(started).pipe(Effect.timeout("2 seconds")));
                abort.abort();
            }
            const content =
                mode === "consuming"
                    ? {
                          ...source,
                          stream: source.stream.pipe(Stream.tap(() => Effect.sync(() => abort.abort()))),
                      }
                    : source;
            await expect(Effect.runPromise(collectByteBlob(content))).rejects.toBeDefined();
            await Effect.runPromise(Deferred.await(stopped).pipe(Effect.timeout("2 seconds")));
            const retried = await manager.read("remote");
            expect(new Uint8Array(await retried.arrayBuffer())).toEqual(new Uint8Array([2]));
            expect(attempts).toBe(2);
        } finally {
            await manager.cleanup();
            await closeRuntimeFixture(runtime);
        }
    }
);

test("closing a cold source scope settles its cache write and releases the read lock", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const bytes = new MemoryBlobBytesStore();
                const storage = yield* makeBlobStorage({
                    namespace: "scoped-cold",
                    tables: yield* Memory.make(),
                    bytes,
                });
                let active = 0;
                const manager = yield* makeBlobManagerFromStorage({
                    storage,
                    remote: {
                        read: () =>
                            Effect.acquireRelease(
                                Effect.sync(() => {
                                    active++;
                                    return { type: "text/plain", stream: Stream.never };
                                }),
                                () =>
                                    Effect.sync(() => {
                                        active--;
                                    })
                            ),
                    },
                });
                const owner = yield* Effect.scope;
                const first = yield* Scope.fork(owner);
                yield* Scope.provide(manager.open("remote"), first);
                expect(active).toBe(1);
                yield* Scope.close(first, Exit.void);
                expect(active).toBe(0);
                expect((yield* storage.metadata("remote"))?.writing).toBeUndefined();
                expect(bytes.blobs.size).toBe(0);
                const second = yield* Scope.fork(owner);
                yield* Scope.provide(manager.open("remote"), second).pipe(Effect.timeout("2 seconds"));
                expect(active).toBe(1);
                yield* Scope.close(second, Exit.void);
                expect(active).toBe(0);
            })
        )
    );
});

test("partial coverage survives reopening, requests only gaps, respects byte roots and recovers a lost file", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const tables = yield* Memory.make();
                const bytes = new MemoryBlobBytesStore();
                const calls: unknown[] = [];
                const file = new Blob(["0123456789"], { type: "text/plain" });
                const open = Effect.fnUntraced(function* () {
                    const storage = yield* makeBlobStorage({ namespace: "parts", tables, bytes });
                    return yield* makeBlobManagerFromStorage({
                        storage,
                        remote: {
                            read: (_, options) => {
                                const { offset = 0, length } = options?.range ?? {};
                                calls.push([offset, length]);
                                return Effect.succeed({
                                    ...byteSource(
                                        file.slice(offset, offset + (length ?? Infinity), file.type)
                                    ),
                                    totalSize: file.size,
                                });
                            },
                            metadata: () => Effect.die("No network metadata needed"),
                        },
                    });
                });
                const first = yield* Scope.fork(yield* Effect.scope);
                const a = yield* Scope.provide(open(), first);
                const part = yield* a.read("x", { range: { offset: 2, length: 4 } });
                expect(yield* Effect.promise(() => part.text())).toBe("2345");
                expect(yield* a.storage.usage).toBe(4);
                expect(hasBlobBytes(yield* a.storage.metadata("x"))).toBe(false);
                expect(yield* a.storage.read("x")).toBeUndefined();
                yield* Scope.close(first, Exit.void);
                const b = yield* open();
                const next = yield* b.read("x", { range: { offset: 4, length: 5 } });
                expect(yield* Effect.promise(() => next.text())).toBe("45678");
                const whole = yield* b.read("x");
                expect(yield* Effect.promise(() => whole.text())).toBe("0123456789");
                expect(calls).toEqual([
                    [2, 4],
                    [6, 3],
                    [0, 2],
                    [9, 1],
                ]);
                expect((yield* b.metadata("x", { select: ["size"] })).size).toBe(10);
                expect(yield* b.storage.usage).toBe(10);
                expect(hasBlobBytes(yield* b.storage.metadata("x"))).toBe(true);
                const stored = yield* b.storage.read("x");
                expect(yield* Effect.promise(() => stored!.text())).toBe("0123456789");
                const key = (yield* b.storage.metadata("x"))!.parts![1]!.byteKey;
                bytes.blobs.delete(key);
                const repaired = yield* b.read("x");
                expect(yield* Effect.promise(() => repaired.text())).toBe("0123456789");
                expect(calls.slice(4)).toEqual([[2, 4]]);
                yield* tables.transaction((tx) => b.storage.in(tx).retain("pin", ["x"], { bytes: true }));
                expect(yield* b.storage.collectGarbage({ olderThanMs: 0, maxBytes: 1 })).toBe(0);
                yield* tables.transaction((tx) => b.storage.in(tx).release("pin"));
                expect(yield* b.storage.collectGarbage({ olderThanMs: 0, maxBytes: 1 })).toBe(1);
                expect(yield* b.storage.usage).toBe(0);
                expect(bytes.blobs.size).toBe(0);
            })
        )
    );
});

test("truncated, interrupted and inconsistent reads cannot publish coverage", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const bytes = new MemoryBlobBytesStore();
                const storage = yield* makeBlobStorage({
                    namespace: "partial",
                    tables: yield* Memory.make(),
                    bytes,
                });
                const range = { offset: 3, length: 2 };
                const untrusted = {
                    type: "text/plain",
                    size: 2,
                    totalSize: 8,
                    stream: Stream.make(new Uint8Array([3])),
                };
                expect(Exit.isFailure(yield* Effect.exit(storage.cacheRange("file", range, untrusted)))).toBe(
                    true
                );
                expect(
                    Exit.isFailure(
                        yield* Effect.exit(storage.cacheRange("file", range, { ...untrusted, size: 1 }))
                    )
                ).toBe(true);
                const ready = yield* Deferred.make<void>();
                const writer = yield* Effect.forkScoped(
                    storage.cacheRange("file", range, {
                        ...untrusted,
                        stream: Stream.concat(
                            untrusted.stream,
                            Stream.fromEffect(
                                Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.never))
                            )
                        ),
                    })
                );
                yield* Deferred.await(ready);
                yield* Fiber.interrupt(writer);
                yield* storage.recover;
                expect((yield* storage.metadata("file"))?.parts).toBeUndefined();
                expect(yield* storage.usage).toBe(0);
                expect(bytes.blobs.size).toBe(0);
                yield* storage.cacheRange("file", { offset: 9, length: 1 }, new Blob([]));
                expect((yield* storage.metadata("file"))?.size).toBeUndefined();
                yield* storage.cacheRange("file", range, new Blob(["ab"]));
                const inconsistent = yield* Effect.result(storage.updateMetadata("file", { size: 2 }));
                expect(inconsistent._tag).toBe("Failure");
                expect(hasBlobBytes(yield* storage.metadata("file"))).toBe(false);
                expect(yield* storage.usage).toBe(2);
                expect(
                    Exit.isFailure(yield* Effect.exit(storage.cacheRange("file", range, new Blob(["bc"]))))
                ).toBe(true);
                expect(yield* storage.usage).toBe(2);
                expect(yield* storage.read("file")).toBeUndefined();
            })
        )
    );
});

test("two concurrent overlapping requests fetch shared bytes once", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const storage = yield* makeBlobStorage({
                    namespace: "overlap",
                    tables: yield* Memory.make(),
                    bytes: new MemoryBlobBytesStore(),
                });
                const original = new Blob(["abcdefghij"]);
                const counts = Array<number>(10).fill(0);
                const manager = yield* makeBlobManagerFromStorage({
                    storage,
                    remote: {
                        read: (_, settings) =>
                            Effect.gen(function* () {
                                const { offset = 0, length = 10 } = settings!.range!;
                                for (let i = offset; i < offset + length; i++) counts[i]!++;
                                yield* Effect.sleep("5 millis");
                                return original.slice(offset, offset + length);
                            }),
                    },
                });
                const results = yield* Effect.all(
                    [
                        manager.read("x", { range: { offset: 0, length: 6 } }),
                        manager.read("x", { range: { offset: 3, length: 7 } }),
                    ],
                    { concurrency: 2 }
                );
                expect(yield* Effect.promise(() => Promise.all(results.map((b) => b.text())))).toEqual([
                    "abcdef",
                    "defghij",
                ]);
                expect(counts).toEqual(Array(10).fill(1));
                // An exact-length range does not prove EOF. An empty read immediately
                // after the last byte does, even if the provider omits the full size.
                expect(hasBlobBytes(yield* storage.metadata("x"))).toBe(false);
                yield* storage.cacheRange("x", { offset: 10 }, new Blob([]));
                expect(hasBlobBytes(yield* storage.metadata("x"))).toBe(true);
                expect((yield* manager.read("x")).size).toBe(10);
            })
        )
    );
});

test("video dimensions skip media payloads and survive offline using just two header ranges", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const data = new Uint8Array(24000);
                const dv = new DataView(data.buffer);
                const box = (offset: number, size: number, name: string) => {
                    dv.setUint32(offset, size);
                    data.set(new TextEncoder().encode(name), offset + 4);
                };
                box(0, 16, "ftyp");
                box(16, 19984, "mdat");
                box(20000, 148, "moov");
                box(20008, 140, "trak");
                box(20016, 104, "tkhd");
                data[20024] = 1;
                dv.setUint32(20024 + 88, 640 * 65536);
                dv.setUint32(20024 + 92, 360 * 65536);
                box(20120, 28, "mdia");
                box(20128, 20, "hdlr");
                data.set(new TextEncoder().encode("vide"), 20144);
                const file = new Blob([data], { type: "video/mp4" });
                const storage = yield* makeBlobStorage({
                    namespace: "movies",
                    tables: yield* Memory.make(),
                    bytes: new MemoryBlobBytesStore(),
                });
                const calls: unknown[] = [];
                const manager = yield* makeBlobManagerFromStorage({
                    storage,
                    remote: {
                        read: (_, settings) => {
                            const { offset = 0, length = 0 } = settings!.range!;
                            calls.push([offset, length]);
                            return Effect.succeed({
                                ...byteSource(file.slice(offset, offset + length, file.type)),
                                totalSize: file.size,
                            });
                        },
                    },
                });
                const settings = {
                    select: ["dimensions"] as const,
                    meta: { attachment: { id: "video", type: file.type } },
                };
                const result = yield* manager.metadata("video", settings);
                expect(result.dimensions).toEqual({ width: 640, height: 360 });
                expect(calls).toEqual([
                    [0, 4096],
                    [20000, 4000],
                ]);
                expect(yield* storage.usage).toBe(8096);
                // A second file has only the required headers and no derived metadata.
                for (const [offset, length] of [
                    [0, 24],
                    [20000, 148],
                ] as const)
                    yield* storage.cacheRange(
                        "offline",
                        { offset, length },
                        file.slice(offset, offset + length, file.type)
                    );
                expect((yield* storage.metadata("offline"))?.dimensions).toBeUndefined();
                const offline = yield* makeBlobManagerFromStorage({
                    storage,
                    remote: {
                        read: () => Effect.die("unexpected read"),
                        metadata: () => Effect.die("unexpected metadata"),
                    },
                });
                expect((yield* offline.metadata("offline", { select: ["dimensions"] })).dimensions).toEqual(
                    result.dimensions
                );
            })
        )
    );
});

test("a failed range writer cannot stall a backpressured download", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const storage = yield* makeBlobStorage({
                    namespace: "range-failure",
                    tables: yield* Memory.make(),
                    bytes: new MemoryBlobBytesStore(),
                });
                const manager = yield* makeBlobManagerFromStorage({
                    storage: { ...storage, cacheRange: () => storage.cacheRange("", {}, new Blob([])) },
                    remote: { read: () => Effect.succeed({ type: "text/plain", stream: Stream.never }) },
                });
                const result = yield* manager
                    .read("file", { range: { length: 256 } })
                    .pipe(Effect.result, Effect.timeout("2 seconds"));
                expect(result._tag).toBe("Failure");
            })
        )
    );
});
