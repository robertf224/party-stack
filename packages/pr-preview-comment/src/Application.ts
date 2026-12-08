import { LocalRepository } from "@party-stack/effect-git";
import { Effect, FileSystem, Option, Path, Schema } from "effect";
import { Yaml } from "effect/encoding";
import { PreviewCommentError, type Target } from "./PreviewComment.js";

const PackageJson = Schema.fromJsonString(
    Schema.Struct({ name: Schema.optional(Schema.String), displayName: Schema.optional(Schema.String) })
);

const Workspace = Schema.Struct({ packages: Schema.optional(Schema.Array(Schema.String)) });

/** A package name without its scope, such as `studio` for `@acme/studio`. */
const unscoped = (packageName: string): string => packageName.replace(/^@[^/]+\//, "");

/**
 * The comment's row for a package. Its id is the package name, which is unique in the workspace, and
 * its label is its package.json's `displayName`, or the name without its scope.
 */
export const application = (packageJson: {
    readonly name: string;
    readonly displayName?: string;
}): Target => ({
    id: packageJson.name,
    label: packageJson.displayName ?? unscoped(packageJson.name),
});

const failure = (message: string) => () => new PreviewCommentError({ message });

/**
 * The application whose package contains the working directory: the nearest package.json at or above it.
 * Vite+ and package managers run a package's tasks in its directory, so a deploy task finds its own.
 */
export const currentApplication = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const start = path.resolve(".");
    for (let directory = start; ; directory = path.dirname(directory)) {
        const file = path.join(directory, "package.json");
        const text = yield* fs.readFileString(file).pipe(Effect.option);
        if (Option.isSome(text)) {
            const { name, displayName } = yield* Schema.decodeUnknownEffect(PackageJson)(text.value).pipe(
                Effect.mapError(failure(`Couldn't read ${file}.`))
            );
            if (name === undefined) return yield* Effect.fail(failure(`${file} has no package name.`)());
            return application({ name, ...(displayName === undefined ? {} : { displayName }) });
        }
        if (path.dirname(directory) === directory) {
            return yield* Effect.fail(failure(`No package.json at or above ${start}.`)());
        }
    }
});

/** The package.json files of the pnpm workspace at `root`: its own and those its `packages` globs match. */
const workspacePackageFiles = Effect.fnUntraced(function* (root: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.join(root, "pnpm-workspace.yaml");
    const text = yield* fs.readFileString(file).pipe(Effect.mapError(failure(`Couldn't read ${file}.`)));
    const { packages = [] } = yield* Effect.try({
        try: () => Yaml.parse(text),
        catch: failure(`${file} isn't valid YAML.`),
    }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Workspace)),
        Effect.mapError(failure(`${file} has no list of packages.`))
    );
    // As in pnpm, a pattern starting with ! leaves out the directories it matches.
    const include = packages.filter((pattern) => !pattern.startsWith("!"));
    const exclude = [
        "**/node_modules/**",
        ...packages.flatMap((p) => (p.startsWith("!") ? [p.slice(1)] : [])),
    ];
    const matched = yield* Effect.forEach(include, (pattern) =>
        fs.glob(`${pattern.replace(/\/$/, "")}/package.json`, { root, exclude })
    ).pipe(Effect.mapError(failure(`Couldn't find the packages ${file} lists.`)));
    return ["package.json", ...matched.flat()].map((match) => path.join(root, match));
});

/** The comment's rows for the pnpm workspace's packages named `names`, in order. */
export const readApplications = Effect.fnUntraced(function* (names: ReadonlyArray<string>) {
    if (names.length === 0) return [];
    const fs = yield* FileSystem.FileSystem;
    const root = yield* LocalRepository.useSync(({ workTree }) => workTree).pipe(
        Effect.flatMap(
            Option.match({ onNone: failure("The repository has no checkout."), onSome: Effect.succeed })
        )
    );
    const packages = yield* Effect.forEach(yield* workspacePackageFiles(root), (file) =>
        fs
            .readFileString(file)
            .pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(PackageJson)),
                Effect.mapError(failure(`Couldn't read ${file}.`))
            )
    );
    return yield* Effect.forEach(names, (name) => {
        const found = packages.find((pkg) => pkg.name === name);
        return found
            ? Effect.succeed(application({ ...found, name }))
            : Effect.fail(
                  new PreviewCommentError({ message: `No package in the workspace is named ${name}.` })
              );
    });
});
