// Load the source here so this package can bootstrap its own build.
import { defineLibraryConfig } from "./src/index.ts";

export default defineLibraryConfig({
    // pnpm doesn't link a package's own bin into it, so run the check from lib, which installation builds.
    run: { tasks: { check: { command: "vp check && node lib/checkPackage.js" } } },
});
