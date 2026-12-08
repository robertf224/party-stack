import { createRequire } from "node:module";
import { Effect, FileSystem, Option, Path, Schema } from "effect";
import { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export class ReleaseError extends Schema.TaggedError<ReleaseError>()("ReleaseError", {
    message: Schema.String,
}) {}

const NapiPackage = Schema.Struct({
    name: Schema.String,
    version: Schema.String,
    napi: Schema.optional(
        Schema.Struct({
            binaryName: Schema.String,
            targets: Schema.Array(Schema.String),
        })
    ),
});
export type NapiPackage = typeof NapiPackage.Type;

/**
 * Which GitHub-hosted runner builds each target, and whether that runner can also run it. Linux
 * glibc targets cross-compile from x64; macos-latest is arm64, so it builds x64 but can't test it.
 */
const runners: Record<string, { readonly host: string; readonly native: boolean }> = {
    "aarch64-apple-darwin": { host: "macos-latest", native: true },
    "x86_64-apple-darwin": { host: "macos-latest", native: false },
    "x86_64-unknown-linux-gnu": { host: "ubuntu-latest", native: true },
    "aarch64-unknown-linux-gnu": { host: "ubuntu-latest", native: false },
    "x86_64-pc-windows-msvc": { host: "windows-latest", native: true },
    "aarch64-pc-windows-msvc": { host: "windows-latest", native: false },
};

/** Run a command with inherited output, failing on a non-zero exit. */
export const run = Effect.fnUntraced(function* (
    command: string,
    args: ReadonlyArray<string>,
    options: { readonly cwd?: string } = {}
) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const exitCode = yield* spawner
        .exitCode(
            ChildProcess.make(command, args, {
                cwd: options.cwd,
                stdin: "ignore",
                stdout: "inherit",
                stderr: "inherit",
            })
        )
        .pipe(Effect.mapError((error) => new ReleaseError({ message: `${command}: ${error.message}` })));
    if (exitCode !== ChildProcessSpawner.ExitCode(0)) {
        return yield* new ReleaseError({
            message: `${command} ${args.join(" ")} exited with code ${exitCode}`,
        });
    }
});

export const rustupMissing =
    "Rust isn't installed: cargo isn't on PATH. Install rustup (https://rustup.rs), which installs the " +
    "toolchain rust-toolchain.toml pins on first use. With Homebrew's rustup, also put " +
    '"$(brew --prefix rustup)/bin" on PATH.';

/**
 * Fail with install instructions unless `cargo` runs. Through rustup, running it here also installs
 * the toolchain rust-toolchain.toml pins.
 */
export const requireRust = Effect.fnUntraced(function* (cargo = "cargo") {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const exitCode = yield* spawner
        .exitCode(
            ChildProcess.make(cargo, ["--version"], { stdin: "ignore", stdout: "ignore", stderr: "inherit" })
        )
        .pipe(Effect.mapError(() => new ReleaseError({ message: rustupMissing })));
    if (exitCode !== ChildProcessSpawner.ExitCode(0)) {
        return yield* new ReleaseError({ message: `cargo --version exited with code ${exitCode}` });
    }
});

/** Run the napi-rs CLI this package depends on. */
export const napi = (args: ReadonlyArray<string>) => {
    const require = createRequire(import.meta.url);
    const manifest = require.resolve("@napi-rs/cli/package.json");
    const { bin } = require(manifest) as { bin: { napi: string } };
    return run(process.execPath, [`${manifest.slice(0, -"package.json".length)}${bin.napi}`, ...args]);
};

export const readPackage = Effect.fnUntraced(function* (directory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const text = yield* fs.readFileString(path.join(directory, "package.json"));
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(NapiPackage))(text);
});

/** The package's napi configuration, failing for a package without one. */
export const napiConfig = (pkg: NapiPackage) =>
    Option.match(Option.fromNullishOr(pkg.napi), {
        onNone: () =>
            Effect.fail(new ReleaseError({ message: `${pkg.name} has no napi field in package.json` })),
        onSome: Effect.succeed,
    });

/** Whether `name@version` is on the npm registry, asked over HTTP rather than through a CLI. */
export const isPublished = Effect.fnUntraced(function* (name: string, version: string) {
    const url = `https://registry.npmjs.org/${name.replace("/", "%2F")}/${encodeURIComponent(version)}`;
    const response = yield* HttpClient.get(url).pipe(
        Effect.mapError(
            (error) => new ReleaseError({ message: `Could not reach the npm registry: ${error.message}` })
        )
    );
    if (response.status === 200) return true;
    if (response.status === 404) return false;
    return yield* new ReleaseError({
        message: `The npm registry answered ${response.status} for ${name}@${version}`,
    });
});

export const hostTarget = Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const output = yield* spawner
        .string(ChildProcess.make("rustc", ["-vV"]))
        .pipe(Effect.mapError((error) => new ReleaseError({ message: `rustc: ${error.message}` })));
    const host = /^host: (.+)$/m.exec(output)?.[1];
    return host ?? (yield* new ReleaseError({ message: "rustc -vV did not report a host target" }));
});

/** The workspace root: the nearest directory with pnpm-workspace.yaml. */
export const workspaceRoot = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    let directory = process.cwd();
    while (!(yield* fs.exists(path.join(directory, "pnpm-workspace.yaml")))) {
        const parent = path.dirname(directory);
        if (parent === directory)
            return yield* new ReleaseError({ message: "No pnpm-workspace.yaml above this directory" });
        directory = parent;
    }
    return directory;
});

/** Every workspace package with a napi field, with its directory. */
const WorkspaceManifest = Schema.Struct({
    name: Schema.optional(Schema.String),
    napi: Schema.optional(Schema.Unknown),
    dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    devDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

/** Every workspace package, with its directory. Some, like the root, have no name or version. */
export const workspacePackages = Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* workspaceRoot;
    const listing = yield* spawner
        .string(ChildProcess.make("pnpm", ["ls", "--recursive", "--depth", "-1", "--json"], { cwd: root }))
        .pipe(Effect.mapError((error) => new ReleaseError({ message: `pnpm ls: ${error.message}` })));
    const projects = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Array(Schema.Struct({ path: Schema.String })))
    )(listing);
    return yield* Effect.forEach(projects, (project) =>
        fs.readFileString(path.join(project.path, "package.json")).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(WorkspaceManifest))),
            Effect.map((manifest) => ({ directory: project.path, manifest }))
        )
    );
});

/** Every workspace package with a napi field, with its directory. */
export const napiPackages = Effect.gen(function* () {
    const packages = yield* workspacePackages;
    return yield* Effect.forEach(
        packages.filter(({ manifest }) => manifest.napi !== undefined),
        ({ directory }) => Effect.map(readPackage(directory), (pkg) => ({ directory, pkg }))
    );
});

/** The directories of napi packages and of every package that depends on one, directly or not. */
export const napiDependentDirectories = Effect.gen(function* () {
    const packages = yield* workspacePackages;
    const affected = new Set(
        packages.filter(({ manifest }) => manifest.napi !== undefined).map(({ manifest }) => manifest.name)
    );
    let grew = true;
    while (grew) {
        grew = false;
        for (const { manifest } of packages) {
            if (!manifest.name || affected.has(manifest.name)) continue;
            const deps = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
            if (deps.some((dep) => affected.has(dep))) {
                affected.add(manifest.name);
                grew = true;
            }
        }
    }
    return packages
        .filter(({ manifest }) => manifest.name !== undefined && affected.has(manifest.name))
        .map(({ directory }) => directory);
});

/**
 * Whether a change to these files, relative to the workspace root, could affect a native binary
 * or the tests of packages that use one. `directories` are workspace-relative and end in `/`.
 */
export const affectsNativePackages = (files: ReadonlyArray<string>, directories: ReadonlyArray<string>) =>
    files.some(
        (file) =>
            file.endsWith(".rs") ||
            file === "Cargo.toml" ||
            file.endsWith("/Cargo.toml") ||
            file === "Cargo.lock" ||
            file === "rust-toolchain.toml" ||
            file.startsWith(".github/workflows/") ||
            directories.some((directory) => file.startsWith(directory))
    );

/** Files changed between `revision` and HEAD, relative to the workspace root. */
export const changedFiles = Effect.fnUntraced(function* (revision: string) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* spawner
        .lines(
            ChildProcess.make("git", ["diff", "--name-only", revision, "HEAD"], { cwd: yield* workspaceRoot })
        )
        .pipe(Effect.mapError((error) => new ReleaseError({ message: `git diff: ${error.message}` })));
});

/** Changesets publishes only when no changesets are pending. */
export const pendingChangesets = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(yield* workspaceRoot, ".changeset");
    if (!(yield* fs.exists(directory))) return 0;
    const files = yield* fs.readDirectory(directory);
    return files.filter((file) => file.endsWith(".md") && file !== "README.md").length;
});

export const runnerFor = (target: string) =>
    Option.match(Option.fromNullishOr(runners[target]), {
        onNone: () => Effect.fail(new ReleaseError({ message: `No runner builds ${target}` })),
        onSome: Effect.succeed,
    });
