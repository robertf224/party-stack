import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer } from "vite";
import { expect, test } from "vite-plus/test";

test("fragment components read native includes directly and detach without dependent-query errors", async () => {
    const server = await createServer({
        root: fileURLToPath(new URL("../", import.meta.url)),
        cacheDir: "node_modules/.vite/fragments.browser.test",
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
            if (message.type() === "error") errors.push(message.text());
            if (message.type() === "warning" && message.text().includes("Join requires an index"))
                errors.push(message.text());
        });
        await page.goto(`${server.resolvedUrls!.local[0]}e2e/fragments.html`);
        await expect.poll(() => page.getByTestId("title").textContent(), { timeout: 10_000 }).toBe("One");
        const renders = () =>
            page.evaluate(() => (Reflect.get(window, "fragmentFixture") as { renders(): number }).renders());
        const initial = await renders();
        await page.getByRole("button", { name: "Body", exact: true }).click();
        expect(await renders()).toBe(initial);
        await page.getByRole("button", { name: "Title", exact: true }).click();
        await expect.poll(() => page.getByTestId("title").textContent()).toBe("Updated");
        // Rebind arguments without changing the object or remounting the list.
        await page.getByRole("button", { name: "Arguments", exact: true }).click();
        await expect.poll(() => page.getByTestId("title").textContent()).toBe("Prefix: Updated");
        await page.getByRole("button", { name: "Arguments", exact: true }).click();
        await expect.poll(() => page.getByTestId("title").textContent()).toBe("Updated");
        await page.getByRole("button", { name: "Toggle", exact: true }).click();
        expect(await page.getByTestId("title").count()).toBe(0);
        await page.getByRole("button", { name: "Toggle", exact: true }).click();
        await expect.poll(() => page.getByTestId("title").textContent()).toBe("Updated");
        // Replace the parent query while its native fragment facades have mounted
        // subscribers. A fresh root must never inherit a retired include's data.
        for (let index = 0; index < 20; index++) {
            await page.getByRole("button", { name: "Switch", exact: true }).click();
            await expect
                .poll(() => page.getByTestId("title").textContent())
                .toBe(index % 2 === 0 ? "Two" : "Updated");
        }
        expect(errors).toEqual([]);
    } finally {
        await browser.close();
        await server.close();
    }
}, 30_000);
