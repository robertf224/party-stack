import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright";
import { createServer } from "vite";
import { expect, test } from "vite-plus/test";
import { taskSeed } from "../../scripts/taskSeed";
import type { Task } from "../ontology/generated/types";

const root = fileURLToPath(new URL("../../", import.meta.url));
const cards = (page: Page) =>
    page.locator(".kanban-column").evaluateAll((columns) =>
        columns.map((column) => ({
            label: column.querySelector(".kanban-column-head strong")?.textContent,
            count: Number(column.querySelector(".kanban-column-head span")?.textContent),
            tasks: Array.from(column.querySelectorAll(".task-card"), (card) => ({
                subject: card.querySelector(".task-card-title strong")?.textContent,
                priority: card.querySelector(".priority")?.textContent,
            })),
        }))
    );

test("the board, its edit dialog and the visible window match a replayable task scenario", async () => {
    const server = await createServer({
        configFile: false,
        envFile: false,
        publicDir: false,
        root,
        logLevel: "error",
        cacheDir: "node_modules/.vite/board-browser",
        server: { host: "127.0.0.1", port: 0, hmr: false },
        optimizeDeps: { entries: ["e2e/board.html"] },
        resolve: { alias: [{ find: /^\.\/salesforce$/, replacement: root + "e2e/fixture.ts" }] },
    });
    const browser = await chromium.launch().catch(async (error: unknown) => {
        await server.close();
        throw error;
    });
    try {
        await server.listen();
        const url = server.resolvedUrls!.local[0]!;
        const run = async (count: number, seed: number, width: number) => {
            const rows = taskSeed(count, seed);
            const page = await browser.newPage({
                viewport: { width, height: 820 },
                timezoneId: "UTC",
                locale: "en-US",
            });
            const errors: string[] = [];
            page.setDefaultTimeout(5000);
            page.on("console", (message) => {
                if (message.type() === "error") errors.push(message.text().slice(0, 300));
            });
            page.on("pageerror", (e) => errors.push(e.message));
            // Fail closed if the login module changes or asks for network access.
            await page.route("**/*", (route) =>
                route.request().url().startsWith(url) &&
                !route.request().url().includes("/src/app/salesforce")
                    ? route.continue()
                    : route.abort()
            );
            try {
                // Vite may still be compiling the module graph on a cold run.
                // Allow the existing board assertion to decide readiness.
                await page.goto(
                    url +
                        "e2e/board.html?" +
                        new URLSearchParams({ seed: String(seed), count: String(count) }),
                    { waitUntil: "commit" }
                );
                const tasks: Task[] = [...rows.rows("Task")].reverse();
                // Compute a fresh result without the planner, live query or UI implementation.
                const check = async () => {
                    const expected = [
                        "Not Started",
                        "In Progress",
                        "Completed",
                        "Waiting on someone else",
                        "Deferred",
                    ].map((label) => {
                        const items = tasks.slice(0, 50).filter((t) => t.Status === label);
                        return {
                            label,
                            count: items.length,
                            tasks: items.map((t) => ({ subject: t.Subject, priority: t.Priority })),
                        };
                    });
                    await expect
                        .poll(async () => (errors.length ? errors : await cards(page)), { timeout: 15000 })
                        .toEqual(expected);
                };
                await check();
                const task = tasks[0]!;
                const selected = page
                    .locator(".task-card")
                    .filter({ has: page.getByText(task.Subject!, { exact: true }) });
                await selected.getByRole("button", { name: "Edit" }).click();
                const dialog = page.getByRole("dialog");
                await dialog.waitFor();
                expect(await dialog.getByLabel("Priority").inputValue()).toBe(task.Priority);
                expect(await dialog.getByLabel("Status").inputValue()).toBe(task.Status);
                expect(await dialog.getByLabel("Subject").inputValue()).toBe(task.Subject);
                await dialog.getByLabel("Subject").fill("Unsaved draft");
                const entering = tasks.pop()!;
                tasks.unshift(entering);
                await page.evaluate(() => Reflect.get(window, "promote")(0));
                await check();
                expect(await dialog.getByLabel("Subject").inputValue()).toBe("Unsaved draft");
                await dialog.getByRole("button", { name: "Cancel" }).click();
                await dialog.waitFor({ state: "detached" });
                await selected.getByRole("button", { name: "Edit" }).click();
                expect(await dialog.getByLabel("Subject").inputValue()).toBe(task.Subject);
                await page.keyboard.press("Escape");
                await dialog.waitFor({ state: "detached" });
                await check();
                expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
                const result = await cards(page);
                await page.evaluate(() => Reflect.get(window, "finish")());
                expect(errors).toEqual([]);
                return result;
            } catch (cause) {
                throw new Error("Board replay " + JSON.stringify({ seed, count, width, errors }), { cause });
            } finally {
                await page.close();
            }
        };
        const first = await run(51, 42, 1280);
        expect(await run(51, 42, 375)).toEqual(first);
        await run(12, 5, 390);
        await run(1, 7, 320);
    } finally {
        await Promise.all([browser.close(), server.close()]);
    }
}, 90000);
