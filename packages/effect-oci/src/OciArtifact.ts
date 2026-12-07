import { Effect, FileSystem, Path, Stream } from "effect";
import * as Archive from "./Archive.js";
import * as OciBlob from "./OciBlob.js";
import { OciError, Unsupported, Validation } from "./OciError.js";
import * as OciManifest from "./OciManifest.js";
import * as OciMediaType from "./OciMediaType.js";
import * as OciReference from "./OciReference.js";
import { OciRegistry } from "./OciRegistry.js";

/*
 * Artifacts in the layout the ORAS CLI uses, so either can pull what the other pushed: each path
 * is a layer titled with its relative path. A file is stored as is; a directory as a gzipped tar
 * whose entries start with the directory's path, marked for unpacking.
 */

/** The layer annotation that names a file or directory. */
export const TITLE = "org.opencontainers.image.title";
/** The layer annotation that asks ORAS to unpack a directory archive. */
export const UNPACK = "io.deis.oras.content.unpack";
/** The layer annotation with a directory archive's uncompressed digest. */
export const UNCOMPRESSED_DIGEST = "io.deis.oras.content.digest";
/** The artifact type ORAS gives artifacts that don't name one. */
export const UNKNOWN_ARTIFACT_TYPE = "application/vnd.unknown.artifact.v1";

export interface PushOptions {
    /** Where to push, such as `ghcr.io/org/bundle:1.0`. */
    readonly to: string;
    /** Files and directories relative to `cwd`, such as `dist` or `config.json`. */
    readonly paths: ReadonlyArray<string>;
    /** The directory the paths are relative to. Defaults to the current directory. */
    readonly cwd?: string;
    readonly artifactType?: string;
    /** Annotations for the manifest. */
    readonly annotations?: Readonly<Record<string, string>>;
}

export interface PullOptions {
    /** The artifact, such as `ghcr.io/org/bundle:1.0`. */
    readonly from: string;
    /** The directory to write its files into. */
    readonly directory: string;
}

/** A layer title as a normalized relative path, or undefined when it would leave the directory. */
export const relativeTitle = (title: string): string | undefined => {
    if (title.startsWith("/") || /^[A-Za-z]:/.test(title)) return undefined;
    const parts: Array<string> = [];
    for (const part of title.replaceAll("\\", "/").split("/")) {
        if (part === "" || part === ".") continue;
        if (part === "..") {
            if (parts.length === 0) return undefined;
            parts.pop();
        } else parts.push(part);
    }
    return parts.length === 0 ? undefined : parts.join("/");
};

/** Push files and directories as an artifact. Returns the pushed manifest's descriptor. */
export const push = Effect.fn("OciArtifact.push")(function* (options: PushOptions) {
    const registry = yield* OciRegistry;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const to = yield* OciReference.parse(options.to);
    const cwd = options.cwd ?? path.resolve(".");
    const layers = yield* Effect.forEach(
        options.paths,
        (given) =>
            Effect.gen(function* () {
                const title = relativeTitle(given);
                if (title === undefined)
                    return yield* Effect.fail(
                        new OciError({
                            operation: "OciArtifact.push",
                            target: options.to,
                            reason: new Validation({
                                message: `"${given}" must be a path inside the working directory.`,
                            }),
                        })
                    );
                const absolute = path.resolve(cwd, title);
                const info = yield* fs.stat(absolute);
                if (info.type === "Directory") {
                    const archive = yield* Archive.writeTarGzip(Archive.entries(absolute, title));
                    const descriptor = yield* OciBlob.pushFile(to, archive, OciMediaType.OciLayerTarGzip);
                    const annotations: Record<string, string> = {
                        [TITLE]: title,
                        [UNCOMPRESSED_DIGEST]: archive.diffId,
                        [UNPACK]: "true",
                    };
                    return { ...descriptor, annotations };
                }
                const file = { path: absolute, ...(yield* OciBlob.digestFile(absolute)) };
                const descriptor = yield* OciBlob.pushFile(to, file, OciMediaType.OciLayerTar);
                const annotations: Record<string, string> = { [TITLE]: title };
                return { ...descriptor, annotations };
            }),
        { concurrency: 4 }
    );
    yield* OciBlob.pushBytes(to, new TextEncoder().encode("{}"), OciMediaType.OciEmpty);
    const manifest: OciManifest.ImageManifest = {
        schemaVersion: 2,
        mediaType: OciMediaType.OciManifest,
        artifactType: options.artifactType ?? UNKNOWN_ARTIFACT_TYPE,
        config: OciManifest.emptyConfig,
        layers,
        ...(options.annotations === undefined ? {} : { annotations: options.annotations }),
    };
    return yield* registry.putManifest(to, {
        mediaType: OciMediaType.OciManifest,
        bytes: OciManifest.encode(manifest),
    });
}, Effect.scoped);

/** Pull an artifact's titled layers into a directory, unpacking directory archives. Returns their titles. */
export const pull = Effect.fn("OciArtifact.pull")(function* (options: PullOptions) {
    const registry = yield* OciRegistry;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const from = yield* OciReference.parse(options.from);
    const fetched = yield* registry.getManifest(from, {
        accept: [OciMediaType.OciManifest, OciMediaType.DockerManifest],
    });
    if (!OciMediaType.isManifest(fetched.descriptor.mediaType))
        return yield* Effect.fail(
            new OciError({
                operation: "OciArtifact.pull",
                target: options.from,
                reason: new Unsupported({
                    message: `${fetched.descriptor.mediaType} is not an artifact manifest.`,
                }),
            })
        );
    const manifest = yield* OciManifest.decodeManifest(fetched.bytes, from);
    yield* fs.makeDirectory(options.directory, { recursive: true });
    const root = yield* fs.realPath(options.directory);
    const titles: Array<string> = [];
    for (const layer of manifest.layers) {
        const given = layer.annotations?.[TITLE];
        if (given === undefined) continue;
        const title = relativeTitle(given);
        if (title === undefined)
            return yield* Effect.fail(
                new OciError({
                    operation: "OciArtifact.pull",
                    target: options.from,
                    reason: new Validation({
                        message: `The layer title "${given}" leaves the output directory.`,
                    }),
                })
            );
        const blob = registry.getBlob(from, layer);
        if (layer.annotations?.[UNPACK] === "true") {
            const isGzip = layer.mediaType.endsWith("gzip");
            yield* Archive.extract(isGzip ? Archive.gunzip(blob) : blob, root);
        } else {
            const target = path.join(root, title);
            yield* fs.makeDirectory(path.dirname(target), { recursive: true });
            const parent = yield* fs.realPath(path.dirname(target));
            if (parent !== root && !parent.startsWith(root + path.sep))
                return yield* Effect.fail(
                    new OciError({
                        operation: "OciArtifact.pull",
                        target: options.from,
                        reason: new Validation({
                            message: `"${title}" goes through a link out of the output directory.`,
                        }),
                    })
                );
            yield* Stream.run(blob, fs.sink(target));
        }
        titles.push(title);
    }
    return titles;
});
