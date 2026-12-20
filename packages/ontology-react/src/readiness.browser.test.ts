import { fileURLToPath } from "node:url";
import babel from "@rolldown/plugin-babel";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import { chromium } from "playwright";
import { createServer } from "vite";
import { expect, test } from "vite-plus/test";

type Fixture = {
    records: { id: string; fallback?: number; commit?: number }[];
    active(): number;
    close(): Promise<void>;
};

test.each(["cold", "cold&strict", "preload", "preload&strict"])(
    "native detail queries release old demand, preserve focus and reuse ready data (%s)",
    async (mode) => {
        const server = await createServer({
            root: fileURLToPath(new URL("../", import.meta.url)),
            cacheDir: "node_modules/.vite/readiness.browser.test",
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
            await page.goto(`${server.resolvedUrls!.local[0]}e2e/ready-latency.html?${mode}`);
            for (let i = 0; i < 5; i++) {
                await page.getByRole("button", { name: "Select row" }).click();
                const title = page.getByRole("textbox", { name: "Item title" });
                await expect.poll(() => title.inputValue()).toBe(`Item ${i}`);
                expect(await title.evaluate((input) => input === document.activeElement)).toBe(true);
            }
            const records = await page.evaluate(() => (Reflect.get(window, "fixture") as Fixture).records);
            expect(records).toHaveLength(5);
            if (mode.includes("preload")) {
                expect(records.every((record) => record.fallback === undefined)).toBe(true);
            } else {
                expect(records.some((record) => record.fallback !== undefined)).toBe(true);
            }
            expect(records.every((record) => record.commit !== undefined)).toBe(true);
            const active = () => page.evaluate(() => (Reflect.get(window, "fixture") as Fixture).active());
            await expect.poll(active).toBe(1);
            await page.evaluate(() => (Reflect.get(window, "fixture") as Fixture).close());
            expect(await active()).toBe(0);
            expect(errors).toEqual([]);
        } finally {
            await browser.close();
            await server.close();
        }
    },
    30_000
);
