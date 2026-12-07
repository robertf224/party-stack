import { defineEffectLibraryConfig } from "@party-stack/build-config/effect";

export default defineEffectLibraryConfig({
    pack: {
        // The conformance suite and its harness are test code.
        entry: ["src/**/*.ts", "!src/**/*.test.ts", "!src/testing/**"],
    },
});
