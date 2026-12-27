import { defineLibraryConfig } from "@party-stack/build-config";
import { withEffect } from "@party-stack/build-config/mixins/effect";
import { build } from "vite-plus";

// Compile the guest runtime once for the host. A 30-byte function should not
// carry its own copy of the SDK, Effect and Temporal in every release.
const guest = {
    name: "party-stack:guest",
    async load(id: string) {
        if (!id.endsWith("/src/guestSource.ts")) return;
        const bundle = await build({
            configFile: false,
            logLevel: "error",
            build: {
                write: false,
                target: "es2022",
                minify: true,
                lib: { entry: "src/guest.ts", formats: ["es"] },
            },
        });
        const result = Array.isArray(bundle) ? bundle[0] : bundle;
        if (!result || !("output" in result) || result.output.length !== 1)
            throw new Error("Expected a single guest module.");
        const [chunk] = result.output;
        if (!chunk || chunk.type !== "chunk" || chunk.imports.length || chunk.dynamicImports.length)
            throw new Error("Guest must be self-contained.");
        return "export const guestSource = " + JSON.stringify(chunk.code);
    },
};
const config = defineLibraryConfig(withEffect({ plugins: [guest] }));
if (config.pack && !Array.isArray(config.pack)) config.pack.plugins = [config.pack.plugins, guest];
export default config;
