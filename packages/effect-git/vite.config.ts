import { defineLibraryConfig } from "@party-stack/build-config";
import { withEffect } from "@party-stack/build-config/mixins/effect";

export default defineLibraryConfig(
    withEffect({
        // The tests build real repositories with the git CLI, about ten processes per test.
        // Starting processes is slow on Windows runners, where single tests took up to 9s.
        test: { testTimeout: 30_000 },
    })
);
