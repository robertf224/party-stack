// Load the source here so this package can bootstrap its own build.
import { defineLibraryConfig } from "./src/index.ts";
import { withEffect } from "./src/mixins/effect.ts";

export default defineLibraryConfig(
    withEffect({
        // pnpm doesn't link a package's own bin into it, so run the check from lib, which installation builds.
        run: { tasks: { check: { command: "vp check && node lib/checkPackage.js" } } },
    })
);
