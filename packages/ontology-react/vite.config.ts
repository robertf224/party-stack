import { defineLibraryConfig } from "@party-stack/build-config";

export default defineLibraryConfig({
    // Each browser suite starts a Vite server and Chromium process. Leave
    // room for concurrent workspace builds and animation frames in Playwright.
    test: { maxWorkers: 2 },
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
