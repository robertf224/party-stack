#!/usr/bin/env node
/**
 * napi-packages: build and publish napi-rs packages. Commands run in a package directory, as
 * `defineNapiConfig`'s tasks do.
 */
import { createRequire } from "node:module";
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Console, Effect, FileSystem, Option, Path } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import {
    crossCompilerFor,
    hostTarget,
    isPublished,
    napi,
    napiConfig,
    pendingChangesets,
    readPackage,
    ReleaseError,
    requireRust,
    run,
    useCrossCompiler,
} from "./release.js";

// vp resolves every program in a task's command before running it, so a task that named cargo
// would fail on a machine without Rust before any check could explain. Tasks run cargo through
// these commands instead, which check for it first.
const cargoLint = Command.make(
    "cargo-lint",
    {},
    Effect.fnUntraced(function* () {
        yield* requireRust();
        yield* run("cargo", ["fmt", "--check"]);
        yield* run("cargo", ["clippy", "--locked", "--all-targets", "--", "-D", "warnings"]);
    })
).pipe(Command.withDescription("Check the crate's formatting with rustfmt and lint it with clippy"));

const cargoTest = Command.make(
    "cargo-test",
    {},
    Effect.fnUntraced(function* () {
        yield* requireRust();
        yield* run("cargo", ["test", "--locked"]);
    })
).pipe(Command.withDescription("Run the crate's Rust tests"));

const build = Command.make(
    "build",
    {},
    Effect.fnUntraced(function* () {
        yield* requireRust();
        yield* napi([
            "build",
            "--platform",
            "--release",
            "--esm",
            "--no-const-enum",
            "--output-dir",
            "lib",
            "--",
            "--locked",
        ]);
    })
).pipe(Command.withDescription("Build the binding for this machine into lib/, with its JavaScript loader"));

/** Build one release target of the package in the working directory into dist/. */
const buildArtifact = Effect.fnUntraced(function* (target: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // dist/ may hold other targets' binaries, so note what's there to find this build's output.
    const binaries = Effect.gen(function* () {
        if (!(yield* fs.exists("dist"))) return new Map<string, number>();
        const files = (yield* fs.readDirectory("dist")).filter((file) => file.endsWith(".node"));
        const entries = yield* Effect.forEach(files, (file) =>
            Effect.map(
                fs.stat(path.join("dist", file)),
                (info) =>
                    [
                        file,
                        Option.match(info.mtime, { onNone: () => 0, onSome: (date) => date.getTime() }),
                    ] as const
            )
        );
        return new Map(entries);
    });
    const before = yield* binaries;
    const compiler = yield* crossCompilerFor(target);
    yield* useCrossCompiler(compiler);
    yield* run("rustup", ["target", "add", target]);
    yield* napi([
        "build",
        "--platform",
        "--release",
        "--target",
        target,
        // napi-rs's cross toolchain links against glibc 2.17, so the binary loads on older
        // distributions than the build machine. Other targets cross-compile through cargo-zigbuild
        // (macOS) or cargo-xwin (Windows).
        ...(compiler === "napi" ? ["--use-napi-cross"] : ["--cross-compile"]),
        "--output-dir",
        "dist",
        "--no-js",
        "--",
        "--locked",
    ]);
    // A binary can build and still fail to load, such as against a missing system library.
    if (target === (yield* hostTarget)) {
        const built = [...(yield* binaries)].filter(([file, mtime]) => before.get(file) !== mtime);
        for (const [binary] of built) {
            const file = path.resolve("dist", binary);
            yield* Effect.try({
                try: () => createRequire(import.meta.url)(file),
                catch: (cause) => new ReleaseError({ message: `${binary} does not load: ${String(cause)}` }),
            });
            yield* Console.log(`Loaded ${binary}`);
        }
    }
});

const artifact = Command.make(
    "artifact",
    {
        target: Argument.String("target").pipe(
            Argument.withDescription("A Rust target, such as x86_64-unknown-linux-gnu")
        ),
    },
    Effect.fnUntraced(function* ({ target }) {
        const pkg = yield* readPackage(process.cwd());
        const config = yield* napiConfig(pkg);
        if (!config.targets.includes(target)) {
            return yield* Console.log(`${pkg.name} does not build ${target}`);
        }
        yield* requireRust();
        yield* buildArtifact(target);
    })
).pipe(Command.withDescription("Build one release target into dist/"));

const artifacts = Command.make(
    "artifacts",
    {},
    Effect.fnUntraced(function* () {
        const config = yield* napiConfig(yield* readPackage(process.cwd()));
        yield* requireRust();
        // Cargo locks its target directory, so the targets build one at a time.
        for (const target of config.targets) yield* buildArtifact(target);
    })
).pipe(Command.withDescription("Build every release target in package.json's napi field into dist/"));

const publish = Command.make(
    "publish",
    {
        dryRun: Flag.Boolean("dry-run").pipe(
            Flag.withDescription("Pack and check everything without publishing"),
            Flag.withDefault(false)
        ),
    },
    Effect.fnUntraced(function* ({ dryRun }) {
        const pkg = yield* readPackage(process.cwd());
        const config = yield* napiConfig(pkg);
        // Changesets publishes an unpublished version once no changesets are pending.
        if (!dryRun && (yield* pendingChangesets) > 0) {
            return yield* Console.log(`Changesets are pending, so ${pkg.name} is not being released`);
        }
        if (!dryRun && (yield* isPublished(pkg.name, pkg.version))) {
            return yield* Console.log(`${pkg.name}@${pkg.version} is already published`);
        }
        // npm publishes through trusted publishing when the package has a trusted publisher and the
        // job may mint a GitHub OIDC token, and falls back to NPM_TOKEN when there is one.
        const token = process.env.NPM_TOKEN;

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        // One directory per target, such as dist/npm/darwin-arm64, with its package.json.
        yield* napi(["create-npm-dirs", "--npm-dir", "dist/npm"]);
        // Copy each binary into its platform package. napi-rs's own `artifacts` command does this
        // too, but also writes every binary into the package directory.
        const platforms = yield* fs.readDirectory("dist/npm");
        for (const platform of platforms) {
            const binary = `${config.binaryName}.${platform}.node`;
            const source = path.resolve("dist", binary);
            if (!(yield* fs.exists(source))) {
                return yield* new ReleaseError({ message: `dist/ has no binary for ${platform}: ${binary}` });
            }
            yield* fs.copyFile(source, path.resolve("dist/npm", platform, binary));
        }
        // Points optionalDependencies at the platform packages, for Changesets to publish.
        yield* napi([
            "pre-publish",
            "--npm-dir",
            "dist/npm",
            "--tag-style",
            "npm",
            "--skip-optional-publish",
            // napi-rs would also create a GitHub release for the version; we publish to npm only.
            "--no-gh-release",
            "--root-publisher",
            "pnpm",
        ]);

        for (const platform of platforms) {
            const directory = path.resolve("dist/npm", platform);
            const platformPackage = yield* readPackage(directory);
            if (yield* isPublished(platformPackage.name, platformPackage.version)) {
                yield* Console.log(`${platformPackage.name}@${platformPackage.version} is already published`);
                continue;
            }
            // The package manager packs and publishes, as it does for Changesets. npm never packs a
            // package's .npmrc, so the token stays out of the tarball.
            if (token)
                yield* fs.writeFileString(
                    path.join(directory, ".npmrc"),
                    `//registry.npmjs.org/:_authToken=${token}\n`
                );
            yield* run(
                "pnpm",
                ["publish", "--access", "public", "--no-git-checks", ...(dryRun ? ["--dry-run"] : [])],
                {
                    cwd: directory,
                }
            );
        }
    })
).pipe(Command.withDescription("Publish one npm package per platform from dist/, before the package itself"));

Command.make("napi-packages").pipe(
    Command.withDescription("Build and publish napi-rs packages"),
    Command.withSubcommands([build, artifact, artifacts, publish, cargoLint, cargoTest]),
    Command.run({ version: "0.1.0" }),
    Effect.provide([NodeServices.layer, FetchHttpClient.layer]),
    NodeRuntime.runMain
);
