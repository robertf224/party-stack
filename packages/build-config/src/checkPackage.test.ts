import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, FileSystem, Path, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/** Runs the built check in a directory holding this package.json, for its exit code and output. */
const checkPackage = (manifest: unknown) =>
    Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const directory = yield* fs.makeTempDirectoryScoped();
        yield* fs.writeFileString(path.join(directory, "package.json"), JSON.stringify(manifest));
        const bin = path.resolve(import.meta.dirname, "../lib/checkPackage.js");
        const handle = yield* spawner.spawn(ChildProcess.make("node", [bin], { cwd: directory }));
        const [output, exitCode] = yield* Effect.all(
            [Stream.mkString(Stream.decodeText(handle.all)), handle.exitCode],
            { concurrency: "unbounded" }
        );
        return { passed: exitCode === ChildProcessSpawner.ExitCode(0), output };
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const exports = { ".": "./lib/index.js" };

describe("party-stack-package-check", () => {
    it.live("asks a package that can be imported to declare sideEffects", () =>
        Effect.gen(function* () {
            for (const manifest of [{ exports }, { main: "./index.js" }, { module: "./index.mjs" }]) {
                const { passed, output } = yield* checkPackage(manifest);
                assert.isFalse(passed, JSON.stringify(manifest));
                assert.include(output, 'Declare "sideEffects"');
            }
        })
    );

    it.live("accepts true, false, or a list of files", () =>
        Effect.gen(function* () {
            for (const sideEffects of [false, true, ["./lib/polyfill.js", "*.css"]]) {
                const { passed, output } = yield* checkPackage({ exports, sideEffects });
                assert.isTrue(passed, output);
            }
        })
    );

    it.live("rejects a value bundlers can't read", () =>
        Effect.gen(function* () {
            for (const sideEffects of [[], "false", [false]]) {
                const { passed, output } = yield* checkPackage({ exports, sideEffects });
                assert.isFalse(passed, JSON.stringify(sideEffects));
                assert.include(output, '"sideEffects" must be');
            }
        })
    );

    it.live("skips a package that can't be imported, such as an app", () =>
        Effect.gen(function* () {
            const { passed, output } = yield* checkPackage({ name: "app", private: true });
            assert.isTrue(passed, output);
        })
    );
});
