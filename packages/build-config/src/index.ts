import { defineConfig } from "vite-plus";
import { keepRelativeImports } from "./keepRelativeImports.js";
import type { ViteUserConfig } from "vite-plus";

type RunConfig = NonNullable<ViteUserConfig["run"]>;
type TaskDefinition = NonNullable<RunConfig["tasks"]>[string];
type TaskOptions = Exclude<TaskDefinition, string | string[]>;

/** Tests live beside the code they test, in src/ or in scripts/. */
const testInclude = ["src/**/*.test.{ts,tsx}", "scripts/**/*.test.{ts,tsx}"];

/**
 * Vite reads the workspace lockfile to key its dependency cache, so Vite+ records it as an input
 * of every Vite-based task, and a dependency change anywhere in the workspace reran every test.
 * Vite+ already tracks each dependency file a task loads, so the lockfile adds nothing.
 */
const workspaceLockfile = { pattern: "!node_modules/.pnpm/lock.yaml", base: "workspace" } as const;

/** Tests run Vite, which reads the workspace lockfile. */
const testTask = {
    command: "vp test",
    dependsOn: ["build"],
    cache: { input: [{ auto: true }, workspaceLockfile] },
} satisfies TaskOptions;

/** Override individual task options without repeating their command or prerequisites. */
export type LibraryConfig = Omit<ViteUserConfig, "run"> & {
    run?: Omit<RunConfig, "tasks"> & {
        tasks?: Record<string, string | string[] | Partial<TaskOptions>>;
    };
};

/**
 * Configure an ESM library. Package overrides replace arrays and merge the
 * pack, test, and individual task options with these defaults.
 */
export function defineLibraryConfig(config: LibraryConfig = {}): ViteUserConfig {
    const base = defineConfig({
        resolve: { tsconfigPaths: true },
        run: {
            tasks: {
                check: {
                    // party-stack-package-check checks package.json, such as that it declares sideEffects.
                    command: "vp check && party-stack-package-check",
                    // Track root files without making generated directory entries inputs.
                    // Still needed in Vite+ 1.2: https://github.com/voidzero-dev/vite-task/issues/504
                    cache: { input: [{ auto: true }, "!.", "*.{json,jsonc,ts,mts,js,mjs}"] },
                    dependsOn: [{ task: "build", from: ["dependencies", "devDependencies"] }],
                },
                build: {
                    command: "vp pack",
                    // Generated outputs and package directory listings must not invalidate their own build.
                    cache: { input: [{ auto: true }, "!.", "*.{json,jsonc,ts,mts,js,mjs}", "!lib/**"] },
                    dependsOn: ["check", { task: "build", from: ["dependencies", "devDependencies"] }],
                },
                test: testTask,
            },
        },
        pack: {
            entry: [
                "src/**/*.{ts,tsx}",
                "!src/**/*.d.ts",
                "!src/**/*.test.{ts,tsx}",
                "!src/**/*.bench.{ts,tsx}",
            ],
            outDir: "lib",
            root: "src",
            target: "es2022",
            unbundle: true,
            fixedExtension: false,
            // Emit imports between modules as written, as tsc does, so namespace exports tree-shake.
            plugins: [keepRelativeImports()],
            deps: { neverBundle: true },
        },
        test: { include: testInclude, passWithNoTests: true },
    });
    return composeConfig(base, config);
}

export type AppConfig = LibraryConfig;

/** Configure app tasks while leaving framework plugins with the caller. */
export function defineAppConfig(config: AppConfig = {}): ViteUserConfig {
    return composeConfig(
        defineConfig({
            resolve: { tsconfigPaths: true },
            run: {
                tasks: {
                    check: {
                        command: "vp check",
                        // As for libraries: package directory listings must not invalidate checks.
                        cache: { input: [{ auto: true }, "!.", "*.{json,jsonc,ts,mts,js,mjs}"] },
                        dependsOn: [{ task: "build", from: ["dependencies", "devDependencies"] }],
                    },
                    build: {
                        command: "vp build",
                        cache: {
                            input: [
                                { auto: true },
                                "!.",
                                "*.{json,jsonc,ts,mts,js,mjs}",
                                "!dist",
                                "!dist/**",
                                workspaceLockfile,
                            ],
                        },
                        dependsOn: ["check", { task: "build", from: ["dependencies", "devDependencies"] }],
                    },
                    test: testTask,
                    dev: {
                        command: "vp dev",
                        dependsOn: [{ task: "build", from: ["dependencies", "devDependencies"] }],
                        cache: false,
                    },
                },
            },
            // Preserve Vite 7 browser support after the Vite 8 default target change.
            build: { target: ["chrome107", "edge107", "firefox104", "safari16"] },
            test: { include: testInclude, passWithNoTests: true },
        }),
        config
    );
}

function composeConfig(base: ViteUserConfig, config: LibraryConfig): ViteUserConfig {
    const tasks = { ...base.run?.tasks };
    for (const [name, override] of Object.entries(config.run?.tasks ?? {})) {
        const original = tasks[name];
        if (typeof override === "string" || Array.isArray(override)) {
            tasks[name] = override;
        } else {
            const inherited = typeof original === "object" && !Array.isArray(original) ? original : undefined;
            const command = override.command ?? inherited?.command;
            if (command === undefined) {
                throw new Error(`Task "${name}" needs a command because it has no preset default.`);
            }
            tasks[name] = { ...inherited, ...override, command };
        }
    }
    // Vite+ injects its Vitest integrations here; caller plugins must not replace them.
    return defineConfig({
        ...base,
        ...config,
        resolve: { ...base.resolve, ...config.resolve },
        ...(base.pack || config.pack
            ? {
                  pack: Array.isArray(config.pack)
                      ? config.pack
                      : { ...(Array.isArray(base.pack) ? {} : base.pack), ...config.pack },
              }
            : {}),
        ...(base.build || config.build ? { build: { ...base.build, ...config.build } } : {}),
        test: { ...base.test, ...config.test },
        run: { ...base.run, ...config.run, tasks },
    });
}
