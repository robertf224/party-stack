import { createHash } from "node:crypto";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { makeReplicaHost } from "@party-stack/ontology-host";
import { replicaResolver, makeOntologyServer } from "@party-stack/ontology-server";
import { makeOntologyLocalClient } from "@party-stack/ontology-server/rpc/local";
import { byteChunkSize } from "@party-stack/ontology-storage/blobs";
import * as MemoryTables from "@party-stack/ontology-storage/memory/tables";
import { Runtime, Runtimes } from "@party-stack/runtime";
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Stream } from "effect";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ExpoFileSystemBlobBytesStore } from "./ExpoFileSystemBlobBytesStore.js";

const state = vi.hoisted(() => ({
    files: new Map<string, Uint8Array>(),
    directoryExists: false,
    // Native has no type for a filename without an extension.
    type: null as string | null,
    created: vi.fn(),
    opened: vi.fn(),
    read: vi.fn(),
    closed: vi.fn(),
}));
vi.mock("expo-crypto", () => ({
    CryptoDigestAlgorithm: { SHA256: "SHA-256" },
    digestStringAsync: (_algorithm: string, value: string) =>
        Promise.resolve(createHash("sha256").update(value).digest("hex")),
}));
vi.mock("expo-file-system", () => ({
    Paths: { document: "documents" },
    FileMode: { ReadOnly: "readOnly" },
    Directory: class {
        get exists() {
            return state.directoryExists;
        }
        create() {
            state.directoryExists = true;
        }
        delete() {
            state.directoryExists = false;
            state.files.clear();
        }
    },
    File: class {
        constructor(
            _directory: unknown,
            readonly name: string
        ) {}
        get exists() {
            return state.files.has(this.name);
        }
        create(options?: { intermediates?: boolean }) {
            if (options?.intermediates) state.directoryExists = true;
            if (!state.directoryExists) throw new Error("Directory missing");
            state.created(this.name);
            state.files.set(this.name, new Uint8Array(0));
        }
        get type() {
            return state.type;
        }
        get uri() {
            return "file:///documents/" + this.name;
        }
        get size() {
            return state.files.get(this.name)?.length ?? 0;
        }
        arrayBuffer() {
            return Promise.resolve(state.files.get(this.name)!.slice().buffer);
        }
        stream() {
            return new Blob([state.files.get(this.name)!.slice().buffer]).stream();
        }
        open(mode: string) {
            state.opened(mode);
            const bytes = state.files.get(this.name);
            if (!bytes) throw new Error("File removed");
            let offset = 0;
            return {
                readBytes(length: number) {
                    state.read(length);
                    const chunk = bytes.slice(offset, offset + length);
                    offset += chunk.length;
                    return chunk;
                },
                close: state.closed,
            };
        }
        writableStream() {
            return new WritableStream<Uint8Array>({
                write: (bytes) => {
                    const previous = state.files.get(this.name) ?? new Uint8Array(0);
                    const next = new Uint8Array(previous.length + bytes.length);
                    next.set(previous);
                    next.set(bytes, previous.length);
                    state.files.set(this.name, next);
                },
            });
        }
        delete() {
            state.files.delete(this.name);
        }
    },
}));

describe("ExpoFileSystemBlobBytesStore", () => {
    beforeEach(() => {
        state.files.clear();
        state.directoryExists = false;
        state.type = null;
        vi.resetAllMocks();
        vi.unstubAllGlobals();
    });

    it("writes standard Blob bytes under bounded hashed IDs", async () => {
        const store = new ExpoFileSystemBlobBytesStore({ directoryName: "attachments" });
        const id = "../user/".repeat(500);
        await Effect.runPromise(store.write(id, new Blob(["hello"])));
        const name = createHash("sha256").update(id).digest("hex");
        expect(state.created).toHaveBeenCalledWith(name);
        expect(await Effect.runPromise(store.localUri(id))).toBe("file:///documents/" + name);
        expect(state.opened).not.toHaveBeenCalled();
        expect([...state.files.values()][0]).toEqual(new TextEncoder().encode("hello"));
        expect(await Effect.runPromise(store.read(id))).toBeDefined();
        await Effect.runPromise(store.delete(id));
        await Effect.runPromise(store.delete(id));
        expect(await Effect.runPromise(store.read(id))).toBeUndefined();
        expect(await Effect.runPromise(store.localUri(id))).toBeUndefined();
    });

    it("looks up missing attachments without creating their directory", async () => {
        const store = new ExpoFileSystemBlobBytesStore({ directoryName: "attachments" });
        expect(await Effect.runPromise(store.localUri("photo"))).toBeUndefined();
        expect(await Effect.runPromise(store.read("photo"))).toBeUndefined();
        await Effect.runPromise(store.delete("photo"));
        expect(state.directoryExists).toBe(false);

        await Effect.runPromise(store.write("photo", new Blob(["image"])));
        expect(state.directoryExists).toBe(true);
        expect(await Effect.runPromise(store.localUri("photo"))).toBeDefined();
        await Effect.runPromise(store.clear());
        expect(await Effect.runPromise(store.localUri("photo"))).toBeUndefined();
        expect(state.directoryExists).toBe(false);
    });

    it.each([
        [null, "application/octet-stream"],
        ["", "application/octet-stream"],
        ["image/png", "image/png"],
    ])("reports native type %j as %s and never its hashed filename", async (native, type) => {
        const store = new ExpoFileSystemBlobBytesStore({ directoryName: "attachments" });
        await Effect.runPromise(store.write("photo", new File(["image"], "photo.png")));
        state.type = native;
        const source = await Effect.runPromise(store.read("photo"));
        expect(source).toMatchObject({ type, size: 5 });
        expect(source!.name).toBeUndefined();
    });

    it("creates an unnamed attachment again under the same ID", async () => {
        const ir = { types: [], objectTypes: [], linkTypes: [], actionTypes: [], functions: [] };
        const runtimes = Runtimes.layer(
            Layer.effect(
                Runtime,
                Effect.gen(function* () {
                    return yield* Runtime.make({
                        tables: yield* MemoryTables.make(),
                        blobBytes: new ExpoFileSystemBlobBytesStore({ directoryName: "attachments" }),
                    });
                })
            )
        );
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const localReplicas = yield* makeReplicaHost({
                        resolve: {
                            tasks: {
                                definition: { kind: "static", ir },
                                backend: yield* ownedFixture({
                                    namespace: "tasks",
                                    ir,
                                    tables: yield* MemoryTables.make(),
                                    mutators: {},
                                }),
                                live: false,
                            },
                        },
                    });
                    const server = yield* makeOntologyServer({
                        resolve: replicaResolver(localReplicas, { dangerouslyAllowInternalAccess: true }),
                    });
                    const client = yield* makeOntologyLocalClient(server);
                    const { attachments } = (yield* client.ontology("tasks")).operations;
                    const unnamed = new Blob(["image"], { type: "image/png" });
                    const first = yield* attachments.create(unnamed, { id: "photo" });
                    expect(yield* attachments.create(unnamed, { id: "photo" })).toEqual(first);
                    expect(state.created).toHaveBeenCalledOnce();
                    expect((yield* attachments.metadata(first.attachment)).name).toBeUndefined();
                    expect(yield* attachments.blob(first.attachment)).not.toBeInstanceOf(File);

                    // The store stays out of the comparison, so a real difference still conflicts.
                    const named = new File(["image"], "photo.png", { type: "image/png" });
                    expect(yield* Effect.result(attachments.create(named, { id: "photo" }))).toMatchObject({
                        _tag: "Failure",
                        failure: { kind: "Conflict" },
                    });
                    yield* attachments.create(named, { id: "named" });
                    yield* attachments.create(named, { id: "named" });
                    expect(state.created).toHaveBeenCalledTimes(2);
                }).pipe(Effect.provide(runtimes))
            )
        );
    });

    it("pulls one bounded frame at a time and reopens from the start after early exit", async () => {
        const store = new ExpoFileSystemBlobBytesStore({ directoryName: "attachments" });
        const data = Uint8Array.from({ length: 2 * byteChunkSize + 11 }, (_, i) => i % 251);
        await Effect.runPromise(store.write("photo", new Blob([data])));
        const source = await Effect.runPromise(store.read("photo"));
        expect(source).toMatchObject({ type: "application/octet-stream", size: data.length });
        expect(state.opened).not.toHaveBeenCalled();
        const stream = source!.stream;
        await Effect.runPromise(Stream.runDrain(Stream.take(stream, 1)));
        expect(state.opened).toHaveBeenCalledExactlyOnceWith("readOnly");
        expect(state.read).toHaveBeenCalledExactlyOnceWith(byteChunkSize);
        expect(state.closed).toHaveBeenCalledOnce();

        const chunks = await Effect.runPromise(Stream.runCollect(stream));
        expect(chunks.map((chunk) => chunk.length)).toEqual([byteChunkSize, byteChunkSize, 11]);
        expect(Buffer.concat(chunks).equals(data)).toBe(true);
        expect(state.opened).toHaveBeenCalledTimes(2);
        expect(state.closed).toHaveBeenCalledTimes(2);
    });

    it("closes an interrupted reader while the consumer is waiting", async () => {
        const store = new ExpoFileSystemBlobBytesStore({ directoryName: "attachments" });
        await Effect.runPromise(store.write("photo", new Blob(["image"])));
        const source = await Effect.runPromise(store.read("photo"));
        await Effect.runPromise(
            Effect.gen(function* () {
                const waiting = yield* Deferred.make<void>();
                const consumer = yield* Effect.forkChild(
                    Stream.runForEach(source!.stream, () =>
                        Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never))
                    )
                );
                yield* Deferred.await(waiting);
                yield* Fiber.interrupt(consumer);
            })
        );
        expect(state.read).toHaveBeenCalledOnce();
        expect(state.closed).toHaveBeenCalledOnce();
    });

    it("closes empty and failed reads and reports a deleted file as a stream failure", async () => {
        const store = new ExpoFileSystemBlobBytesStore({ directoryName: "attachments" });
        await Effect.runPromise(store.write("empty", new Blob([])));
        const source = await Effect.runPromise(store.read("empty"));
        const read = Stream.runCollect(source!.stream);
        expect(await Effect.runPromise(read)).toEqual([]);
        expect(state.closed).toHaveBeenCalledOnce();

        state.read.mockImplementationOnce(() => {
            throw new Error("Read failed");
        });
        const failed = await Effect.runPromiseExit(read);
        expect(Exit.isFailure(failed) && Cause.hasFails(failed.cause)).toBe(true);
        expect(state.closed).toHaveBeenCalledTimes(2);

        await Effect.runPromise(store.delete("empty"));
        const missing = await Effect.runPromiseExit(read);
        expect(Exit.isFailure(missing) && Cause.hasFails(missing.cause)).toBe(true);
        expect(state.closed).toHaveBeenCalledTimes(2);
    });

    const readWithFailingClose = async () => {
        const store = new ExpoFileSystemBlobBytesStore({ directoryName: "attachments" });
        await Effect.runPromise(store.write("photo", new Blob(["image"])));
        const { stream } = (await Effect.runPromise(store.read("photo")))!;
        state.closed.mockImplementation(() => {
            throw new Error("Close failed");
        });
        return stream;
    };

    it("keeps the typed read failure when closing its handle also throws", async () => {
        const stream = await readWithFailingClose();
        state.read.mockImplementationOnce(() => {
            throw new Error("Read failed");
        });
        const failed = await Effect.runPromiseExit(Stream.runDrain(stream));
        expect(state.closed).toHaveBeenCalledOnce();
        // Exactly one reason: the typed read failure, with no defect from the close beside it.
        expect(Exit.isFailure(failed) && failed.cause.reasons).toMatchObject([
            { _tag: "Fail", error: { cause: { message: "Read failed" } } },
        ]);
    });

    it("completes, stops early and interrupts without a defect when closing throws", async () => {
        const stream = await readWithFailingClose();

        const chunks = await Effect.runPromise(Stream.runCollect(stream));
        expect(Buffer.concat(chunks).toString()).toBe("image");
        expect(state.closed).toHaveBeenCalledOnce();

        await Effect.runPromise(Stream.runDrain(Stream.take(stream, 1)));
        expect(state.closed).toHaveBeenCalledTimes(2);

        const interrupted = await Effect.runPromise(
            Effect.gen(function* () {
                const waiting = yield* Deferred.make<void>();
                const consumer = yield* Effect.forkChild(
                    Stream.runForEach(stream, () =>
                        Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never))
                    )
                );
                yield* Deferred.await(waiting);
                yield* Fiber.interrupt(consumer);
                return yield* Fiber.await(consumer);
            })
        );
        expect(state.closed).toHaveBeenCalledTimes(3);
        expect(Exit.isFailure(interrupted) && Cause.hasInterruptsOnly(interrupted.cause)).toBe(true);
    });

    it("removes an incomplete immutable generation when its source fails", async () => {
        const store = new ExpoFileSystemBlobBytesStore({ directoryName: "attachments" });
        await Effect.runPromise(store.write("existing", new Blob(["original"])));
        const stream = Stream.concat(
            Stream.succeed(new Uint8Array([1])),
            Stream.fail(new Error("byte read failed"))
        );
        await expect(Effect.runPromise(store.write("new-generation", { stream, type: "" }))).rejects.toThrow(
            "byte read failed"
        );
        expect([...state.files.values()]).toEqual([new TextEncoder().encode("original")]);
    });
});
