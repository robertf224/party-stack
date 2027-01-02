import { build } from "esbuild";
import { insert, packageWebApp } from "./archive.js";

interface BuildOptions {
    readonly entry: string;
    /** Optional document template. Scripts run after its body. */
    readonly html?: string;
    readonly minify?: boolean;
    readonly styles?: string;
}

/** Bundle trusted source at build time. The ZIP separates independent files
 * for distribution. The default is a single, directly embeddable document. */
export function bundleWebApp(
    options: BuildOptions & { readonly format: "zip" }
): Promise<ReturnType<typeof packageWebApp>>;
export function bundleWebApp(options: BuildOptions & { readonly format?: "html" }): Promise<string>;
export async function bundleWebApp(
    options: BuildOptions & { readonly format?: "html" | "zip" }
): Promise<string | ReturnType<typeof packageWebApp>> {
    const { outputFiles } = await build({
        entryPoints: [options.entry],
        platform: "browser",
        format: "iife",
        target: "es2023",
        bundle: true,
        outfile: "app.js",
        write: false,
        minify: options.minify ?? true,
        legalComments: "inline",
        supported: { "inline-script": true, "inline-style": true },
        define: { "process.env.NODE_ENV": '"production"' },
        loader: { ".png": "dataurl", ".svg": "dataurl", ".woff2": "dataurl" },
    });
    const script = outputFiles.find((file) => file.path.endsWith(".js"))?.text;
    const styles = [options.styles, outputFiles.find((file) => file.path.endsWith(".css"))?.text]
        .filter(Boolean)
        .join("\n");
    if (!script) throw new Error("Expected an app script.");
    const html = options.html ?? '<main id="root"></main>';
    if (options.format === "zip") return packageWebApp({ html, styles: styles || undefined, script });
    return insert(html, (styles ? "<style>" + styles + "</style>" : "") + "<script>" + script + "</script>");
}
