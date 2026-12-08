import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { crossCompilerFor, ReleaseError, requireRust, rustupMissing } from "./release.js";
import { defineNapiConfig, defineRustCrateConfig } from "./index.js";

describe("presets", () => {
    it("gives Rust crates check and test", () => {
        assert.deepStrictEqual(Object.keys(defineRustCrateConfig().run?.tasks ?? {}), ["check", "test"]);
    });

    it("gives napi packages their release tasks, and lets packages override them", () => {
        const tasks =
            defineNapiConfig({ run: { tasks: { test: "vp test" } } }, { buildTargetsInTest: false }).run
                ?.tasks ?? {};
        assert.deepStrictEqual(Object.keys(tasks), [
            "check",
            "build",
            "build-targets",
            "publish-platforms",
            "test",
        ]);
        assert.deepInclude(tasks["build-targets"], { command: "napi-packages artifacts" });
        assert.strictEqual(tasks.test, "vp test");
    });

    it("builds every release target before test in CI, keeping a package's own test", () => {
        const tasks = (config = {}) =>
            defineNapiConfig(config, { buildTargetsInTest: true }).run?.tasks ?? {};
        assert.deepStrictEqual(tasks().test, { command: [], dependsOn: ["build-targets"] });
        assert.deepStrictEqual(tasks({ run: { tasks: { test: "vp test" } } }).test, {
            command: "vp test",
            dependsOn: ["build-targets"],
        });
        assert.deepStrictEqual(
            tasks({ run: { tasks: { test: { command: "vp test", dependsOn: ["build"] } } } }).test,
            { command: "vp test", dependsOn: ["build", "build-targets"] }
        );
    });

    it("runs Cargo only through napi-packages, which checks that Rust is installed", () => {
        // vp resolves every program in a command up front, so naming cargo here would fail first.
        const napiTasks = defineNapiConfig({}, { buildTargetsInTest: true }).run?.tasks;
        for (const tasks of [defineRustCrateConfig().run?.tasks, napiTasks]) {
            for (const task of Object.values(tasks ?? {})) {
                const command = (task as { command: string | ReadonlyArray<string> }).command;
                assert.notMatch(String(command), /(^|&& )cargo /);
            }
        }
    });
});

describe("requireRust", () => {
    it.live("explains how to install Rust when cargo isn't on PATH", () =>
        Effect.gen(function* () {
            const exit = yield* Effect.exit(requireRust("cargo-that-is-not-installed"));
            assert.deepStrictEqual(exit, Exit.fail(new ReleaseError({ message: rustupMissing })));
        }).pipe(Effect.provide(NodeServices.layer))
    );
});

describe("crossCompilerFor", () => {
    it.effect("picks a cross-compiler for each target, and rejects targets without one", () =>
        Effect.gen(function* () {
            assert.strictEqual(yield* crossCompilerFor("x86_64-unknown-linux-gnu"), "napi");
            assert.strictEqual(yield* crossCompilerFor("aarch64-unknown-linux-gnu"), "napi");
            assert.strictEqual(yield* crossCompilerFor("aarch64-apple-darwin"), "zig");
            assert.strictEqual(yield* crossCompilerFor("x86_64-pc-windows-msvc"), "xwin");
            assert.isTrue(
                Exit.isFailure(yield* Effect.exit(crossCompilerFor("riscv64gc-unknown-linux-gnu")))
            );
        })
    );
});
