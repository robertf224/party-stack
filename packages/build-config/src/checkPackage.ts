#!/usr/bin/env node
/**
 * party-stack-package-check: checks the package.json in the current directory. The presets'
 * `check` task runs it.
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Schema } from "effect";
import { Command } from "effect/cli";

/** The values of package.json's `sideEffects` that bundlers read. */
const SideEffects = Schema.Union([Schema.Boolean, Schema.NonEmptyArray(Schema.String)]);

/**
 * The package.json fields the check reads. `sideEffects` is `Unknown` here so that a wrong value
 * is reported with the other problems rather than as a decoding failure.
 */
const Manifest = Schema.Struct({
    exports: Schema.optional(Schema.Unknown),
    main: Schema.optional(Schema.Unknown),
    module: Schema.optional(Schema.Unknown),
    sideEffects: Schema.optional(Schema.Unknown),
});

class PackageCheckError extends Schema.TaggedError<PackageCheckError>()("PackageCheckError", {
    message: Schema.String,
}) {}

/**
 * A package that can be imported declares `sideEffects`, so bundlers can drop the modules an app
 * imports but doesn't use: without it they must assume importing any module runs code. `false`
 * says no module does; a list names the files that do, such as CSS or a polyfill; `true` says the
 * package hasn't been checked.
 */
const sideEffectsProblems = (manifest: typeof Manifest.Type): Array<string> => {
    const importable =
        manifest.exports !== undefined || manifest.main !== undefined || manifest.module !== undefined;
    if (!importable) return [];
    if (manifest.sideEffects === undefined) {
        return [
            'Declare "sideEffects": false if importing its modules only defines exports, or list the files whose import runs code, such as CSS or a polyfill.',
        ];
    }
    if (!Schema.is(SideEffects)(manifest.sideEffects)) {
        return ['"sideEffects" must be true, false, or a list of file patterns.'];
    }
    return [];
};

const check = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const manifest = yield* fs
        .readFileString("package.json")
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))));
    const problems = sideEffectsProblems(manifest);
    if (problems.length > 0) {
        return yield* new PackageCheckError({
            message: problems.map((problem) => `package.json: ${problem}`).join("\n"),
        });
    }
});

Command.make("party-stack-package-check", {}, () => check).pipe(
    Command.withDescription("Check the package.json in the current directory"),
    Command.run({ version: "0.0.0" }),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain
);
