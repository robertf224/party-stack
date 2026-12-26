import { defineLibraryConfig } from "@party-stack/build-config";

// Preserve literal require calls for Metro. Bootstrap installs the worker's
// refresh globals before React Native is first evaluated.
// CommonJS files end in .cjs, so imports between them are rewritten; keepRelativeImports is for ESM.
export default defineLibraryConfig({
    pack: { format: "cjs", plugins: [], copy: "../../patches/setup-patches.mjs" },
});
