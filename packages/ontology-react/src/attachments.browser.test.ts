import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer } from "vite";
import { expect, test } from "vite-plus/test";
import type { Page } from "playwright";

type Fixture = {
    state(): {
        reads: { aborted: boolean; source: { primaryKey: number } }[];
        revoked: string[];
        created: string[];
        fields: string[][];
    };
    resolve(index: number): void;
    reject(index: number): void;
};
async function withAttachments(run: (page: Page) => Promise<void>) {
    const server = await createServer({
        root: fileURLToPath(new URL("../", import.meta.url)),
        cacheDir: "node_modules/.vite/attachments.browser.test",
        server: { host: "127.0.0.1", port: 0 },
        logLevel: "error",
    });
    const browser = await chromium.launch();
    try {
        await server.listen();
        const page = await browser.newPage();
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        page.on("console", (message) => {
            if (message.text().includes("uncached promise")) errors.push(message.text());
        });
        await page.goto(`${server.resolvedUrls!.local[0]}e2e/attachments.html`);
        await run(page);
        expect(errors).toEqual([]);
    } finally {
        await browser.close();
        await server.close();
    }
}
const state = (page: Page) =>
    page.evaluate(() => (Reflect.get(window, "attachmentFixture") as Fixture).state());
const resolve = (page: Page, index: number) =>
    page.evaluate((index) => (Reflect.get(window, "attachmentFixture") as Fixture).resolve(index), index);

test("Suspense attachment hooks share reads through StrictMode and keep URLs until the view closes", async () => {
    await withAttachments(async (page) => {
        await expect.poll(async () => (await state(page)).reads.length).toBe(1);
        await expect.poll(() => page.getByTestId("pending-first").isVisible()).toBe(true);
        await resolve(page, 0);
        await expect.poll(() => page.getByTestId("url-first").textContent()).toMatch(/^blob:/);
        const url = await page.getByTestId("url-first").textContent();
        expect(await page.getByTestId("url-second").textContent()).toBe(url);
        expect(await page.getByTestId("metadata-first").textContent()).toBe("photo.png");
        expect((await state(page)).fields).toEqual([["name", "size"]]);
        expect((await state(page)).created).toEqual([url]);
        await page.getByRole("button", { name: "Second", exact: true }).click();
        expect((await state(page)).revoked).toEqual([]);
        await page.getByRole("button", { name: "Toggle", exact: true }).click();
        expect(await page.getByTestId("url-first").textContent()).toBe("");
        await page.getByRole("button", { name: "Toggle", exact: true }).click();
        expect(await page.getByTestId("url-first").textContent()).toBe(url);
        expect((await state(page)).reads).toHaveLength(1);
        await page.getByRole("button", { name: "Close view", exact: true }).click();
        await expect.poll(async () => (await state(page)).revoked).toEqual([url]);
        expect((await state(page)).reads[0]!.aborted).toBe(true);
    });
}, 30_000);

test("disabled Suspense hooks accept toggles while pending and owner disposal cleans late URLs", async () => {
    await withAttachments(async (page) => {
        await expect.poll(async () => (await state(page)).reads.length).toBe(1);
        await page.getByRole("button", { name: "Toggle", exact: true }).click();
        expect(await page.getByTestId("url-first").textContent()).toBe("");
        expect((await state(page)).reads).toHaveLength(1);
        await page.getByRole("button", { name: "Toggle", exact: true }).click();
        await page.getByRole("button", { name: "Close view", exact: true }).click();
        await expect.poll(async () => (await state(page)).reads[0]!.aborted).toBe(true);
        await resolve(page, 0);
        await expect.poll(async () => (await state(page)).revoked.length).toBe(1);
        expect((await state(page)).created).toEqual((await state(page)).revoked);
    });
}, 30_000);

test("initial attachment failures reach an error boundary; resetting the view makes a fresh request", async () => {
    await withAttachments(async (page) => {
        await expect.poll(async () => (await state(page)).reads.length).toBe(1);
        await page.evaluate(() => (Reflect.get(window, "attachmentFixture") as Fixture).reject(0));
        await expect.poll(() => page.getByTestId("error").textContent()).toBe("Unavailable");
        await page.getByRole("button", { name: "Second", exact: true }).click();
        expect((await state(page)).reads).toHaveLength(1);
        await page.getByRole("button", { name: "Reset view", exact: true }).click();
        await expect.poll(async () => (await state(page)).reads.length).toBe(2);
        await resolve(page, 1);
        await expect.poll(() => page.getByTestId("url-first").textContent()).toMatch(/^blob:/);
        await page.getByRole("button", { name: "Source", exact: true }).click();
        await expect.poll(async () => (await state(page)).reads.length).toBe(3);
        expect((await state(page)).reads[2]!.source.primaryKey).toBe(2);
        await resolve(page, 2);
        await expect.poll(() => page.getByTestId("url-first").textContent()).toMatch(/^blob:/);
        await page.getByRole("button", { name: "Close view", exact: true }).click();
        await expect.poll(async () => (await state(page)).revoked.length).toBe(2);
    });
}, 30_000);
