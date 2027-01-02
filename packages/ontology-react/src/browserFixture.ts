import { fileURLToPath } from "node:url";
import { chromium, type Browser } from "playwright";
import { createServer, type PluginOption, type ViteDevServer } from "vite";
import { afterAll, beforeAll } from "vite-plus/test";

/** Reuse the build and browser for one suite. Each page gets a fresh browser context. */
export function browserFixture(name: string, plugins: PluginOption[] = []) {
    let server: ViteDevServer;
    let browser: Browser;
    beforeAll(async () => {
        server = await createServer({
            root: fileURLToPath(new URL("../", import.meta.url)),
            configFile: false,
            cacheDir: `node_modules/.vite/${name}.browser.test`,
            // Workspace builds running alongside the tests must not reload the page.
            server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
            logLevel: "error",
            plugins,
        });
        await server.listen();
        browser = await chromium.launch();
    }, 30_000);
    afterAll(async () => {
        try {
            await browser?.close();
        } finally {
            await server?.close();
        }
    });
    return {
        get origin() {
            return server.resolvedUrls!.local[0]!;
        },
        newPage: () => browser.newPage(),
    };
}
