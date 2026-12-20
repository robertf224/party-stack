import { fileURLToPath } from "node:url";
import babel from "@rolldown/plugin-babel";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import { chromium, type Page } from "playwright";
import { createServer } from "vite";
import { expect, test } from "vite-plus/test";

interface Fixture {
    renders: Record<string, number>;
    rename(): void;
    state(): { loads: { group: string; aborted: boolean }[]; watches: number };
    resolve(group: string, n: number): void;
    type(group: string): void;
    show(display: boolean): void;
    unmount(): void;
    close(): Promise<void>;
}
const state = (p: Page) => p.evaluate(() => (Reflect.get(window, "fixture") as Fixture).state());
const groups = async (p: Page) => (await state(p)).loads.map((l) => l.group);
const enter = (p: Page, group: string) =>
    p.evaluate((group) => (Reflect.get(window, "fixture") as Fixture).type(group), group);
const resolve = (p: Page, group: string, n: number) =>
    p.evaluate(({ group, n }) => (Reflect.get(window, "fixture") as Fixture).resolve(group, n), { group, n });

test("native hooks share committed and suspending demand, supersede stale loads and release on unmount", async () => {
    const server = await createServer({
        root: fileURLToPath(new URL("../", import.meta.url)),
        cacheDir: "node_modules/.vite/native-queries.browser.test",
        server: { host: "127.0.0.1", port: 0 },
        logLevel: "error",
        plugins: [react(), babel({ presets: [reactCompilerPreset()] })],
    });
    const browser = await chromium.launch();
    try {
        await server.listen();
        const open = async (mode: string, run: (p: Page) => Promise<void>) => {
            const p = await browser.newPage();
            const errors: string[] = [];
            p.on("pageerror", (error) => errors.push(error.message));
            p.on("console", (msg) => {
                if (msg.type() === "error" && mode !== "denied") errors.push(msg.text().slice(0, 500));
            });
            try {
                await p.goto(server.resolvedUrls!.local[0] + "e2e/native-queries.html?" + mode);
                await expect
                    .poll(
                        async () =>
                            errors.length
                                ? errors
                                : await p.evaluate(() => Reflect.get(window, "fixture") !== undefined),
                        { timeout: 10000 }
                    )
                    .toBe(true);
                await expect.poll(() => groups(p)).toEqual(["a"]);
                await run(p);
                await p.evaluate(() => (Reflect.get(window, "fixture") as Fixture).unmount());
                await expect.poll(async () => (await state(p)).watches).toBe(0);
                expect(errors).toEqual([]);
                await p.evaluate(() => (Reflect.get(window, "fixture") as Fixture).close());
            } catch (cause) {
                if (errors.length) throw new Error(errors.join("\n"), { cause });
                throw cause;
            } finally {
                await p.close();
            }
        };
        await open("deferred", async (p) => {
            const results = () => p.getByTestId("results").allTextContents();
            await expect.poll(() => p.getByTestId("pending").count()).toBe(1);
            await resolve(p, "a", 1);
            await expect.poll(results).toEqual(["a:1:complete", "a:1:complete"]);
            await enter(p, "b");
            await expect.poll(() => groups(p)).toEqual(["a", "b"]);
            await enter(p, "c");
            await expect
                .poll(async () => (await state(p)).loads)
                .toEqual([
                    { group: "a", aborted: false },
                    { group: "b", aborted: true },
                    { group: "c", aborted: false },
                ]);
            expect(await results()).toEqual(["a:1:complete", "a:1:complete"]);
            await resolve(p, "c", 0);
            await expect.poll(results).toEqual(["c:0:complete", "c:0:complete"]);
            await expect.poll(async () => (await state(p)).watches).toBe(1);
            await p.evaluate(() => (Reflect.get(window, "fixture") as Fixture).show(false));
            await expect.poll(async () => (await state(p)).watches).toBe(0);
        });
        await open("fragments", async (p) => {
            await resolve(p, "a", 2);
            await expect.poll(async () => (await groups(p)).sort()).toEqual(["a", "a0", "a1"]);
            await resolve(p, "a0", 9);
            await resolve(p, "a1", 9);
            const children = (id: string) => p.getByTestId("more-" + id);
            await expect.poll(() => children("a0").textContent()).toBe("5:false");
            await expect.poll(() => children("a1").textContent()).toBe("5:false");
            const count = () => p.evaluate(() => (Reflect.get(window, "fixture") as Fixture).renders);
            const before = await count();
            await p.evaluate(() => (Reflect.get(window, "fixture") as Fixture).rename());
            await expect.poll(() => p.getByTestId("a0").textContent()).toBe("edited");
            const after = await count();
            expect(after).toEqual({ ...before, a0: before.a0! + 1 });
            expect(await groups(p)).toHaveLength(3);
            await children("a0").click();
            await expect.poll(() => children("a0").textContent()).toBe("5:true");
            await expect.poll(() => groups(p)).toHaveLength(4);
            expect((await groups(p)).at(-1)).toBe("a0");
            await resolve(p, "a0", 20);
            await expect.poll(() => children("a0").textContent()).toBe("25:false");
            expect(await children("a1").textContent()).toBe("5:false");
            expect((await count())["items-a1"]).toBe(before["items-a1"]);
            expect(await groups(p)).toHaveLength(4);
        });
        await open("passive", async (p) => {
            const results = () => p.getByTestId("passive").allTextContents();
            await expect.poll(results).toEqual(["a:0:local", "a:0:local"]);
            await resolve(p, "a", 2);
            await expect.poll(results).toEqual(["a:2:complete", "a:2:complete"]);
            expect(await groups(p)).toEqual(["a"]);
        });
        await open("abandoned", async (p) => {
            await p.evaluate(() => (Reflect.get(window, "fixture") as Fixture).unmount());
            await expect.poll(async () => (await state(p)).loads[0]?.aborted).toBe(true);
        });
        await open("denied", async (p) => {
            await resolve(p, "a", -1);
            await expect.poll(() => p.getByTestId("denied").count()).toBe(1);
        });
    } finally {
        await browser.close();
        await server.close();
    }
}, 45000);
