import { Effect, FileSystem, Glob, Path, Schema, Stream } from "effect";
import { Tar, Yaml } from "effect/encoding";
import * as Archive from "./Archive.js";
import * as OciBlob from "./OciBlob.js";
import { OciError, Unsupported, Validation } from "./OciError.js";
import * as OciManifest from "./OciManifest.js";
import * as OciMediaType from "./OciMediaType.js";
import * as OciReference from "./OciReference.js";
import { OciRegistry } from "./OciRegistry.js";

/*
 * Helm charts as `helm package` and `helm push` make them, without the helm binary: a gzipped
 * tar of the chart under its name, pushed with Chart.yaml as the config.
 */

/** The fields of Chart.yaml that packaging reads. Others are kept as they are. */
export const ChartMetadata = Schema.Struct({
    apiVersion: Schema.String,
    name: Schema.String,
    version: Schema.String,
    description: Schema.optional(Schema.String),
    home: Schema.optional(Schema.String),
    sources: Schema.optional(Schema.Array(Schema.String)),
    annotations: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    dependencies: Schema.optional(Schema.Array(Schema.Unknown)),
});
export type ChartMetadata = typeof ChartMetadata.Type;

export interface PackageOptions {
    /** The chart directory, which holds Chart.yaml. */
    readonly directory: string;
    /** The version to package as, replacing Chart.yaml's. */
    readonly version?: string;
}

/** A packaged chart. */
export interface Packaged {
    /** Chart.yaml, with the packaged version. */
    readonly metadata: ChartMetadata & Readonly<Record<string, unknown>>;
    /** The `.tgz`, as `helm package` writes it. */
    readonly bytes: Uint8Array;
}

export interface PushOptions extends PackageOptions {
    /** The repository to push into, such as `oci://ghcr.io/org`. The chart's name is appended. */
    readonly repository: string;
}

const invalid = (directory: string, message: string) =>
    new OciError({ operation: "HelmChart.package", target: directory, reason: new Validation({ message }) });

interface IgnoreRule {
    readonly glob: Glob.Glob;
    readonly negate: boolean;
    readonly directoryOnly: boolean;
    /** Whether the pattern matches the whole path, rather than any name in it. */
    readonly anchored: boolean;
}

/** Parse `.helmignore`, which follows Helm's subset of gitignore. */
export const parseIgnore = (text: string): ReadonlyArray<IgnoreRule> =>
    text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== "" && !line.startsWith("#"))
        .map((line) => {
            const negate = line.startsWith("!");
            let pattern = negate ? line.slice(1) : line;
            const directoryOnly = pattern.endsWith("/");
            pattern = pattern.replace(/\/+$/, "");
            const anchored = pattern.includes("/");
            pattern = pattern.replace(/^\/+/, "");
            return { glob: Glob.make(pattern, { dot: true }), negate, directoryOnly, anchored };
        });

/** Whether `.helmignore` rules leave a path in, by the last rule that matches it. */
export const isIncluded = (
    rules: ReadonlyArray<IgnoreRule>,
    relative: string,
    isDirectory: boolean
): boolean => {
    let ignored = false;
    const name = relative.slice(relative.lastIndexOf("/") + 1);
    for (const rule of rules) {
        if (rule.directoryOnly && !isDirectory) continue;
        if (Glob.match(rule.glob, rule.anchored ? relative : name)) ignored = !rule.negate;
    }
    return !ignored;
};

/** Package a chart directory into a `.tgz`, in memory. */
export const pack = Effect.fn("HelmChart.pack")(function* (options: PackageOptions) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = options.directory;
    const chartYaml = yield* fs.readFileString(path.join(directory, "Chart.yaml"));
    const parsed = yield* Effect.try({
        try: () => Yaml.parse(chartYaml),
        catch: (error) => invalid(directory, `Chart.yaml is not valid YAML: ${String(error)}`),
    });
    const typed = yield* Schema.decodeUnknownEffect(ChartMetadata)(parsed).pipe(
        Effect.mapError((issue) => invalid(directory, `Chart.yaml is incomplete: ${issue.message}`))
    );
    const metadata = {
        ...(parsed as Record<string, unknown>),
        ...typed,
        version: options.version ?? typed.version,
    };
    if ((typed.dependencies?.length ?? 0) > 0 && !(yield* fs.exists(path.join(directory, "charts"))))
        return yield* Effect.fail(
            new OciError({
                operation: "HelmChart.package",
                target: directory,
                reason: new Unsupported({
                    message:
                        "The chart declares dependencies but has no charts/ directory. Vendor them with `helm dependency build` first.",
                }),
            })
        );
    const ignorePath = path.join(directory, ".helmignore");
    const rules = (yield* fs.exists(ignorePath)) ? parseIgnore(yield* fs.readFileString(ignorePath)) : [];
    const include = (relative: string, isDirectory: boolean) =>
        relative !== "Chart.yaml" && isIncluded(rules, relative, isDirectory);
    // JSON is YAML, and writing it avoids a YAML serializer; Helm reads it the same.
    const chartFile = Tar.file(`${metadata.name}/Chart.yaml`, `${JSON.stringify(metadata, null, 2)}\n`);
    const archive = yield* Archive.writeTarGzip(
        Stream.concat(
            Stream.make(chartFile),
            Archive.entries(directory, metadata.name, { include }).pipe(
                // `helm package` writes files only.
                Stream.filter((entry) => entry.header.type !== "Directory")
            )
        )
    );
    const bytes = yield* fs.readFile(archive.path);
    return { metadata, bytes } satisfies Packaged;
}, Effect.scoped);

/** Package a chart and push it as `<repository>/<name>:<version>`, as `helm push` does. */
export const push = Effect.fn("HelmChart.push")(function* (options: PushOptions) {
    const registry = yield* OciRegistry;
    const { metadata, bytes } = yield* pack(options);
    const repository = options.repository.replace(/^oci:\/\//, "").replace(/\/+$/, "");
    // OCI tags can't hold `+`, so Helm writes semver build metadata with `_`.
    const to = yield* OciReference.parse(
        `${repository}/${metadata.name}:${metadata.version.replaceAll("+", "_")}`
    );
    const config = yield* OciBlob.pushBytes(to, OciManifest.encode(metadata), OciMediaType.HelmConfig);
    const layer = yield* OciBlob.pushBytes(to, bytes, OciMediaType.HelmChartContent);
    const annotations: Record<string, string> = {
        ...metadata.annotations,
        "org.opencontainers.image.title": metadata.name,
        "org.opencontainers.image.version": metadata.version,
        ...(metadata.description === undefined
            ? {}
            : { "org.opencontainers.image.description": metadata.description }),
        ...(metadata.home === undefined ? {} : { "org.opencontainers.image.url": metadata.home }),
        ...(metadata.sources?.[0] === undefined
            ? {}
            : { "org.opencontainers.image.source": metadata.sources[0] }),
    };
    const manifest: OciManifest.ImageManifest = {
        schemaVersion: 2,
        mediaType: OciMediaType.OciManifest,
        config,
        layers: [layer],
        annotations,
    };
    return yield* registry.putManifest(to, {
        mediaType: OciMediaType.OciManifest,
        bytes: OciManifest.encode(manifest),
    });
});
