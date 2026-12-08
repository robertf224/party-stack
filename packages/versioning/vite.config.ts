import { defineLibraryConfig } from "@party-stack/build-config";
import { withEffect } from "@party-stack/build-config/mixins/effect";

export default defineLibraryConfig(
    withEffect({
        // Tests build real repositories with git, whose processes start slowly on Windows runners.
        test: { testTimeout: 30_000 },
    })
);
