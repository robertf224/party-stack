import { defineLibraryConfig } from "@party-stack/build-config";
import { withEffect } from "@party-stack/build-config/mixins/effect";

// Config dependencies cannot have runtime dependencies. Bundle the Effect CLI;
// pnpm itself consumes the separate, unchanged patch files during installation.
export default defineLibraryConfig(
    withEffect({
        pack: {
            entry: ["src/cli.ts"],
            unbundle: false,
            dts: false,
            // A bundled CLI resolves its own imports; keepRelativeImports is for unbundled libraries.
            plugins: [],
            deps: { alwaysBundle: [/.*/], neverBundle: [/^node:/] },
        },
        run: {
            tasks: {
                "verify-distribution": {
                    command: "node scripts/verify-distribution.mjs",
                    dependsOn: ["build"],
                    cache: false,
                },
            },
        },
    })
);
