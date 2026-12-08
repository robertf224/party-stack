import { parseTriple } from "@napi-rs/cli";
import { Effect, FileSystem, Path, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { NpmError } from "./Errors.js";

export const Manifest = Schema.Struct({
    name: Schema.optional(Schema.String),
    version: Schema.optional(Schema.String),
    private: Schema.optional(Schema.Boolean),
    license: Schema.optional(Schema.String),
    repository: Schema.optional(Schema.Unknown),
    napi: Schema.optional(
        Schema.Struct({
            packageName: Schema.optional(Schema.String),
            targets: Schema.optional(Schema.Array(Schema.String)),
        })
    ),
});
export type Manifest = typeof Manifest.Type;

/** A package that is published to npm. */
export interface Package {
    readonly name: string;
    readonly version: string;
    readonly license: string | undefined;
    readonly repository: unknown;
    /** For a napi-rs platform package, the package that depends on it. */
    readonly platformOf: string | undefined;
}

/**
 * The packages these manifests publish: every one that isn't private, and for a napi-rs package,
 * one package per target, named as napi-rs names them, such as `@scope/name-darwin-arm64`.
 */
export const publishedPackages = (manifests: ReadonlyArray<Manifest>): Array<Package> =>
    manifests.flatMap((manifest) => {
        const { name, version } = manifest;
        if (manifest.private === true || name === undefined || version === undefined) return [];
        const own: Package = {
            name,
            version,
            license: manifest.license,
            repository: manifest.repository,
            platformOf: undefined,
        };
        const platforms = (manifest.napi?.targets ?? []).map((target): Package => ({
            ...own,
            name: `${manifest.napi?.packageName ?? name}-${parseTriple(target).platformArchABI}`,
            platformOf: name,
        }));
        return [own, ...platforms];
    });

/** The workspace root: the nearest directory with pnpm-workspace.yaml. */
export const workspaceRoot = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    let directory = process.cwd();
    while (!(yield* fs.exists(path.join(directory, "pnpm-workspace.yaml")))) {
        const parent = path.dirname(directory);
        if (parent === directory)
            return yield* new NpmError({ message: "No pnpm-workspace.yaml above this directory" });
        directory = parent;
    }
    return directory;
});

/** The manifest of every package in the pnpm workspace. */
export const workspaceManifests = Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* workspaceRoot;
    const listing = yield* spawner
        .string(ChildProcess.make("pnpm", ["ls", "--recursive", "--depth", "-1", "--json"], { cwd: root }))
        .pipe(Effect.mapError((error) => new NpmError({ message: `pnpm ls: ${error.message}` })));
    const projects = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Array(Schema.Struct({ path: Schema.String })))
    )(listing);
    return yield* Effect.forEach(projects, (project) =>
        fs
            .readFileString(path.join(project.path, "package.json"))
            .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))))
    );
});
