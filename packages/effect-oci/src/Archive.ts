import { Effect, FileSystem, Path, type PlatformError, type Scope, Stream } from "effect";
import { Tar } from "effect/encoding";
import { OciError, Unsupported, Validation } from "./OciError.js";
import * as Sha256 from "./Sha256.js";

/*
 * Tar archives of directories, as image layers, ORAS directories and Helm charts use them.
 * Archives are reproducible: entries are sorted, times are the Unix epoch, and owners are
 * numeric only, so the same files always give the same digest.
 */

export interface EntryOptions {
    /** The owner written for every entry. Defaults to root, 0. */
    readonly uid?: number;
    /** The group written for every entry. Defaults to root, 0. */
    readonly gid?: number;
    /**
     * Whether to include a path, relative to the source with `/` separators. Excluding a
     * directory excludes everything in it.
     */
    readonly include?: (relative: string, isDirectory: boolean) => boolean;
}

interface Found {
    readonly relative: string;
    readonly absolute: string;
    readonly info: FileSystem.File.Info;
}

/**
 * The tar entries of `source`, a directory or a file, named under `prefix` (a relative path
 * such as `app` or `dist/cloudflare`). A directory's own entry is `prefix/`, and with an empty
 * prefix its contents are at the archive's root. Symlinks are kept as links.
 */
export const entries = (
    source: string,
    prefix: string,
    options: EntryOptions = {}
): Stream.Stream<
    Tar.Entry<PlatformError.PlatformError>,
    PlatformError.PlatformError,
    FileSystem.FileSystem | Path.Path
> =>
    Stream.unwrap(
        Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const found: Array<Found> = [];
            const walk = (
                absolute: string,
                relative: string
            ): Effect.Effect<void, PlatformError.PlatformError> =>
                Effect.gen(function* () {
                    const info = yield* fs.lstat(absolute);
                    if (relative !== "" && options.include?.(relative, info.type === "Directory") === false)
                        return;
                    found.push({ relative, absolute, info });
                    if (info.type !== "Directory") return;
                    const names = (yield* fs.readDirectory(absolute)).sort();
                    for (const name of names)
                        yield* walk(
                            path.join(absolute, name),
                            relative === "" ? name : `${relative}/${name}`
                        );
                });
            yield* walk(source, "");
            const owner = { uid: options.uid ?? 0, gid: options.gid ?? 0 };
            const name = (relative: string) =>
                prefix === "" ? relative : relative === "" ? prefix : `${prefix}/${relative}`;
            return Stream.fromIterable(found).pipe(
                Stream.filter(({ relative }) => name(relative) !== ""),
                Stream.mapEffect(({ relative, absolute, info }) =>
                    Effect.gen(function* () {
                        const mode = info.mode & 0o7777;
                        switch (info.type) {
                            case "Directory":
                                return [Tar.directory(name(relative), { ...owner, mode })];
                            case "SymbolicLink":
                                return [Tar.symlink(name(relative), yield* fs.readLink(absolute), owner)];
                            case "File":
                                return [
                                    Tar.fileStream(name(relative), Number(info.size), fs.stream(absolute), {
                                        ...owner,
                                        mode,
                                    }),
                                ];
                            default:
                                // Sockets, FIFOs and devices have no place in an archive of files.
                                return [];
                        }
                    })
                ),
                Stream.flattenIterable
            );
        })
    );

/** The directory entries that lead to `prefix`, such as `opt/` for `opt/app`, so a layer creates them. */
export const parents = (prefix: string, options: EntryOptions = {}): ReadonlyArray<Tar.Entry> => {
    const parts = prefix.split("/").filter((part) => part !== "");
    return parts.slice(0, -1).map((_, index) =>
        Tar.directory(parts.slice(0, index + 1).join("/"), {
            uid: options.uid ?? 0,
            gid: options.gid ?? 0,
        })
    );
};

// CompressionStream rejects views of a SharedArrayBuffer
const transferable = (bytes: Uint8Array): Uint8Array<ArrayBuffer> =>
    bytes.buffer instanceof ArrayBuffer ? (bytes as Uint8Array<ArrayBuffer>) : bytes.slice();

const transform = <E, R>(
    input: Stream.Stream<Uint8Array, E, R>,
    make: () => TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>
): Stream.Stream<Uint8Array, E, R> =>
    Stream.unwrap(
        Effect.sync(() => {
            const transformer = make();
            const writer = transformer.writable.getWriter();
            const feed = Stream.runForEach(input, (chunk) =>
                Effect.promise(() => writer.write(transferable(chunk)))
            ).pipe(
                Effect.andThen(Effect.promise(() => writer.close())),
                Effect.onError(() =>
                    Effect.sync(() => {
                        writer.abort().catch(() => {});
                    })
                )
            );
            // The runtime's compressor failing, as on corrupt gzip input, is reported by the caller.
            const output = Stream.fromReadableStream({
                evaluate: () => transformer.readable,
                onError: (cause) => cause,
            });
            return Stream.merge(Stream.orDie(output), Stream.fromEffectDrain(feed));
        })
    );

/** Gzip a byte stream with the runtime's `CompressionStream`. */
export const gzip = <E, R>(input: Stream.Stream<Uint8Array, E, R>): Stream.Stream<Uint8Array, E, R> =>
    transform(input, () => new CompressionStream("gzip"));

/** Gunzip a byte stream with the runtime's `DecompressionStream`. Corrupt input is a defect. */
export const gunzip = <E, R>(input: Stream.Stream<Uint8Array, E, R>): Stream.Stream<Uint8Array, E, R> =>
    transform(input, () => new DecompressionStream("gzip"));

/** A gzipped tar archive written to a temporary file. */
export interface TarGzip {
    readonly path: string;
    /** The compressed size. */
    readonly size: number;
    /** The digest of the compressed bytes: the blob's digest. */
    readonly digest: string;
    /** The digest of the uncompressed tar: an image layer's diff ID. */
    readonly diffId: string;
}

/** Write entries as a gzipped tar to a temporary file that lives as long as the scope. */
export const writeTarGzip = <E, R>(
    archiveEntries: Stream.Stream<Tar.Entry<E, R>, E, R>
): Effect.Effect<
    TarGzip,
    E | Tar.TarError | PlatformError.PlatformError,
    R | FileSystem.FileSystem | Scope.Scope
> =>
    Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = yield* fs.makeTempFileScoped({ prefix: "effect-oci-", suffix: ".tar.gz" });
        const uncompressed = Sha256.make();
        const compressed = Sha256.make();
        let size = 0;
        const tar = archiveEntries.pipe(
            Stream.pipeThroughChannel(Tar.encode<E, unknown, Tar.Entry<E, R>>()),
            Stream.tap((chunk) => Effect.sync(() => uncompressed.update(chunk)))
        );
        yield* gzip(tar).pipe(
            Stream.tap((chunk) =>
                Effect.sync(() => {
                    compressed.update(chunk);
                    size += chunk.length;
                })
            ),
            Stream.run(fs.sink(file))
        );
        return {
            path: file,
            size,
            digest: compressed.digestString(),
            diffId: uncompressed.digestString(),
        } satisfies TarGzip;
    });

const unsafe = (directory: string, message: string) =>
    new OciError({ operation: "extract", target: directory, reason: new Validation({ message }) });

/**
 * Extract a tar archive into `directory`. Entries that would land outside it, directly or
 * through a symlink, fail with a `Validation` reason; hard links and devices are `Unsupported`.
 */
export const extract = <E, R>(
    tar: Stream.Stream<Uint8Array, E, R>,
    directory: string
): Effect.Effect<
    void,
    E | OciError | Tar.TarError | PlatformError.PlatformError,
    R | FileSystem.FileSystem | Path.Path
> =>
    Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(directory, { recursive: true });
        const root = yield* fs.realPath(directory);
        const inside = (candidate: string) => candidate === root || candidate.startsWith(root + path.sep);
        /** The real location of a path's parent, which must be in the root even through symlinks. */
        const safeTarget = Effect.fnUntraced(function* (name: string) {
            const target = path.resolve(root, name);
            if (path.isAbsolute(name) || !inside(target))
                return yield* Effect.fail(
                    unsafe(directory, `"${name}" is outside the extraction directory.`)
                );
            const parent = path.dirname(target);
            yield* fs.makeDirectory(parent, { recursive: true });
            if (!inside(yield* fs.realPath(parent)))
                return yield* Effect.fail(
                    unsafe(directory, `"${name}" goes through a link out of the extraction directory.`)
                );
            return target;
        });
        yield* tar.pipe(
            Stream.pipeThroughChannel(Tar.decode<E>()),
            Stream.runForEach((entry) =>
                Effect.gen(function* () {
                    const { header } = entry;
                    switch (header.type) {
                        case "Directory": {
                            const target = yield* safeTarget(header.path);
                            yield* fs.makeDirectory(target, { recursive: true });
                            return;
                        }
                        case "File": {
                            const target = yield* safeTarget(header.path);
                            yield* Stream.run(entry.body, fs.sink(target, { mode: header.mode & 0o777 }));
                            yield* fs.chmod(target, header.mode & 0o7777);
                            return;
                        }
                        case "Symlink": {
                            const target = yield* safeTarget(header.path);
                            const link = header.linkTarget ?? "";
                            if (path.isAbsolute(link) || !inside(path.resolve(path.dirname(target), link)))
                                return yield* Effect.fail(
                                    unsafe(
                                        directory,
                                        `The link "${header.path}" points outside the extraction directory.`
                                    )
                                );
                            yield* fs.symlink(link, target);
                            return;
                        }
                        default:
                            return yield* Effect.fail(
                                new OciError({
                                    operation: "extract",
                                    target: directory,
                                    reason: new Unsupported({
                                        message: `"${header.path}" is a ${header.type} entry.`,
                                    }),
                                })
                            );
                    }
                })
            )
        );
    });
