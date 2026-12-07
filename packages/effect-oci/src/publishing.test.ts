import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit, FileSystem, Layer, Option, Path, Stream } from "effect";
import { Tar } from "effect/encoding";
import * as Archive from "./Archive.js";
import * as Artifact from "./Artifact.js";
import * as Blob from "./Blob.js";
import * as HelmChart from "./HelmChart.js";
import * as Image from "./Image.js";
import * as Manifest from "./Manifest.js";
import * as MediaType from "./MediaType.js";
import { credentials, OciRegistry } from "./OciRegistry.js";
import * as Reference from "./Reference.js";
import * as MemoryRegistry from "./testing/index.js";
import type { OciError } from "./OciError.js";

const TestLayer = OciRegistry.layer({
    credentials: {
        "base.test": credentials("puller", "pull-secret"),
        "ghcr.test": credentials("pusher", "push-secret"),
    },
}).pipe(
    Layer.provideMerge(
        MemoryRegistry.layer({
            registries: {
                "base.test": { users: { puller: "pull-secret" }, redirectBlobs: true },
                "ghcr.test": { users: { pusher: "push-secret" } },
            },
        })
    ),
    Layer.provideMerge(NodeServices.layer)
);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A two-platform base image, as public base images are published. */
const seedBase = Effect.gen(function* () {
    const registry = yield* OciRegistry;
    const base = yield* Reference.parse("base.test/images/node:24");
    const platforms = yield* Effect.forEach(["amd64", "arm64"], (architecture) =>
        Effect.gen(function* () {
            const layer = yield* Blob.pushBytes(
                base,
                encoder.encode(`${architecture} rootfs`),
                MediaType.OciLayerTarGzip
            );
            const config = yield* Blob.pushBytes(
                base,
                Manifest.encode({
                    architecture,
                    os: "linux",
                    created: "2026-01-01T00:00:00Z",
                    config: { Env: ["PATH=/usr/bin", "NODE_ENV=development"], Cmd: ["node"], User: "65532" },
                    rootfs: { type: "layers", diff_ids: [`sha256:${"1".repeat(64)}`] },
                    history: [{ created_by: "base" }],
                }),
                MediaType.OciConfig
            );
            const manifest = yield* registry.putManifest(base.withTag(architecture), {
                mediaType: MediaType.OciManifest,
                bytes: Manifest.encode({
                    schemaVersion: 2,
                    mediaType: MediaType.OciManifest,
                    config,
                    layers: [layer],
                }),
            });
            return { ...manifest, platform: { os: "linux", architecture } };
        })
    );
    yield* registry.putManifest(base, {
        mediaType: MediaType.OciIndex,
        bytes: Manifest.encode({ schemaVersion: 2, mediaType: MediaType.OciIndex, manifests: platforms }),
    });
    return base;
});

/** Write files into a fresh directory. Values starting with `->` are symlinks. */
const tree = (files: Record<string, string>) =>
    Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "effect-oci-test-" });
        for (const [name, content] of Object.entries(files)) {
            const target = path.join(directory, name);
            yield* fs.makeDirectory(path.dirname(target), { recursive: true });
            if (content.startsWith("->")) yield* fs.symlink(content.slice(2), target);
            else yield* fs.writeFileString(target, content);
        }
        return directory;
    });

interface ListedEntry {
    readonly path: string;
    readonly type: string;
    readonly mode: number;
    readonly uid: number;
    readonly content: string;
    readonly linkTarget: string | undefined;
}

/** The entries of a gzipped tar. */
const list = (gzipped: Uint8Array) =>
    Archive.gunzip(Stream.make(gzipped)).pipe(
        Stream.pipeThroughChannel(Tar.decode()),
        Stream.mapEffect((entry) =>
            Effect.map(Stream.runCollect(entry.body), (chunks): ListedEntry => ({
                path: entry.header.path,
                type: entry.header.type,
                mode: entry.header.mode,
                uid: entry.header.uid,
                content: decoder.decode(Blob.concat(chunks)),
                linkTarget: entry.header.linkTarget,
            }))
        ),
        Stream.runCollect
    );

const readManifest = (reference: Reference.Reference) =>
    Effect.gen(function* () {
        const registry = yield* OciRegistry;
        const fetched = yield* registry.getManifest(reference);
        return { fetched, manifest: yield* Manifest.decodeManifest(fetched.bytes, reference) };
    });

const readJson = (reference: Reference.Reference, descriptor: Manifest.Descriptor) =>
    Effect.map(
        Blob.readBytes(reference, descriptor),
        (bytes) => JSON.parse(decoder.decode(bytes)) as Record<string, any>
    );

const reasonOf = <A>(exit: Exit.Exit<A, unknown>) => {
    const error = Exit.findErrorOption(exit);
    assert.isTrue(Option.isSome(error), "expected a failure");
    return (Option.getOrThrow(error) as OciError).reason._tag;
};

describe("Image.publish", () => {
    it.effect("adds a layer and config to a base image from another registry", () =>
        Effect.gen(function* () {
            const memory = yield* MemoryRegistry.MemoryRegistry;
            const base = yield* seedBase;
            const app = yield* tree({
                "start.mjs": "console.log('hi')",
                "lib/util.js": "export {}",
                current: "->lib",
            });
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            yield* fs.chmod(path.join(app, "start.mjs"), 0o755);

            const published = yield* Image.publish({
                from: base.toString(),
                to: "ghcr.test/acme/app:1.0.0",
                copy: [{ source: app, destination: "/srv/app" }],
                config: {
                    cmd: ["start.mjs"],
                    user: "5000",
                    workdir: "/srv/app",
                    env: { NODE_ENV: "production", PORT: "8080" },
                    labels: { "org.opencontainers.image.source": "https://example.com/acme/app" },
                    exposedPorts: [8080],
                },
            });

            const target = yield* Reference.parse("ghcr.test/acme/app:1.0.0");
            const { fetched, manifest } = yield* readManifest(target);
            assert.strictEqual(fetched.descriptor.digest, published.digest);
            assert.strictEqual(manifest.mediaType, MediaType.OciManifest);
            assert.strictEqual(manifest.layers.length, 2);
            const [baseLayer, added] = manifest.layers as [Manifest.Descriptor, Manifest.Descriptor];
            assert.strictEqual(decoder.decode(yield* Blob.readBytes(target, baseLayer)), "amd64 rootfs");
            assert.strictEqual(added.mediaType, MediaType.OciLayerTarGzip);

            const config = yield* readJson(target, manifest.config);
            assert.strictEqual(config.architecture, "amd64");
            assert.deepStrictEqual(config.config.Env, ["PATH=/usr/bin", "NODE_ENV=production", "PORT=8080"]);
            assert.deepStrictEqual(config.config.Cmd, ["start.mjs"]);
            assert.strictEqual(config.config.User, "5000");
            assert.strictEqual(config.config.WorkingDir, "/srv/app");
            assert.deepStrictEqual(config.config.ExposedPorts, { "8080/tcp": {} });
            assert.deepStrictEqual(config.config.Labels, {
                "org.opencontainers.image.source": "https://example.com/acme/app",
            });
            assert.strictEqual(config.rootfs.diff_ids.length, 2);
            assert.strictEqual(config.history.length, 2);
            assert.strictEqual(config.created, "2026-01-01T00:00:00Z");

            const entries = yield* list(yield* Blob.readBytes(target, added));
            assert.deepStrictEqual(
                entries.map((entry) => [entry.path, entry.type]),
                [
                    ["srv/", "Directory"],
                    ["srv/app/", "Directory"],
                    ["srv/app/current", "Symlink"],
                    ["srv/app/lib/", "Directory"],
                    ["srv/app/lib/util.js", "File"],
                    ["srv/app/start.mjs", "File"],
                ]
            );
            const start = entries.find((entry) => entry.path === "srv/app/start.mjs")!;
            assert.strictEqual(start.mode, 0o755);
            assert.strictEqual(start.uid, 0);
            assert.strictEqual(start.content, "console.log('hi')");
            assert.strictEqual(entries.find((entry) => entry.type === "Symlink")?.linkTarget, "lib");
            assert.isTrue(memory.hasBlob("ghcr.test", "acme/app", baseLayer.digest));
        }).pipe(Effect.scoped, Effect.provide(TestLayer))
    );

    it.effect("publishes the same digest for the same inputs", () =>
        Effect.gen(function* () {
            const base = yield* seedBase;
            const app = yield* tree({ "index.js": "1" });
            const publish = (tag: string) =>
                Image.publish({
                    from: base.toString(),
                    to: `ghcr.test/acme/app:${tag}`,
                    copy: [{ source: app, destination: "/app" }],
                });
            const first = yield* publish("a");
            const second = yield* publish("b");
            assert.strictEqual(first.digest, second.digest);
        }).pipe(Effect.scoped, Effect.provide(TestLayer))
    );

    it.effect("picks the requested platform and keeps labels when only changing config", () =>
        Effect.gen(function* () {
            const base = yield* seedBase;
            yield* Image.publish({
                from: base.toString(),
                to: "ghcr.test/acme/proxy:1",
                platform: "linux/arm64",
                config: { labels: { team: "infra" } },
            });
            const target = yield* Reference.parse("ghcr.test/acme/proxy:1");
            const { manifest } = yield* readManifest(target);
            assert.strictEqual(manifest.layers.length, 1);
            const config = yield* readJson(target, manifest.config);
            assert.strictEqual(config.architecture, "arm64");
            assert.deepStrictEqual(config.config.Cmd, ["node"]);
            assert.deepStrictEqual(config.config.Labels, { team: "infra" });
            const missing = yield* Effect.exit(
                Image.publish({
                    from: base.toString(),
                    to: "ghcr.test/acme/proxy:2",
                    platform: "linux/s390x",
                })
            );
            assert.strictEqual(reasonOf(missing), "Unsupported");
        }).pipe(Effect.scoped, Effect.provide(TestLayer))
    );

    it.effect("requires absolute destinations", () =>
        Effect.gen(function* () {
            const exit = yield* Effect.exit(
                Image.publish({
                    from: "base.test/x:1",
                    to: "ghcr.test/y:1",
                    copy: [{ source: ".", destination: "app" }],
                })
            );
            assert.strictEqual(reasonOf(exit), "Validation");
        }).pipe(Effect.provide(TestLayer))
    );
});

describe("Image.applyConfig", () => {
    it("sets an entrypoint and clears the cmd, as Docker does", () => {
        const next = Image.applyConfig(
            { config: { Cmd: ["node"], Entrypoint: null } },
            { entrypoint: ["/bin/app"] }
        );
        assert.deepStrictEqual(next.config, { Cmd: null, Entrypoint: ["/bin/app"] });
    });
});

describe("Artifact", () => {
    it.effect("pushes files and directories as ORAS does, and pulls them back", () =>
        Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const cwd = yield* tree({
                "dist/cloudflare/worker.js": "export default {}",
                "dist/cloudflare/assets/app.css": "body{}",
                "dist/cloudflare/latest": "->worker.js",
                "wrangler.jsonc": "{ }",
            });
            yield* Artifact.push({
                to: "ghcr.test/acme/bundle:7",
                paths: ["dist/cloudflare", "./wrangler.jsonc"],
                cwd,
            });

            const target = yield* Reference.parse("ghcr.test/acme/bundle:7");
            const { manifest } = yield* readManifest(target);
            assert.strictEqual(manifest.artifactType, Artifact.UNKNOWN_ARTIFACT_TYPE);
            assert.deepStrictEqual(manifest.config, Manifest.emptyConfig);
            const [directory, file] = manifest.layers as [Manifest.Descriptor, Manifest.Descriptor];
            assert.strictEqual(directory.mediaType, MediaType.OciLayerTarGzip);
            assert.strictEqual(directory.annotations?.[Artifact.TITLE], "dist/cloudflare");
            assert.strictEqual(directory.annotations?.[Artifact.UNPACK], "true");
            assert.strictEqual(file.mediaType, MediaType.OciLayerTar);
            assert.deepStrictEqual(file.annotations, { [Artifact.TITLE]: "wrangler.jsonc" });
            const entries = yield* list(yield* Blob.readBytes(target, directory));
            assert.strictEqual(entries[0]?.path, "dist/cloudflare/");

            const out = yield* fs.makeTempDirectoryScoped();
            const titles = yield* Artifact.pull({ from: "ghcr.test/acme/bundle:7", directory: out });
            assert.deepStrictEqual(titles, ["dist/cloudflare", "wrangler.jsonc"]);
            assert.strictEqual(
                yield* fs.readFileString(path.join(out, "dist/cloudflare/worker.js")),
                "export default {}"
            );
            assert.strictEqual(
                yield* fs.readFileString(path.join(out, "dist/cloudflare/assets/app.css")),
                "body{}"
            );
            assert.strictEqual(yield* fs.readLink(path.join(out, "dist/cloudflare/latest")), "worker.js");
            assert.strictEqual(yield* fs.readFileString(path.join(out, "wrangler.jsonc")), "{ }");
        }).pipe(Effect.scoped, Effect.provide(TestLayer))
    );

    it.effect("refuses paths outside the working directory", () =>
        Effect.gen(function* () {
            const cwd = yield* tree({ "a.txt": "a" });
            for (const given of ["../a.txt", "/etc/passwd", "."]) {
                const exit = yield* Effect.exit(
                    Artifact.push({ to: "ghcr.test/acme/bundle:1", paths: [given], cwd })
                );
                assert.strictEqual(reasonOf(exit), "Validation", given);
            }
        }).pipe(Effect.scoped, Effect.provide(TestLayer))
    );

    it.effect("refuses to pull entries that escape the output directory", () =>
        Effect.gen(function* () {
            const registry = yield* OciRegistry;
            const fs = yield* FileSystem.FileSystem;
            const target = yield* Reference.parse("ghcr.test/acme/evil:1");
            const pushArtifact = (layer: Manifest.Descriptor) =>
                Effect.gen(function* () {
                    yield* Blob.pushBytes(target, encoder.encode("{}"), MediaType.OciEmpty);
                    yield* registry.putManifest(target, {
                        mediaType: MediaType.OciManifest,
                        bytes: Manifest.encode({
                            schemaVersion: 2,
                            config: Manifest.emptyConfig,
                            layers: [layer],
                        }),
                    });
                });
            const pullInto = Effect.flatMap(fs.makeTempDirectoryScoped(), (directory) =>
                Effect.exit(Artifact.pull({ from: target.toString(), directory }))
            );

            const file = yield* Blob.pushBytes(target, encoder.encode("x"), MediaType.OciLayerTar);
            yield* pushArtifact({ ...file, annotations: { [Artifact.TITLE]: "../escape.txt" } });
            assert.strictEqual(reasonOf(yield* pullInto), "Validation");

            const archive = yield* Archive.writeTarGzip(
                Stream.make(Tar.directory("dir"), Tar.symlink("dir/link", "../../outside"))
            );
            const tarball = yield* Blob.pushFile(target, archive, MediaType.OciLayerTarGzip);
            yield* pushArtifact({
                ...tarball,
                annotations: { [Artifact.TITLE]: "dir", [Artifact.UNPACK]: "true" },
            });
            assert.strictEqual(reasonOf(yield* pullInto), "Validation");
        }).pipe(Effect.scoped, Effect.provide(TestLayer))
    );
});

describe("HelmChart", () => {
    const chart = {
        "Chart.yaml":
            "apiVersion: v2\nname: app-chart\nversion: 0.0.0\ndescription: The app\nannotations:\n  team: infra\n",
        "values.yaml": "replicas: 1\n",
        "templates/deployment.yaml": "kind: Deployment\n",
        "templates/NOTES.txt": "notes\n",
        "scratch.tmp": "ignored\n",
        "ci/values.yaml": "ignored\n",
        ".helmignore": "# comments are skipped\n*.tmp\nci/\n",
    };

    it.effect("packages a chart under its name with the given version", () =>
        Effect.gen(function* () {
            const directory = yield* tree(chart);
            const packaged = yield* HelmChart.pack({ directory, version: "1.2.3+build.4" });
            assert.strictEqual(packaged.metadata.version, "1.2.3+build.4");
            const entries = yield* list(packaged.bytes);
            assert.deepStrictEqual(
                entries.map((entry) => entry.path),
                [
                    "app-chart/Chart.yaml",
                    "app-chart/.helmignore",
                    "app-chart/templates/NOTES.txt",
                    "app-chart/templates/deployment.yaml",
                    "app-chart/values.yaml",
                ]
            );
            const chartYaml = JSON.parse(entries[0]!.content) as Record<string, unknown>;
            assert.deepStrictEqual(chartYaml, {
                apiVersion: "v2",
                name: "app-chart",
                version: "1.2.3+build.4",
                description: "The app",
                annotations: { team: "infra" },
            });
        }).pipe(Effect.scoped, Effect.provide(TestLayer))
    );

    it.effect("pushes a chart as helm push does", () =>
        Effect.gen(function* () {
            const directory = yield* tree(chart);
            yield* HelmChart.push({
                directory,
                version: "1.2.3+build.4",
                repository: "oci://ghcr.test/acme",
            });
            const target = yield* Reference.parse("ghcr.test/acme/app-chart:1.2.3_build.4");
            const { manifest } = yield* readManifest(target);
            assert.strictEqual(manifest.config.mediaType, MediaType.HelmConfig);
            assert.deepStrictEqual(
                manifest.layers.map((layer) => layer.mediaType),
                [MediaType.HelmChartContent]
            );
            assert.deepStrictEqual(manifest.annotations, {
                team: "infra",
                "org.opencontainers.image.title": "app-chart",
                "org.opencontainers.image.version": "1.2.3+build.4",
                "org.opencontainers.image.description": "The app",
            });
            const config = yield* readJson(target, manifest.config);
            assert.strictEqual(config.version, "1.2.3+build.4");
        }).pipe(Effect.scoped, Effect.provide(TestLayer))
    );

    it("follows .helmignore's last matching rule", () => {
        const rules = HelmChart.parseIgnore("*.md\n!README.md\n/build/\nsecrets/*.yaml\n");
        assert.isFalse(HelmChart.isIncluded(rules, "docs/guide.md", false));
        assert.isTrue(HelmChart.isIncluded(rules, "README.md", false));
        assert.isFalse(HelmChart.isIncluded(rules, "build", true));
        assert.isTrue(HelmChart.isIncluded(rules, "build", false));
        assert.isFalse(HelmChart.isIncluded(rules, "secrets/db.yaml", false));
        assert.isTrue(HelmChart.isIncluded(rules, "templates/secrets.yaml", false));
    });
});
