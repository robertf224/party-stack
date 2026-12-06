import { defineEffectLibraryConfig } from "@party-stack/build-config/effect";
export default defineEffectLibraryConfig({
    pack: {
        entry: [
            "src/**/*.{ts,tsx}",
            "!src/**/*.d.ts",
            "!src/**/*.test.{ts,tsx}",
            "!src/**/*.bench.{ts,tsx}",
            // The stale-coverage oracle's shared scenarios and runner are test-only.
            "!src/staleCoverage/**",
        ],
    },
});
