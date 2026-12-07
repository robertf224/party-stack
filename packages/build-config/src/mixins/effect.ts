import { recommended } from "@effect/tsgo/oxlint-presets";
import { mergeConfig } from "vite-plus";
import type { LibraryConfig } from "../index.js";

/**
 * Mix Effect's type-aware lint rules and its Vitest integration into a package's config.
 * Wrap the config given to a preset: `defineLibraryConfig(withEffect({...}))`,
 * `defineAppConfig(withEffect({...}))`, or a framework preset's own `defineAppConfig`,
 * whose extra options pass through unchanged.
 */
// Intersecting with C, not constraining C, accepts a config of only framework options:
// those share no property with LibraryConfig, which TypeScript rejects as a weak type.
export function withEffect<C extends object>(config: C & LibraryConfig): C & LibraryConfig;
export function withEffect(): LibraryConfig;
export function withEffect(config: LibraryConfig = {}): LibraryConfig {
    return {
        ...config,
        test: mergeConfig(
            {
                alias: [{ find: /^vitest$/, replacement: "vite-plus/test" }],
                server: { deps: { inline: ["@effect/vitest"] } },
            },
            config.test ?? {}
        ),
        lint: {
            ...config.lint,
            extends: [recommended, ...(config.lint?.extends ?? [])],
            rules: {
                "vitest/no-standalone-expect": [
                    "warn",
                    {
                        additionalTestBlockFunctions: [
                            "it.effect",
                            "it.effect.prop",
                            "it.live",
                            "it.live.prop",
                        ],
                    },
                ],
                ...config.lint?.rules,
            },
        },
    };
}
