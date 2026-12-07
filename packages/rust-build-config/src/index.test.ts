import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { affectsNativePackages, runnerFor } from "./release.js";
import { defineNapiConfig, defineRustCrateConfig } from "./index.js";

describe("presets", () => {
    it("gives Rust crates check and test", () => {
        assert.deepStrictEqual(Object.keys(defineRustCrateConfig().run?.tasks ?? {}), ["check", "test"]);
    });

    it("gives napi packages their release tasks, and lets packages override them", () => {
        const tasks = defineNapiConfig({ run: { tasks: { test: "vp test" } } }).run?.tasks ?? {};
        assert.deepStrictEqual(Object.keys(tasks), [
            "check",
            "build",
            "build-target",
            "publish-platforms",
            "test",
        ]);
        assert.deepInclude(tasks["build-target"], { command: "napi-packages artifact" });
    });
});

describe("runnerFor", () => {
    it.effect("maps each target to a GitHub runner, and rejects targets without one", () =>
        Effect.gen(function* () {
            assert.deepStrictEqual(yield* runnerFor("aarch64-unknown-linux-gnu"), {
                host: "ubuntu-latest",
                native: false,
            });
            assert.deepStrictEqual(yield* runnerFor("aarch64-apple-darwin"), {
                host: "macos-latest",
                native: true,
            });
            assert.isTrue(Exit.isFailure(yield* Effect.exit(runnerFor("riscv64gc-unknown-linux-gnu"))));
        })
    );
});

describe("affectsNativePackages", () => {
    const directories = ["packages/gitoxide/", "packages/effect-git/"];

    it("counts Rust, Cargo, workflow, and native or dependent package changes", () => {
        for (const file of [
            "packages/other-crate/src/lib.rs",
            "packages/other-crate/Cargo.toml",
            "Cargo.toml",
            "Cargo.lock",
            "rust-toolchain.toml",
            ".github/workflows/native.yml",
            "packages/effect-git/src/LocalGit.ts",
            "packages/gitoxide/package.json",
        ]) {
            assert.isTrue(affectsNativePackages([file], directories), file);
        }
    });

    it("ignores packages that don't use a binary, including ones whose names share a prefix", () => {
        assert.isFalse(
            affectsNativePackages(
                ["packages/design-system/README.md", "packages/effect-git-extras/src/index.ts", "README.md"],
                directories
            )
        );
    });
});
