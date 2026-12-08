import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import {
    affectsNativePackages,
    nativeBuildPlan,
    ReleaseError,
    requireRust,
    runnerFor,
    rustupMissing,
} from "./release.js";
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

    it("runs Cargo only through napi-packages, which checks that Rust is installed", () => {
        // vp resolves every program in a command up front, so naming cargo here would fail first.
        for (const tasks of [defineRustCrateConfig().run?.tasks, defineNapiConfig().run?.tasks]) {
            for (const task of Object.values(tasks ?? {})) {
                assert.notMatch((task as { command: string }).command, /(^|&& )cargo /);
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

describe("runnerFor", () => {
    it.effect("cross-compiles each target from x64 Linux, and rejects targets without a way", () =>
        Effect.gen(function* () {
            assert.deepStrictEqual(yield* runnerFor("x86_64-unknown-linux-gnu"), {
                host: "ubuntu-latest",
                native: true,
                cross: "napi",
            });
            assert.deepStrictEqual(yield* runnerFor("aarch64-unknown-linux-gnu"), {
                host: "ubuntu-latest",
                native: false,
                cross: "napi",
            });
            assert.deepStrictEqual(yield* runnerFor("aarch64-apple-darwin"), {
                host: "ubuntu-latest",
                native: false,
                cross: "zig",
            });
            assert.deepStrictEqual(yield* runnerFor("x86_64-pc-windows-msvc"), {
                host: "ubuntu-latest",
                native: false,
                cross: "xwin",
            });
            assert.isTrue(Exit.isFailure(yield* Effect.exit(runnerFor("riscv64gc-unknown-linux-gnu"))));
        })
    );
});

describe("affectsNativePackages", () => {
    const directories = ["packages/gitoxide/", "packages/rust-build-config/"];

    it("counts Rust, Cargo, the native workflow, and napi package changes", () => {
        for (const file of [
            "packages/other-crate/src/lib.rs",
            "packages/other-crate/Cargo.toml",
            "Cargo.toml",
            "Cargo.lock",
            "rust-toolchain.toml",
            ".github/workflows/native.yml",
            "packages/gitoxide/package.json",
            "packages/rust-build-config/src/cli.ts",
        ]) {
            assert.isTrue(affectsNativePackages([file], directories), file);
        }
    });

    it("ignores packages that only use a binary, other workflows, and names that share a prefix", () => {
        assert.isFalse(
            affectsNativePackages(
                [
                    "packages/effect-git/src/LocalGit.ts",
                    ".github/workflows/ci.yml",
                    "packages/gitoxide-extras/src/index.ts",
                    "README.md",
                ],
                directories
            )
        );
    });
});

describe("nativeBuildPlan", () => {
    const packages = ["gitoxide", "other"];

    it("builds and tests everything when the binaries changed, as on a pull request or main", () => {
        assert.deepStrictEqual(nativeBuildPlan({ packages, releasing: [], changed: true }), {
            building: packages,
            test: true,
            release: false,
        });
    });

    it("builds only what's being released when nothing changed, without testing", () => {
        assert.deepStrictEqual(nativeBuildPlan({ packages, releasing: ["other"], changed: false }), {
            building: ["other"],
            test: false,
            release: true,
        });
        assert.deepStrictEqual(nativeBuildPlan({ packages, releasing: [], changed: false }), {
            building: [],
            test: false,
            release: false,
        });
    });

    it("still releases when a change also rebuilds everything", () => {
        assert.isTrue(nativeBuildPlan({ packages, releasing: ["gitoxide"], changed: true }).release);
    });
});
