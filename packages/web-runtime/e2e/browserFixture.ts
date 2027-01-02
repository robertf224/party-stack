import { fileURLToPath } from "node:url";
import { chromium, type Browser } from "playwright";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll } from "vite-plus/test";

export function browserFixture() {
    let server: ViteDevServer;
    let browser: Browser;
    beforeAll(async () => {
        // A workspace rebuild must not hot-reload a worker halfway through
        // a test and replace its in-memory authority under the same database.
        server = await createServer({
            root: fileURLToPath(new URL("../", import.meta.url)),
            server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
            logLevel: "error",
        });
        await server.listen();
        browser = await chromium.launch();
    });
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
        newContext: () => browser.newContext(),
    };
}
