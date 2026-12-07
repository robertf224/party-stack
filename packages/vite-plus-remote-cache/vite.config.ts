import { defineLibraryConfig } from "@party-stack/build-config";
import { withEffect } from "@party-stack/build-config/mixins/effect";

export default defineLibraryConfig(
    withEffect({
        pack: {
            // The conformance suite and its harness are test code.
            entry: ["src/**/*.ts", "!src/**/*.test.ts", "!src/testing/**"],
        },
    })
);
