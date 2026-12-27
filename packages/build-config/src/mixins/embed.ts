import { build } from "vite-plus";
import type { ViteUserConfig } from "vite-plus";

/** Compile a runtime bridge into one standalone ESM string at build time.
 * Test imports and packed libraries must see identical, dependency-free code. */
export function embedModule(
    config: ViteUserConfig,
    options: { entry: string; source: string; name: string }
): ViteUserConfig {
    const { entry, source, name } = options;
    if (!/^[a-zA-Z_$][\w$]*$/.test(name)) throw new TypeError("Expected an exported identifier.");
    const plugin = {
        name: "party-stack:embed:" + name,
        async load(id: string) {
            if (!id.endsWith("/" + source)) return;
            const bundle = await build({
                configFile: false,
                logLevel: "error",
                build: {
                    write: false,
                    target: "es2022",
                    minify: true,
                    lib: { entry, formats: ["es"] },
                },
            });
            const result = Array.isArray(bundle) ? bundle[0] : bundle;
            const chunk =
                result && "output" in result && result.output.length === 1 ? result.output[0] : undefined;
            if (!chunk || chunk.type !== "chunk" || chunk.imports.length || chunk.dynamicImports.length)
                throw new Error(`Expected one self-contained module for ${entry}.`);
            return `export const ${name} = ${JSON.stringify(chunk.code)};`;
        },
    };
    const pack = config.pack;
    if (!pack || Array.isArray(pack)) throw new TypeError("Expected one library pack configuration.");
    return {
        ...config,
        plugins: [config.plugins, plugin],
        pack: { ...pack, plugins: [pack.plugins, plugin] },
    };
}
