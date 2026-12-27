import { build } from "esbuild";

/** Package a browser entry (including the web app SDK) and any imported CSS
 * into one HTML document. Only run this on trusted build inputs. */
export async function bundleWebApp(options: {
    readonly entry: string;
    /** Optional document template. Scripts run after its body. */
    readonly html?: string;
    readonly minify?: boolean;
}) {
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
    const styles = outputFiles.find((file) => file.path.endsWith(".css"))?.text;
    if (!script) throw new Error("Expected an app script.");
    const markup = (styles ? "<style>" + styles + "</style>" : "") + "<script>" + script + "</script>";
    const html = options.html ?? '<main id="root"></main>';
    const end = html.toLowerCase().lastIndexOf("</body>");
    return end < 0 ? html + markup : html.slice(0, end) + markup + html.slice(end);
}
