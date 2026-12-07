import { defineLibraryConfig } from "@party-stack/build-config";
import { withEffect } from "@party-stack/build-config/mixins/effect";

export default defineLibraryConfig(
    withEffect({
        // The tests build real repositories with the git CLI, which is slow on Windows runners.
        test: { testTimeout: 30_000 },
    })
);
