import { Git, type GitError, LocalRepository } from "@party-stack/effect-git";
import { Effect, FileSystem, Option, Path, Schema } from "effect";
import { CliError } from "effect/cli";
import * as Lockfile from "./Lockfile.js";

/** The workspace could not be read, such as a missing lockfile or manifest. */
export class AffectedError extends Schema.TaggedError<AffectedError>()("AffectedError", {
    message: Schema.String,
}) {
    // The command line prints this instead of a stack trace.
    override get [CliError.userMessage]() {
        return this.message;
    }
}

/**
 * Files that every package builds with, relative to the workspace root. A change to one affects
 * every package. `pnpm-lock.yaml` is not among them: its changes are traced to the projects whose
 * installed dependencies differ.
 */
export const defaultWorkspaceFiles: ReadonlyArray<string> = [
    "package.json",
    "pnpm-workspace.yaml",
    ".pnpmfile.cjs",
    ".npmrc",
    "vite.config.ts",
    "vite.config.mts",
    "vite.config.js",
    "vite.config.mjs",
];

export interface Options {
    /** The revision to compare `HEAD` with, such as a pull request's base commit. */
    readonly since: string;
    /** The workspace root, where `pnpm-lock.yaml` lives. Defaults to the current directory. */
    readonly directory?: string;
    /** Files that affect every package when they change. Defaults to {@link defaultWorkspaceFiles}. */
    readonly workspaceFiles?: ReadonlyArray<string>;
}

export interface WorkspacePackage {
    readonly name: string;
    /** Relative to the workspace root, with `/` separators. */
    readonly directory: string;
}

export interface Selection {
    /** Every package in the workspace, without its root. */
    readonly packages: ReadonlyArray<WorkspacePackage>;
    /**
     * The packages the change reaches directly, through their files or their installed dependencies.
     * Tasks should also run in the packages that depend on them. Every package when `everything` is set.
     */
    readonly changed: ReadonlyArray<WorkspacePackage>;
    /** Why the change affects every package, when it does. */
    readonly everything: Option.Option<string>;
}

const Manifest = Schema.Struct({ name: Schema.String });

const readManifest = Effect.fnUntraced(function* (root: string, directory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.join(root, directory, "package.json");
    return yield* fs.readFileString(file).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))),
        Effect.mapError((error) => new AffectedError({ message: `Could not read ${file}: ${error.message}` }))
    );
});

const isNotFound = (error: GitError) => error.reason._tag === "NotFound";

/** The previous lockfile, read with pnpm's reader from a temporary copy. None when there was none. */
const previousLockfile = Effect.fnUntraced(function* (since: string, repositoryPath: string) {
    const git = yield* Git;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const contents = yield* git.readFile(since, repositoryPath);
    if (Option.isNone(contents)) return Option.none();
    return yield* Effect.scoped(
        Effect.gen(function* () {
            const directory = yield* fs.makeTempDirectoryScoped();
            yield* fs.writeFile(path.join(directory, "pnpm-lock.yaml"), contents.value);
            return Option.fromNullishOr(yield* Lockfile.read(directory));
        })
    );
});

/**
 * Find the packages a change since `since` affects, comparing `since` with `HEAD` through `Git`
 * and reading the workspace's packages from its lockfile.
 *
 * A package is affected when a file under it changed, or when the lockfile changed what it
 * installs: a dependency's version, peers, patch or source, directly or transitively. A changed
 * workspace file, a change to the root's dependencies, or a revision missing from history, as in a
 * shallow clone, affects everything.
 */
export const affected = Effect.fnUntraced(function* (options: Options) {
    const git = yield* Git;
    const repository = yield* LocalRepository;
    const path = yield* Path.Path;
    const root = path.resolve(options.directory ?? ".");
    const workTree = yield* Option.match(repository.workTree, {
        onNone: () => Effect.fail(new AffectedError({ message: "The repository has no work tree." })),
        onSome: Effect.succeed,
    });
    const prefix = path.relative(workTree, root).split(path.sep).join("/");
    const inRepository = (file: string) => (prefix === "" ? file : `${prefix}/${file}`);

    const lockfile = yield* Lockfile.read(root);
    if (lockfile === null) {
        return yield* new AffectedError({ message: `There is no pnpm-lock.yaml in ${root}.` });
    }
    const packages = yield* Effect.forEach(
        Object.keys(lockfile.importers).filter((directory) => directory !== "."),
        (directory) =>
            Effect.map(readManifest(root, directory), (manifest) => ({ name: manifest.name, directory }))
    );
    const everything = (reason: string): Selection => ({
        packages,
        changed: packages,
        everything: Option.some(reason),
    });

    const changes = yield* git.changedFiles(options.since, "HEAD").pipe(
        Effect.map(Option.some),
        Effect.catchIf(isNotFound, () => Effect.succeed(Option.none<ReadonlyArray<string>>()))
    );
    if (Option.isNone(changes)) return everything(`${options.since} is not in this repository's history`);
    const files = changes.value.flatMap((file) =>
        prefix === "" ? [file] : file.startsWith(`${prefix}/`) ? [file.slice(prefix.length + 1)] : []
    );

    const workspaceFiles = new Set(options.workspaceFiles ?? defaultWorkspaceFiles);
    const workspaceFile = files.find((file) => workspaceFiles.has(file));
    if (workspaceFile !== undefined) return everything(`${workspaceFile} changed`);

    const changed = new Set(
        packages
            .filter(({ directory }) => files.some((file) => file.startsWith(`${directory}/`)))
            .map(({ directory }) => directory)
    );
    if (files.includes("pnpm-lock.yaml")) {
        const previous = yield* previousLockfile(options.since, inRepository("pnpm-lock.yaml"));
        if (Option.isNone(previous)) return everything(`pnpm-lock.yaml is new since ${options.since}`);
        const projects = Lockfile.changedProjects(previous.value, lockfile);
        if (projects.includes(".")) return everything("the workspace root's dependencies changed");
        for (const project of projects) changed.add(project);
    }
    return {
        packages,
        changed: packages.filter(({ directory }) => changed.has(directory)),
        everything: Option.none(),
    } satisfies Selection;
});
