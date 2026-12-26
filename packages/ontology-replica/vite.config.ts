import { defineLibraryConfig } from "@party-stack/build-config";
import { withEffect } from "@party-stack/build-config/mixins/effect";
export default defineLibraryConfig(
    withEffect({
        pack: {
            entry: [
                "src/**/*.{ts,tsx}",
                "!src/**/*.d.ts",
                "!src/**/*.test.{ts,tsx}",
                "!src/**/*.bench.{ts,tsx}",
                // The stale-coverage oracle's shared scenarios and runner are test-only.
                "!src/staleCoverage/**",
                "!src/queryOracle.ts",
            ],
        },
    })
);
