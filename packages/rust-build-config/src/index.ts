import { defineConfig, type ViteUserConfig } from "vite-plus";

type Tasks = NonNullable<NonNullable<ViteUserConfig["run"]>["tasks"]>;

const workspace = (pattern: string) => ({ pattern, base: "workspace" as const });

/** A crate's own sources plus the workspace files every crate builds with. Never Cargo's target/. */
const rustInputs = [
    "Cargo.toml",
    "build.rs",
    "src/**",
    "package.json",
    workspace("Cargo.toml"),
    workspace("Cargo.lock"),
    workspace("rust-toolchain.toml"),
];

const withTasks = (defaults: Tasks, config: ViteUserConfig): ViteUserConfig =>
    defineConfig({ ...config, run: { ...config.run, tasks: { ...defaults, ...config.run?.tasks } } });

// Cargo runs on the package in its directory, so no task needs the crate's name. Tasks run it
// through napi-packages, which first checks that Rust is installed and explains how to install it.
const check: Tasks[string] = {
    command: "vp check && napi-packages cargo-lint",
    cache: { input: [...rustInputs, "*.{json,ts}", "scripts/**"], output: [] },
};

/**
 * Tasks for a Rust crate that is also a workspace package: `check` formats and lints it, and
 * `test` runs its tests. List the crate in the root Cargo workspace too.
 */
export const defineRustCrateConfig = (config: ViteUserConfig = {}): ViteUserConfig =>
    withTasks(
        {
            check,
            test: {
                command: "napi-packages cargo-test",
                cache: { input: [...rustInputs, "tests/**"], output: [] },
                dependsOn: ["check"],
            },
        },
        config
    );

export interface NapiConfigOptions {
    /**
     * Whether the package's `test` builds every release target first. On by default in CI, so CI
     * builds the binaries, or restores them from the task cache, and a local `vp run test` doesn't
     * need the cross-compilers.
     */
    readonly buildTargetsInTest?: boolean | undefined;
}

/**
 * Tasks for an npm package built from a napi-rs crate, configured by package.json's `napi` field.
 *
 * - `build` builds the binding for this machine into lib/, with its JavaScript loader.
 * - `build-targets` cross-compiles every release target into dist/ from x64 Linux. It's cached on
 *   the crate's inputs, so it only builds when they change.
 * - `publish-platforms` publishes one npm package per platform from dist/ before Changesets publishes
 *   this one.
 */
export const defineNapiConfig = (
    config: ViteUserConfig = {},
    options: NapiConfigOptions = {}
): ViteUserConfig => {
    const defined = withTasks(
        {
            check,
            build: {
                command: "napi-packages build",
                cache: { input: rustInputs, output: ["lib/**"] },
                dependsOn: ["check"],
            },
            "build-targets": {
                command: "napi-packages artifacts",
                cache: { input: rustInputs, output: ["dist/**"] },
            },
            "publish-platforms": { command: "napi-packages publish", cache: false },
        },
        config
    );
    if (!(options.buildTargetsInTest ?? Boolean(process.env.CI))) return defined;
    const tasks = defined.run?.tasks ?? {};
    const test = tasks.test;
    const task =
        test === undefined
            ? { command: [] }
            : typeof test === "string" || Array.isArray(test)
              ? { command: test }
              : test;
    const dependsOn = [...(task.dependsOn ?? []), "build-targets"];
    return { ...defined, run: { ...defined.run, tasks: { ...tasks, test: { ...task, dependsOn } } } };
};
