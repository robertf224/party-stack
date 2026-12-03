import { defineLibraryConfig } from "@party-stack/build-config";

// Preserve literal require calls for Metro. Bootstrap installs the worker's
// refresh globals before React Native is first evaluated.
export default defineLibraryConfig({ pack: { format: "cjs" } });
