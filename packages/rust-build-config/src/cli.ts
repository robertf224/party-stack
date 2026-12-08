#!/usr/bin/env node
/**
 * napi-packages: build, test and publish napi-rs packages. `github-matrix` and `test` run at the
 * workspace root; the other
 * commands run in a package directory, as `defineNapiConfig`'s tasks do.
 */
import { createRequire } from "node:module";
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Console, Effect, FileSystem, Option, Path } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import {
    hostTarget,
    isPublished,
    napi,
    napiConfig,
    napiPackages,
    nativeBuildPlan,
    pendingChangesets,
    readPackage,
    ReleaseError,
    requireRust,
    run,
    runnerFor,
    workspaceRoot,
    affectsNativePackages,
    changedFiles,
} from "./release.js";

/**
 * Whether any change since `revision` could affect a napi package's binary. When `revision` can't be
 * compared, as after a force push, it assumes so.
 */
const changedNativePackages = Effect.fnUntraced(function* (revision: string) {
    const path = yield* Path.Path;
    const root = yield* workspaceRoot;
    const directories = [
        ...(yield* napiPackages).map(({ directory }) => directory),
        // This package's own tasks and commands.
        path.join(import.meta.dirname, ".."),
    ].map((directory) => `${path.relative(root, directory).split(path.sep).join("/")}/`);
    return yield* changedFiles(revision).pipe(
        Effect.map((files) => affectsNativePackages(files, directories)),
        Effect.catch((error) =>
            Effect.as(Effect.logWarning(`${error.message}; building as if the binaries changed.`), true)
        )
    );
});

const githubMatrix = Command.make(
    "github-matrix",
    {
        all: Flag.Boolean("all").pipe(
            Flag.withDescription(
                "For pull requests: build and test every napi package's targets, and release nothing"
            ),
            Flag.withDefault(false)
        ),
        changedSince: Flag.String("changed-since").pipe(
            Flag.withDescription(
                "Build and test every target when files that affect the binaries changed since this revision. With --all, build nothing otherwise."
            ),
            Flag.optional
        ),
        output: Flag.String("output").pipe(
            Flag.withDescription("Append the results to this file, such as $GITHUB_OUTPUT"),
            Flag.optional
        ),
    },
    Effect.fnUntraced(function* ({ all, changedSince, output }) {
        const packages = yield* napiPackages;
        // Whether the binaries may have changed: always, without a revision to compare with.
        const changed = yield* Option.match(changedSince, {
            onNone: () => Effect.succeed(all),
            onSome: (revision) => changedNativePackages(revision),
        });
        // Changesets publishes a version that is not on npm yet, once no changesets are pending.
        const releasing =
            all || (yield* pendingChangesets) > 0
                ? []
                : yield* Effect.filter(packages, ({ pkg }) =>
                      Effect.map(isPublished(pkg.name, pkg.version), (published) => !published)
                  );
        const plan = nativeBuildPlan({ packages, releasing, changed });
        const targets = [...new Set(plan.building.flatMap(({ pkg }) => pkg.napi?.targets ?? []))].sort();
        // Tests run on each platform whose runner can execute its own build.
        const matrix = yield* Effect.forEach(targets, (target) =>
            Effect.map(runnerFor(target), ({ host, native, cross }) => ({
                host,
                target,
                cross,
                test: plan.test && native,
            }))
        );
        const lines = [`matrix=${JSON.stringify(matrix)}`, `release=${plan.release}`];
        for (const line of lines) yield* Console.log(line);
        if (Option.isSome(output)) {
            const fs = yield* FileSystem.FileSystem;
            yield* fs.writeFileString(output.value, `${lines.join("\n")}\n`, { flag: "a" });
        }
    })
).pipe(Command.withDescription("List the targets to build, as a GitHub Actions matrix"));

const test = Command.make(
    "test",
    {},
    Effect.fnUntraced(function* () {
        const packages = yield* napiPackages;
        if (packages.length === 0) return yield* Console.log("No napi packages");
        // Packages that use the binaries are tested in CI against the Linux build.
        const filters = packages.flatMap(({ pkg }) => ["--filter", pkg.name]);
        yield* run("vp", ["run", ...filters, "test"], { cwd: yield* workspaceRoot });
    })
).pipe(Command.withDescription("Test every napi package on this machine"));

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
        const { cross } = yield* runnerFor(target);
        yield* run("rustup", ["target", "add", target]);
        yield* napi([
            "build",
            "--platform",
            "--release",
            "--target",
            target,
            // napi-rs's cross toolchain links against glibc 2.17, so the binary loads on older
            // distributions than the build machine. Other targets cross-compile through
            // cargo-zigbuild (macOS) or cargo-xwin (Windows), which the native workflow installs.
            ...(cross === "napi" ? ["--use-napi-cross"] : ["--cross-compile"]),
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
                    catch: (cause) =>
                        new ReleaseError({ message: `${binary} does not load: ${String(cause)}` }),
                });
                yield* Console.log(`Loaded ${binary}`);
            }
        }
    })
).pipe(Command.withDescription("Build one release target into dist/"));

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
        // The same rule as github-matrix: Changesets publishes an unpublished version once none are pending.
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
    Command.withSubcommands([githubMatrix, build, artifact, publish, test, cargoLint, cargoTest]),
    Command.run({ version: "0.1.0" }),
    Effect.provide([NodeServices.layer, FetchHttpClient.layer]),
    NodeRuntime.runMain
);
