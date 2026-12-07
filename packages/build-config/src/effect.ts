import { recommended } from "@effect/tsgo/oxlint-presets";
import { mergeConfig, type ViteUserConfig } from "vite-plus";
import { defineAppConfig, defineLibraryConfig, type AppConfig, type LibraryConfig } from "./index.js";

/** Effect's type-aware lint rules and its Vitest integration, over a package's own config. */
const withEffect = <C extends LibraryConfig>(config: C): C => ({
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
                    additionalTestBlockFunctions: ["it.effect", "it.effect.prop", "it.live", "it.live.prop"],
                },
            ],
            ...config.lint?.rules,
        },
    },
});

/** Opt in to Effect's type-aware diagnostics without changing ordinary libraries. */
export function defineEffectLibraryConfig(config: LibraryConfig = {}): ViteUserConfig {
    return defineLibraryConfig(withEffect(config));
}

/** The app preset with Effect's type-aware diagnostics and Vitest integration. */
export function defineEffectAppConfig(config: AppConfig = {}): ViteUserConfig {
    return defineAppConfig(withEffect(config));
}
