import { createHash } from "node:crypto";
import { byteChunkSize } from "@party-stack/ontology-storage/blobs";
import { Table } from "@party-stack/ontology-storage/tables";
import { Runtime, Platform, collectByteBlob } from "@party-stack/runtime";
import { RuntimePartition } from "@party-stack/runtime";
import { acquireRuntime } from "@party-stack/runtime/testing";
import { runtimeFixtureContext } from "@party-stack/runtime/testing";
import { Deferred, Effect, Fiber, Layer, Stream } from "effect";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { openSqliteClient } from "./internal/sqlite.js";
import { make, expoPlatform, layer as platformLayer } from "./index.js";
const createExpoRuntime = (owner: string, namespace: string) =>
    make().pipe(Effect.provideService(RuntimePartition, { owner, namespace }));
const layer = (partition: { owner: string; namespace: string }) =>
    platformLayer().pipe(Layer.provide(Layer.succeed(RuntimePartition)(partition)));

const state = vi.hoisted(() => ({
    events: [] as string[],
    close: vi.fn(),
    delete: vi.fn(),
    open: vi.fn(),
    disconnect: vi.fn(),
    clear: vi.fn(),
    directory: vi.fn(),
    secrets: vi.fn(),
    authenticate: vi.fn(),
    generateKey: vi.fn(() => Promise.resolve("native-key")),
    importKey: vi.fn(() =>
        Promise.resolve({
            encrypt: async (bytes: Uint8Array) => bytes,
            decrypt: async (bytes: Uint8Array) => bytes,
        })
    ),
    availableDiskSpace: 4096,
}));
vi.mock("expo-file-system", () => ({
    Directory: class {
        uri = "file:///private/test%20app/Documents/SQLite";
        constructor(documents: unknown, name: string) {
            expect(documents).toBe("/test/documents");
            expect(name).toBe("SQLite");
        }
        create = vi.fn();
    },
    File: class {
        constructor(
            _directory: unknown,
            readonly name: string
        ) {}
        get exists() {
            return !this.name.endsWith("-journal");
        }
        delete() {
            state.delete(this.name);
        }
    },
    Paths: {
        document: "/test/documents",
        totalDiskSpace: 16384,
        get availableDiskSpace() {
            return state.availableDiskSpace;
        },
    },
}));
vi.mock("expo-crypto", () => ({
    CryptoDigestAlgorithm: { SHA256: "SHA-256" },
    digest: (_algorithm: string, bytes: Uint8Array) =>
        Promise.resolve(createHash("sha256").update(bytes).digest()),
    digestStringAsync: (_algorithm: string, value: string) =>
        Promise.resolve(createHash("sha256").update(value).digest("hex")),
}));
vi.mock("expo-location", () => ({ Accuracy: { Balanced: 3, High: 4 } }));
vi.mock("@op-engineering/op-sqlite", () => ({ open: state.open }));
vi.mock("./ExpoNetworkConnectivity.js", () => ({
    makeExpoNetworkLinks: () =>
        Effect.acquireRelease(
            Effect.succeed({
                current: Effect.succeed([{ kind: "wifi", available: true, networks: ["internet"] }]),
                changes: Stream.make([{ kind: "wifi", available: true, networks: ["internet"] }]),
            }),
            () => Effect.sync(state.disconnect)
        ),
}));
vi.mock("./ExpoFileSystemBlobBytesStore.js", () => ({
    ExpoFileSystemBlobBytesStore: class {
        constructor(options: unknown) {
            state.directory(options);
        }
        clear = () => Effect.sync(state.clear);
    },
}));
vi.mock("./encryptionKeys.js", () => ({
    nativeKeyCodec: { generate: state.generateKey, import: state.importKey },
}));
vi.mock("./ExpoKeyMaterialStore.js", () => ({ makeKeyMaterialStore: state.secrets }));
vi.mock("./createExpoBrowserAuthentication.js", () => ({
    createExpoBrowserAuthentication: () => ({ start: state.authenticate }),
}));

describe("createExpoRuntime", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        state.events = [];
        state.secrets.mockReturnValue({});
        state.authenticate.mockImplementation(() =>
            Effect.succeed({ open: () => Effect.succeed({ callbackUrl: "notes://callback" }) })
        );
        state.close.mockImplementation(() => {
            state.events.push("closed");
        });
        state.delete.mockImplementation(() => {
            state.events.push("deleted");
            return Promise.resolve();
        });
        state.open.mockReturnValue({
            close: state.close,
            executeSync: () => ({ rows: [] }),
        });
    });

    it("rejects paths outside the replica directory before opening native storage", async () => {
        await expect(Effect.runPromise(Effect.scoped(openSqliteClient("../elsewhere.db")))).rejects.toThrow();
        expect(state.open).not.toHaveBeenCalled();
    });

    it("uses the native async driver for a page without switching the rest of the transaction", async () => {
        const calls: string[] = [];
        state.open.mockReturnValue({
            close: state.close,
            executeSync: (sql: string) => {
                calls.push("sync " + sql);
                return { rows: [] };
            },
            execute: async (sql: string) => {
                calls.push("async " + sql);
                return { rows: [] };
            },
        });
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const { tables } = yield* createExpoRuntime("owner", "async-pages");
                    const page = tables.withAsyncPageRead;
                    if (!page) return yield* Effect.die("Missing async SQLite page reads");
                    const table = Table.make<{ title: string }>({ name: "items" });
                    calls.length = 0;
                    yield* tables.transaction((tx) =>
                        Effect.gen(function* () {
                            yield* page(tx.query(table, { limit: 10 }));
                            yield* tx.get(table, "one");
                        })
                    );
                })
            )
        );
        expect(calls[0]).toMatch(/^sync BEGIN/i);
        expect(calls.at(-3)).toMatch(/^async SELECT .* LIMIT/i);
        expect(calls.at(-2)).toMatch(/^sync SELECT/i);
        expect(calls.at(-1)).toMatch(/^sync COMMIT/i);
    });

    it("reads memory attachments once per playback and emits independently backed chunks", async () => {
        const data = Uint8Array.from({ length: 2 * byteChunkSize + 11 }, (_, index) => index % 251);
        const file = new File([data], "photo.jpg", { type: "image/jpeg" });
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const platform = yield* Platform;
                    const { bytes } = yield* platform.acquire({ owner: "device", namespace: "photos" });
                    yield* bytes.write("photo", file);
                    const stream = vi.spyOn(Blob.prototype, "stream");
                    const read = vi.spyOn(Blob.prototype, "bytes");
                    try {
                        const source = yield* bytes.read("photo");
                        if (!source) return yield* Effect.die("Missing photo");
                        expect(source).toMatchObject({ size: data.length, type: file.type, name: file.name });
                        expect(read).not.toHaveBeenCalled();
                        for (let playback = 1; playback <= 2; playback++) {
                            const chunks = yield* Stream.runCollect(source.stream);
                            expect(stream).not.toHaveBeenCalled();
                            expect(read).toHaveBeenCalledTimes(playback);
                            expect(chunks.map((chunk) => chunk.buffer.byteLength)).toEqual([
                                byteChunkSize,
                                byteChunkSize,
                                11,
                            ]);
                            expect(Buffer.concat(chunks).equals(data)).toBe(true);
                        }
                    } finally {
                        read.mockRestore();
                        stream.mockRestore();
                    }
                    yield* bytes.delete("photo");
                    expect(yield* bytes.read("photo")).toBeUndefined();
                }).pipe(Effect.provide(expoPlatform({ storage: "memory" })))
            )
        );
    });

    it("reports live device storage capacity without inventing available memory", async () => {
        const runtime = await acquireRuntime(createExpoRuntime("owner", "capacity"));
        try {
            const native = await runtimeFixtureContext(runtime).runtime.runPromise(Runtime);
            expect(await Effect.runPromise(native.capacity!.memory)).toBeUndefined();
            state.availableDiskSpace = 4096;
            expect(await Effect.runPromise(native.capacity!.storage)).toEqual({
                scope: "filesystem",
                limitBytes: 16384,
                availableBytes: 4096,
            });
            state.availableDiskSpace = 2048;
            expect((await Effect.runPromise(native.capacity!.storage))?.availableBytes).toBe(2048);
        } finally {
            await runtime.cleanup?.();
        }
    });

    it("hashes logical partition names into bounded filesystem names without ambiguous separators", async () => {
        const owner = "../user@example.com/".repeat(100);
        const runtime = await acquireRuntime(createExpoRuntime(owner, "namespace"));
        expect(runtime.owner).toBe(owner);
        const name = `party-stack-${createHash("sha256")
            .update(JSON.stringify([owner, "namespace"]))
            .digest("hex")}`;
        await runtimeFixtureContext(runtime).runtime.runPromise(Runtime);
        expect(state.open).toHaveBeenCalledWith({
            name: `${name}-storage.db`,
            location: "/private/test app/Documents/SQLite",
        });
        expect(state.directory).toHaveBeenCalledWith({ directoryName: `${name}-blobs` });
        await runtime.cleanup?.();
        const a = await acquireRuntime(createExpoRuntime("a:b", "c"));
        const b = await acquireRuntime(createExpoRuntime("a", "b:c"));
        await runtimeFixtureContext(a).runtime.runPromise(Runtime);
        await runtimeFixtureContext(b).runtime.runPromise(Runtime);
        expect(state.open.mock.calls[1]?.[0].name).not.toBe(state.open.mock.calls[2]?.[0].name);
        await a.cleanup?.();
        await b.cleanup?.();
    });

    it.each([false, true])(
        "closes before deleting and makes cleanup/destroy idempotent (cleanup first: %s)",
        async (cleanupFirst) => {
            const runtime = await acquireRuntime(createExpoRuntime("owner", "namespace"));
            await runtimeFixtureContext(runtime).runtime.runPromise(Runtime);
            if (cleanupFirst) await runtime.cleanup?.();
            await Promise.all([runtime.destroy?.(), runtime.cleanup?.(), runtime.destroy?.()]);
            expect(state.close).toHaveBeenCalledTimes(1);
            expect(state.disconnect).toHaveBeenCalledTimes(1);
            const filename = state.open.mock.calls[0]![0].name;
            expect(state.delete.mock.calls.map(([path]) => path)).toEqual([
                filename,
                filename + "-wal",
                filename + "-shm",
            ]);
            expect(state.clear).toHaveBeenCalledTimes(1);
            expect(state.events).toEqual(["closed", "deleted", "deleted", "deleted"]);
        }
    );

    it("does not delete the database if closing it fails", async () => {
        state.close.mockImplementation(() => {
            throw new Error("close failed");
        });
        const runtime = await acquireRuntime(createExpoRuntime("owner", "namespace"));
        await runtimeFixtureContext(runtime).runtime.runPromise(Runtime);
        await expect(runtime.destroy?.()).rejects.toThrow("close failed");
        expect(state.delete).not.toHaveBeenCalled();
    });

    it("is lazy and releases the database and native listener on fiber interruption", async () => {
        const acquire = make().pipe(
            Effect.provideService(RuntimePartition, { owner: "test", namespace: "scope" })
        );
        const opens = state.open.mock.calls.length;
        expect(state.open.mock.calls.length).toBe(opens);
        await Effect.runPromise(
            Effect.gen(function* () {
                const ready = yield* Deferred.make<void>();
                const fiber = yield* Effect.forkChild(
                    Effect.gen(function* () {
                        yield* Runtime;
                        yield* Deferred.succeed(ready, undefined);
                        yield* Effect.never;
                    }).pipe(Effect.provide(layer({ owner: "test", namespace: "scope" })))
                );
                yield* Deferred.await(ready);
                yield* Fiber.interrupt(fiber);
            })
        );
        expect(state.open.mock.calls.length).toBe(opens + 1);
        expect(state.close).toHaveBeenCalledOnce();
        expect(state.disconnect).toHaveBeenCalledOnce();
        expect(Effect.isEffect(acquire)).toBe(true);
    });

    it("releases the connectivity subscription if database acquisition fails", async () => {
        state.open.mockImplementationOnce(() => {
            throw new Error("storage denied");
        });
        await Effect.runPromise(
            Effect.result(
                Effect.scoped(
                    make().pipe(
                        Effect.provideService(RuntimePartition, { owner: "test", namespace: "denied" })
                    )
                )
            )
        );
        expect(state.disconnect).toHaveBeenCalledOnce();
        expect(state.close).not.toHaveBeenCalled();
    });
});

it("public memory runtime retains native capabilities without acquiring persistent storage", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const platform = yield* Platform;
                expect(state.open).not.toHaveBeenCalled();
                expect(state.directory).not.toHaveBeenCalled();
                const authentication = yield* platform.browserAuthentication!.start({
                    redirectUrl: "notes://callback",
                });
                expect(yield* authentication.open("https://example.com/oauth")).toEqual({
                    callbackUrl: "notes://callback",
                });
                const first = yield* platform.acquire({ owner: "device", namespace: "connect" });
                const same = yield* platform.acquire({ owner: "device", namespace: "connect" });
                const other = yield* platform.acquire({ owner: "device", namespace: "notes" });
                expect(first).toBe(same);
                expect(yield* first.networkLinks.current).toMatchObject([
                    { available: true, networks: ["internet"] },
                ]);
                expect(first.browserAuthentication).toBeDefined();
                // Device location is a native capability too, shared by every partition.
                expect(platform.geolocation).toBeDefined();
                expect(first.geolocation).toBeDefined();
                expect(first.tables.withAsyncPageRead).toBeUndefined();
                expect(first.encryptionKeyring).toBeDefined();
                const active = yield* first.encryptionKeyring!.active;
                expect((yield* first.encryptionKeyring!.active).id).toBe(active.id);
                expect(yield* first.encryptionKeyring!.get(active.id)).toBeDefined();
                expect(yield* other.encryptionKeyring!.get(active.id)).toBeUndefined();
                expect(state.generateKey).toHaveBeenCalledOnce();
                expect(yield* first.capacity!.storage).toBeUndefined();
                const table = Table.make<{ title: string }>({ name: "memory-runtime-probe" });
                yield* first.tables.put(table, "one", { title: "Local" });
                expect(yield* first.tables.get(table, "one")).toEqual({ title: "Local" });
                expect(yield* other.tables.get(table, "one")).toBeUndefined();
                yield* first.bytes.write("file", new Blob(["memory attachment"]));
                const bytes = yield* first.bytes.read("file");
                if (!bytes) return yield* Effect.die("Missing memory attachment");
                const blob = yield* collectByteBlob(bytes);
                expect(yield* Effect.promise(() => blob.text())).toBe("memory attachment");
                expect(yield* other.bytes.read("file")).toBeUndefined();
                yield* first.destroy;
            }).pipe(Effect.provide(expoPlatform({ storage: "memory" })))
        )
    );
    expect(state.authenticate).toHaveBeenCalledOnce();
    expect(state.disconnect).toHaveBeenCalledTimes(2);
    expect(state.open).not.toHaveBeenCalled();
    expect(state.close).not.toHaveBeenCalled();
    expect(state.delete).not.toHaveBeenCalled();
    expect(state.directory).not.toHaveBeenCalled();
    expect(state.secrets).not.toHaveBeenCalled();
});
