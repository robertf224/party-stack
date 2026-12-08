import { createRequire } from "node:module";
import { Console, Effect, FileSystem, Option, Path, Schema } from "effect";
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
 * How each target cross-compiles from x64 Linux: Linux glibc targets with napi-rs's own toolchain,
 * macOS with cargo-zigbuild, and Windows with cargo-xwin.
 */
const crossCompilers: Record<string, "napi" | "zig" | "xwin"> = {
    "aarch64-apple-darwin": "zig",
    "x86_64-apple-darwin": "zig",
    "x86_64-unknown-linux-gnu": "napi",
    "aarch64-unknown-linux-gnu": "napi",
    "x86_64-pc-windows-msvc": "xwin",
    "aarch64-pc-windows-msvc": "xwin",
};

/** The cross-compiler that builds `target`, failing for a target there's none for. */
export const crossCompilerFor = (target: string) =>
    Option.match(Option.fromNullishOr(crossCompilers[target]), {
        onNone: () => Effect.fail(new ReleaseError({ message: `No cross-compiler builds ${target}` })),
        onSome: Effect.succeed,
    });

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

/** Changesets publishes only when no changesets are pending. */
export const pendingChangesets = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(yield* workspaceRoot, ".changeset");
    if (!(yield* fs.exists(directory))) return 0;
    const files = yield* fs.readDirectory(directory);
    return files.filter((file) => file.endsWith(".md") && file !== "README.md").length;
});

/** The cross-compilers' packages on PyPI, at pinned versions. */
const crossCompilerPackages = {
    zig: ["cargo-zigbuild==0.24.1", "ziglang==0.17.1"],
    xwin: ["cargo-xwin==0.24.2"],
} as const;

/**
 * Put `compiler` on PATH for the commands this process runs. The first time, it's installed from
 * PyPI into a virtual environment under the workspace's node_modules/.cache, which needs Python 3.
 */
export const useCrossCompiler = Effect.fnUntraced(function* (compiler: "napi" | "zig" | "xwin") {
    if (compiler === "napi") return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const packages = crossCompilerPackages[compiler];
    const directory = path.join(
        yield* workspaceRoot,
        "node_modules/.cache/napi-packages",
        packages.join("-").replaceAll("=", "")
    );
    const bin = path.join(directory, process.platform === "win32" ? "Scripts" : "bin");
    // Written once pip finishes, so an interrupted install starts over.
    const installed = path.join(directory, "installed");
    if (!(yield* fs.exists(installed))) {
        yield* Console.log(`Installing ${packages.join(", ")}`);
        yield* run("python3", ["-m", "venv", "--clear", directory]).pipe(
            Effect.mapError(
                (error) =>
                    new ReleaseError({
                        message: `Cross-compiling needs Python 3 for ${compiler}: ${error.message}`,
                    })
            )
        );
        yield* run(path.join(bin, "pip"), ["install", "--quiet", ...packages]);
        yield* fs.writeFileString(installed, "");
    }
    process.env.PATH = `${bin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`;
});
