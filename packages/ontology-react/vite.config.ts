import { defineLibraryConfig } from "@party-stack/build-config";

export default defineLibraryConfig({
    pack: {
        entry: [
            "src/**/*.{ts,tsx}",
            "!src/**/*.d.ts",
            "!src/**/*.test.{ts,tsx}",
            "!src/**/*.bench.{ts,tsx}",
            "!src/browserFixture.ts",
        ],
    },
});
