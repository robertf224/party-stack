import { Effect, FileSystem, Stream } from "effect";
import { OciRegistry } from "./OciRegistry.js";
import * as Sha256 from "./Sha256.js";
import type { OciError } from "./OciError.js";
import type { Descriptor } from "./OciManifest.js";
import type { OciReference } from "./OciReference.js";

/** Upload bytes unless the repository already has them, and describe them as `mediaType`. */
export const pushBytes = Effect.fn("OciBlob.pushBytes")(function* (
    reference: OciReference,
    bytes: Uint8Array,
    mediaType: string
) {
    const registry = yield* OciRegistry;
    const descriptor: Descriptor = { mediaType, digest: Sha256.digestOf(bytes), size: bytes.length };
    if (!(yield* registry.hasBlob(reference, descriptor.digest)))
        yield* registry.pushBlob(reference, {
            digest: descriptor.digest,
            size: descriptor.size,
            body: bytes,
        });
    return descriptor;
});

/** A blob's bytes, in memory. For configs and other small blobs. */
export const readBytes = (
    reference: OciReference,
    descriptor: Pick<Descriptor, "digest" | "size">
): Effect.Effect<Uint8Array, OciError, OciRegistry> =>
    Effect.gen(function* () {
        const registry = yield* OciRegistry;
        return concat(yield* Stream.runCollect(registry.getBlob(reference, descriptor)));
    });

/** Join chunks into one array. */
export const concat = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
    const all = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
        all.set(chunk, offset);
        offset += chunk.length;
    }
    return all;
};

/**
 * Make a blob of `from`'s repository available in `to`'s: nothing when it is there already, a
 * mount within one registry, and otherwise a streamed copy.
 */
export const copy = Effect.fn("OciBlob.copy")(function* (
    from: OciReference,
    to: OciReference,
    descriptor: Descriptor
) {
    const registry = yield* OciRegistry;
    if (from.registry === to.registry && from.repository === to.repository) return;
    if (yield* registry.hasBlob(to, descriptor.digest)) return;
    if (yield* registry.mountBlob(to, descriptor.digest, from)) return;
    yield* registry.pushBlob(to, {
        digest: descriptor.digest,
        size: descriptor.size,
        body: registry.getBlob(from, descriptor),
    });
});

/** Upload a file whose digest is known, unless the repository already has it. */
export const pushFile = Effect.fn("OciBlob.pushFile")(function* (
    reference: OciReference,
    file: { readonly path: string; readonly digest: string; readonly size: number },
    mediaType: string
) {
    const registry = yield* OciRegistry;
    const fs = yield* FileSystem.FileSystem;
    if (!(yield* registry.hasBlob(reference, file.digest)))
        yield* registry.pushBlob(reference, {
            digest: file.digest,
            size: file.size,
            body: fs.stream(file.path),
        });
    return { mediaType, digest: file.digest, size: file.size } satisfies Descriptor;
});

/** The digest and size of a file, read as a stream. */
export const digestFile = Effect.fn("OciBlob.digestFile")(function* (path: string) {
    const fs = yield* FileSystem.FileSystem;
    const hasher = Sha256.make();
    let size = 0;
    yield* Stream.runForEach(fs.stream(path), (chunk) =>
        Effect.sync(() => {
            hasher.update(chunk);
            size += chunk.length;
        })
    );
    return { digest: hasher.digestString(), size };
});
