import { Context, Effect, FileSystem, Layer, Option, Path, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { NeedsOtp, NpmError } from "./Errors.js";
import type { Package } from "./Packages.js";

/** A package's trusted publisher, as `npm trust list --json` prints it. */
export const TrustConfig = Schema.Struct({
    id: Schema.optional(Schema.String),
    type: Schema.optional(Schema.String),
    repository: Schema.optional(Schema.String),
    file: Schema.optional(Schema.String),
    environment: Schema.optional(Schema.String),
});
export type TrustConfig = typeof TrustConfig.Type;

/** The trusted publisher a workflow file in a GitHub repository needs. */
export interface GitHubPublisher {
    readonly repository: string;
    readonly workflow: string;
}

export const PLACEHOLDER_VERSION = "0.0.0-placeholder";
export const PLACEHOLDER_TAG = "placeholder";

/**
 * The npm CLI, for what needs the user's npm login. Commands that can ask for a one-time password
 * share the terminal, since npm only asks when stdin and stdout are both a TTY.
 */
export class NpmCli extends Context.Service<
    NpmCli,
    {
        readonly version: Effect.Effect<string, NpmError>;
        /** The logged-in user, or none. */
        readonly whoami: Effect.Effect<Option.Option<string>, NpmError>;
        /** The package's trusted publishers. Fails with NeedsOtp when npm needs a one-time password. */
        readonly trustList: (name: string) => Effect.Effect<ReadonlyArray<TrustConfig>, NpmError | NeedsOtp>;
        /** Runs `npm trust list` in the terminal, where npm can ask for a one-time password. */
        readonly authenticate: (name: string) => Effect.Effect<void, NpmError>;
        readonly trustGitHub: (name: string, publisher: GitHubPublisher) => Effect.Effect<void, NpmError>;
        /**
         * Sets the package's publishing access to "Require two-factor authentication and disallow
         * tokens": only a person with 2FA, or trusted publishing, can publish it.
         */
        readonly disallowTokens: (name: string) => Effect.Effect<void, NpmError>;
        /** Publishes a placeholder version that reserves the package's name. */
        readonly publishPlaceholder: (
            pkg: Package,
            publisher: GitHubPublisher
        ) => Effect.Effect<void, NpmError>;
    }
>()("@party-stack/npm-trusted-publishing/NpmCli") {
    static readonly layer = Layer.effect(
        NpmCli,
        Effect.gen(function* () {
            const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const failed = (args: ReadonlyArray<string>) => (error: { readonly message: string }) =>
                new NpmError({ message: `npm ${args.join(" ")}: ${error.message}` });

            /** Runs npm with its output captured and no terminal input. */
            const captured = (args: ReadonlyArray<string>) =>
                Effect.scoped(
                    Effect.gen(function* () {
                        const handle = yield* spawner.spawn(
                            ChildProcess.make("npm", args, {
                                stdin: "ignore",
                                stdout: "pipe",
                                stderr: "pipe",
                            })
                        );
                        const [stdout, stderr, exitCode] = yield* Effect.all(
                            [
                                Stream.mkString(Stream.decodeText(handle.stdout)),
                                Stream.mkString(Stream.decodeText(handle.stderr)),
                                handle.exitCode,
                            ],
                            { concurrency: "unbounded" }
                        );
                        return { stdout, stderr, exitCode: Number(exitCode) };
                    })
                ).pipe(Effect.mapError(failed(args)));

            /** Runs npm in the terminal, failing on a non-zero exit. */
            const interactive = Effect.fnUntraced(function* (args: ReadonlyArray<string>, cwd?: string) {
                const exitCode = yield* spawner
                    .exitCode(
                        ChildProcess.make("npm", args, {
                            cwd,
                            stdin: "inherit",
                            stdout: "inherit",
                            stderr: "inherit",
                        })
                    )
                    .pipe(Effect.mapError(failed(args)));
                if (Number(exitCode) !== 0) {
                    return yield* new NpmError({
                        message: `npm ${args.join(" ")} exited with code ${exitCode}`,
                    });
                }
            });

            const version = Effect.gen(function* () {
                const result = yield* captured(["--version"]);
                if (result.exitCode !== 0) return yield* new NpmError({ message: "npm --version failed" });
                return result.stdout.trim();
            });

            const whoami = Effect.map(captured(["whoami"]), (result) =>
                result.exitCode === 0 ? Option.some(result.stdout.trim()) : Option.none<string>()
            );

            const decodeConfigs = Schema.decodeUnknownEffect(
                Schema.fromJsonString(Schema.Array(TrustConfig))
            );

            const trustList = Effect.fnUntraced(function* (name: string) {
                const result = yield* captured(["trust", "list", name, "--json"]);
                if (result.exitCode !== 0) {
                    if (/EOTP|one-time pass/i.test(result.stderr)) {
                        return yield* new NeedsOtp({
                            message: `npm needs a one-time password to read ${name}'s trust`,
                        });
                    }
                    return yield* new NpmError({
                        message: `npm trust list ${name} failed:\n${result.stderr.trim()}`,
                    });
                }
                const output = result.stdout.trim();
                if (output === "") return [];
                // One JSON object per trusted publisher, one after another.
                return yield* decodeConfigs(`[${output.replace(/\}\s*\{/g, "},{")}]`).pipe(
                    Effect.mapError(
                        () => new NpmError({ message: `npm trust list ${name} printed unexpected output` })
                    )
                );
            });

            const authenticate = (name: string) => interactive(["trust", "list", name]);

            const trustGitHub = (name: string, publisher: GitHubPublisher) =>
                interactive([
                    "trust",
                    "github",
                    name,
                    "--repository",
                    publisher.repository,
                    "--file",
                    publisher.workflow,
                    "--allow-publish",
                    "--yes",
                ]);

            const disallowTokens = (name: string) => interactive(["access", "set", "mfa=publish", name]);

            const publishPlaceholder = (pkg: Package, publisher: GitHubPublisher) =>
                Effect.scoped(
                    Effect.gen(function* () {
                        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "npm-placeholder-" });
                        const manifest = {
                            name: pkg.name,
                            version: PLACEHOLDER_VERSION,
                            description: `Reserves this name until its first release from ${publisher.repository}.`,
                            ...(pkg.license === undefined ? {} : { license: pkg.license }),
                            ...(pkg.repository === undefined ? {} : { repository: pkg.repository }),
                        };
                        yield* fs.writeFileString(
                            path.join(directory, "package.json"),
                            `${JSON.stringify(manifest, null, 2)}\n`
                        );
                        yield* fs.writeFileString(
                            path.join(directory, "README.md"),
                            `# ${pkg.name}\n\nA placeholder. Releases come from ${publisher.repository}.\n`
                        );
                        yield* interactive(
                            ["publish", "--access", "public", "--tag", PLACEHOLDER_TAG, "--ignore-scripts"],
                            directory
                        );
                    })
                ).pipe(Effect.mapError((error) => new NpmError({ message: error.message })));

            return NpmCli.of({
                version,
                whoami,
                trustList,
                authenticate,
                trustGitHub,
                disallowTokens,
                publishPlaceholder,
            });
        })
    );
}
