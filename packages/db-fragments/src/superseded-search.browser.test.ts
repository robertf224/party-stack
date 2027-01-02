import { fileURLToPath } from "node:url";
import babel from "@rolldown/plugin-babel";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import { chromium } from "playwright";
import { createServer } from "vite";
import { expect, test } from "vite-plus/test";

test("a search replaced before it loads is released at once, cancelling its load", async () => {
    const server = await createServer({
        root: fileURLToPath(new URL("../", import.meta.url)),
        cacheDir: "node_modules/.vite/superseded-search.browser.test",
        server: { host: "127.0.0.1", port: 0 },
        logLevel: "error",
        plugins: [react(), babel({ presets: [reactCompilerPreset()] })],
    });
    const browser = await chromium.launch();
    try {
        await server.listen();
        const page = await browser.newPage();
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await page.goto(`${server.resolvedUrls!.local[0]}e2e/superseded-search.html`);
        const loads = (): Promise<{ group: string; aborted: boolean; unloaded: boolean }[]> =>
            page.evaluate(() => Reflect.get(window, "searchFixture").loads());
        await expect.poll(loads).toEqual([{ group: "a", aborted: false, unloaded: false }]);
        await page.evaluate(() => Reflect.get(window, "searchFixture").resolve("a"));
        await expect.poll(() => page.getByTestId("results").textContent()).toBe("a:1");

        // Typing "b", then "c" before "b" loads: "b" will never be shown, so its load stops
        // now, while "a" stays on screen and "c" keeps loading.
        await page.evaluate(() => Reflect.get(window, "searchFixture").type("b"));
        await expect.poll(async () => (await loads()).map((load) => load.group)).toEqual(["a", "b"]);
        await page.evaluate(() => Reflect.get(window, "searchFixture").type("c"));
        await expect.poll(loads, { timeout: 1_000 }).toEqual([
            { group: "a", aborted: false, unloaded: false },
            { group: "b", aborted: true, unloaded: true },
            { group: "c", aborted: false, unloaded: false },
        ]);
        expect(await page.getByTestId("results").textContent()).toBe("a:1");
        await page.evaluate(() => Reflect.get(window, "searchFixture").resolve("c"));
        await expect.poll(() => page.getByTestId("results").textContent()).toBe("c:1");
        await page.evaluate(() => Reflect.get(window, "searchFixture").close());
        expect(errors).toEqual([]);
    } finally {
        await browser.close();
        await server.close();
    }
}, 30_000);
