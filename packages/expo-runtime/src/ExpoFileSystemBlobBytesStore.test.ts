import { createHash } from "node:crypto";
import { byteChunkSize } from "@party-stack/ontology-storage/blobs";
import { Cause, Deferred, Effect, Exit, Fiber, Stream } from "effect";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ExpoFileSystemBlobBytesStore } from "./ExpoFileSystemBlobBytesStore.js";

const state = vi.hoisted(() => ({
    files: new Map<string, Uint8Array>(),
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
        exists = true;
        create() {}
        delete() {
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
        create() {
            state.created(this.name);
            state.files.set(this.name, new Uint8Array(0));
        }
        type = "application/octet-stream";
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
        vi.clearAllMocks();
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

    it("pulls one bounded frame at a time and reopens from the start after early exit", async () => {
        const store = new ExpoFileSystemBlobBytesStore({ directoryName: "attachments" });
        const data = Uint8Array.from({ length: 2 * byteChunkSize + 11 }, (_, i) => i % 251);
        await Effect.runPromise(store.write("photo", new Blob([data])));
        const source = await Effect.runPromise(store.read("photo"));
        expect(source).toMatchObject({
            name: createHash("sha256").update("photo").digest("hex"),
            type: "application/octet-stream",
            size: data.length,
        });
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
