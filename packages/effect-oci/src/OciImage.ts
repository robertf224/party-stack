import { Effect, Predicate, Stream } from "effect";
import * as Archive from "./Archive.js";
import * as OciBlob from "./OciBlob.js";
import { OciError, Unsupported, Validation } from "./OciError.js";
import * as OciManifest from "./OciManifest.js";
import * as OciMediaType from "./OciMediaType.js";
import * as OciReference from "./OciReference.js";
import { OciRegistry } from "./OciRegistry.js";

/** A directory or file to add to an image, as one layer. */
export interface Copy {
    /** The directory or file on disk. */
    readonly source: string;
    /** Where it goes in the image: an absolute path such as `/app`. */
    readonly destination: string;
    /** The owner of the copied files. Defaults to root, 0. */
    readonly uid?: number;
    /** The group of the copied files. Defaults to root, 0. */
    readonly gid?: number;
}

/** Changes to the image's runtime config. Unset fields keep the base image's values. */
export interface ConfigChanges {
    /** The entrypoint. Setting it without `cmd` clears the base image's cmd, as Docker does. */
    readonly entrypoint?: ReadonlyArray<string>;
    readonly cmd?: ReadonlyArray<string>;
    /** The user to run as, such as `5000` or `node`. */
    readonly user?: string;
    readonly workdir?: string;
    /** Environment variables to set, replacing ones of the same name. */
    readonly env?: Readonly<Record<string, string>>;
    /** Labels to add, replacing ones of the same name. */
    readonly labels?: Readonly<Record<string, string>>;
    /** The ports to expose, replacing the base image's: `8080` means `8080/tcp`. */
    readonly exposedPorts?: ReadonlyArray<number | string>;
}

export interface PublishOptions {
    /** The base image, such as `cgr.dev/chainguard/node:latest`. */
    readonly from: string;
    /** Where to push the result, such as `ghcr.io/org/app:1.2.3`. */
    readonly to: string;
    /**
     * The platform to take from a multi-platform base, as `os/arch[/variant]`. Defaults to
     * `linux/amd64`. The result is a single-platform image.
     */
    readonly platform?: string;
    /** Directories and files to add, one layer each, in order. */
    readonly copy?: ReadonlyArray<Copy>;
    readonly config?: ConfigChanges;
    /** Annotations for the new manifest. */
    readonly annotations?: Readonly<Record<string, string>>;
}

type Json = Record<string, unknown>;

const record = (value: unknown): Json =>
    Predicate.isObject(value) && !Array.isArray(value) ? (value as Json) : {};

/** Apply `changes` to a copy of an image config, the way `crane mutate` does. */
export const applyConfig = (config: Json, changes: ConfigChanges): Json => {
    const next = structuredClone(config);
    const runtime = record(next.config);
    next.config = runtime;
    if (changes.entrypoint !== undefined) {
        runtime.Entrypoint = [...changes.entrypoint];
        if (changes.cmd === undefined) runtime.Cmd = null;
    }
    if (changes.cmd !== undefined) runtime.Cmd = [...changes.cmd];
    if (changes.user !== undefined) runtime.User = changes.user;
    if (changes.workdir !== undefined) runtime.WorkingDir = changes.workdir;
    if (changes.env !== undefined) {
        const env = Array.isArray(runtime.Env) ? runtime.Env.filter(Predicate.isString) : [];
        for (const [key, value] of Object.entries(changes.env)) {
            const index = env.findIndex((entry) => entry.split("=", 1)[0] === key);
            if (index === -1) env.push(`${key}=${value}`);
            else env[index] = `${key}=${value}`;
        }
        runtime.Env = env;
    }
    if (changes.labels !== undefined) runtime.Labels = { ...record(runtime.Labels), ...changes.labels };
    if (changes.exposedPorts !== undefined)
        runtime.ExposedPorts = Object.fromEntries(
            changes.exposedPorts.map((port) => [typeof port === "number" ? `${port}/tcp` : port, {}])
        );
    return next;
};

/** Add layers to a config's root filesystem and history. */
const appendLayers = (config: Json, layers: ReadonlyArray<{ diffId: string; createdBy: string }>): Json => {
    const next = structuredClone(config);
    const rootfs = record(next.rootfs);
    next.rootfs = {
        ...rootfs,
        type: "layers",
        diff_ids: [
            ...(Array.isArray(rootfs.diff_ids) ? rootfs.diff_ids : []),
            ...layers.map((layer) => layer.diffId),
        ],
    };
    // History lines up with layers; leave it out when the base has none.
    if (Array.isArray(next.history))
        next.history = [...next.history, ...layers.map((layer) => ({ created_by: layer.createdBy }))];
    return next;
};

const invalid = (target: string, message: string) =>
    new OciError({ operation: "OciImage.publish", target, reason: new Validation({ message }) });

/**
 * Build an image from a base image: add layers, change its config, and push it with the base
 * image's layers. Base layers are mounted when both images are in one registry, and copied
 * through otherwise. Returns the pushed manifest's descriptor.
 */
export const publish = Effect.fn("OciImage.publish")(function* (options: PublishOptions) {
    const registry = yield* OciRegistry;
    const from = yield* OciReference.parse(options.from);
    const to = yield* OciReference.parse(options.to);
    for (const copy of options.copy ?? [])
        if (!copy.destination.startsWith("/"))
            return yield* Effect.fail(
                invalid(options.to, `The destination "${copy.destination}" must be absolute.`)
            );

    let base = yield* registry.getManifest(from);
    let baseReference = from;
    if (OciMediaType.isIndex(base.descriptor.mediaType)) {
        const index = yield* OciManifest.decodeIndex(base.bytes, from);
        const entry = yield* OciManifest.selectPlatform(
            index,
            OciManifest.parsePlatform(options.platform ?? "linux/amd64"),
            from
        );
        baseReference = from.withDigest(entry.digest);
        base = yield* registry.getManifest(baseReference);
    }
    if (!OciMediaType.isManifest(base.descriptor.mediaType))
        return yield* Effect.fail(
            new OciError({
                operation: "OciImage.publish",
                target: options.from,
                reason: new Unsupported({
                    message: `${base.descriptor.mediaType} is not an image manifest.`,
                }),
            })
        );
    const manifest = yield* OciManifest.decodeManifest(base.bytes, baseReference);
    const docker = base.descriptor.mediaType === OciMediaType.DockerManifest;
    if (docker && options.annotations !== undefined)
        return yield* Effect.fail(
            new OciError({
                operation: "OciImage.publish",
                target: options.from,
                reason: new Unsupported({
                    message: "Docker manifests have no annotations; use an OCI base image.",
                }),
            })
        );
    const layerType = docker ? OciMediaType.DockerLayerTarGzip : OciMediaType.OciLayerTarGzip;
    const baseConfig = yield* OciBlob.readBytes(baseReference, manifest.config);
    const parsedConfig = yield* Effect.try({
        try: () => record(JSON.parse(new TextDecoder().decode(baseConfig))),
        catch: () => invalid(options.from, "The base image's config is not JSON."),
    });

    const added = yield* Effect.forEach(options.copy ?? [], (copy) =>
        Effect.gen(function* () {
            const prefix = copy.destination.replace(/^\/+|\/+$/g, "");
            const archiveOptions = { uid: copy.uid, gid: copy.gid };
            const archive = yield* Archive.writeTarGzip(
                Stream.concat(
                    Stream.fromIterable(Archive.parents(prefix, archiveOptions)),
                    Archive.entries(copy.source, prefix, archiveOptions)
                )
            );
            return { archive, createdBy: `COPY ${copy.source} ${copy.destination} # effect-oci` };
        })
    );

    yield* Effect.forEach(manifest.layers, (layer) => OciBlob.copy(baseReference, to, layer), {
        concurrency: 4,
        discard: true,
    });
    const layers = yield* Effect.forEach(added, ({ archive }) => OciBlob.pushFile(to, archive, layerType), {
        concurrency: 4,
    });

    const config = appendLayers(
        applyConfig(parsedConfig, options.config ?? {}),
        added.map(({ archive, createdBy }) => ({ diffId: archive.diffId, createdBy }))
    );
    const configDescriptor = yield* OciBlob.pushBytes(
        to,
        OciManifest.encode(config),
        manifest.config.mediaType
    );
    const annotations = { ...manifest.annotations, ...options.annotations };
    const next: OciManifest.ImageManifest = {
        schemaVersion: 2,
        mediaType: base.descriptor.mediaType,
        config: configDescriptor,
        layers: [...manifest.layers, ...layers],
        ...(Object.keys(annotations).length === 0 ? {} : { annotations }),
    };
    return yield* registry.putManifest(to, {
        mediaType: base.descriptor.mediaType,
        bytes: OciManifest.encode(next),
    });
}, Effect.scoped);
