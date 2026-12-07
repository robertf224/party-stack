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
import {
    hostTarget,
    isPublished,
    napi,
    napiConfig,
    napiPackages,
    pendingChangesets,
    readPackage,
    ReleaseError,
    run,
    runnerFor,
    workspaceRoot,
} from "./release.js";

const githubMatrix = Command.make(
    "github-matrix",
    {
        all: Flag.Boolean("all").pipe(
            Flag.withDescription("Build every napi package's targets, not only those being released"),
            Flag.withDefault(false)
        ),
        output: Flag.String("output").pipe(
            Flag.withDescription("Append the results to this file, such as $GITHUB_OUTPUT"),
            Flag.optional
        ),
    },
    Effect.fnUntraced(function* ({ all, output }) {
        const packages = yield* napiPackages;
        const pending = yield* pendingChangesets;
        // Changesets publishes a version that is not on npm yet, once no changesets are pending.
        const releasing = all
            ? packages
            : pending > 0
              ? []
              : yield* Effect.filter(packages, ({ pkg }) =>
                    Effect.map(isPublished(pkg.name, pkg.version), (published) => !published)
                );
        const targets = [...new Set(releasing.flatMap(({ pkg }) => pkg.napi?.targets ?? []))].sort();
        // Pull requests also run the tests of packages that use the binaries, on each platform
        // whose runner can execute its own build.
        const matrix = yield* Effect.forEach(targets, (target) =>
            Effect.map(runnerFor(target), ({ host, native }) => ({ host, target, test: all && native }))
        );
        const lines = [`matrix=${JSON.stringify(matrix)}`, `release=${!all && releasing.length > 0}`];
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
        // "...name" selects a package and every package that depends on it.
        const filters = packages.flatMap(({ pkg }) => ["--filter", `...${pkg.name}`]);
        yield* run("vp", ["run", ...filters, "test"], { cwd: yield* workspaceRoot });
    })
).pipe(
    Command.withDescription("Test every napi package and the packages that depend on it, on this machine")
);

const build = Command.make(
    "build",
    {},
    Effect.fnUntraced(function* () {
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
        yield* run("rustup", ["target", "add", target]);
        yield* napi([
            "build",
            "--platform",
            "--release",
            "--target",
            target,
            // napi-rs's cross toolchain links against glibc 2.17, so the binary loads on older
            // distributions than the build machine.
            ...(target.endsWith("-linux-gnu") ? ["--use-napi-cross"] : []),
            "--output-dir",
            "dist",
            "--no-js",
            "--",
            "--locked",
        ]);
        // A binary can build and still fail to load, such as against a missing system library.
        if (target === (yield* hostTarget)) {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const binaries = (yield* fs.readDirectory("dist")).filter((file) => file.endsWith(".node"));
            for (const binary of binaries) {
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
        const token = process.env.NPM_TOKEN;
        if (!token && !dryRun) return yield* new ReleaseError({ message: "NPM_TOKEN is not set" });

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
            "--root-publisher",
            "pnpm",
        ]);

        const userconfig = path.join(yield* fs.makeTempDirectoryScoped(), ".npmrc");
        yield* fs.writeFileString(userconfig, token ? `//registry.npmjs.org/:_authToken=${token}\n` : "");
        for (const platform of platforms) {
            const directory = path.resolve("dist/npm", platform);
            const platformPackage = yield* readPackage(directory);
            if (yield* isPublished(platformPackage.name, platformPackage.version)) {
                yield* Console.log(`${platformPackage.name}@${platformPackage.version} is already published`);
            } else {
                yield* run(
                    "npm",
                    [
                        "publish",
                        "--access",
                        "public",
                        "--userconfig",
                        userconfig,
                        ...(dryRun ? ["--dry-run"] : []),
                    ],
                    {
                        cwd: directory,
                    }
                );
            }
        }
    }, Effect.scoped)
).pipe(Command.withDescription("Publish one npm package per platform from dist/, before the package itself"));

Command.make("napi-packages").pipe(
    Command.withDescription("Build and publish napi-rs packages"),
    Command.withSubcommands([githubMatrix, build, artifact, publish, test]),
    Command.run({ version: "0.1.0" }),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain
);
