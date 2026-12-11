/**
 * Renders the tracker's documents in a real browser against the fixed scenario, and checks what is
 * on screen against counts computed straight from the scenario's objects. Set SCREENSHOT_DIR to
 * keep screenshots of each screen.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { trackerScenario } from "@party-stack/ontology-ui-demo";
import { chromium } from "playwright";
import { createServer } from "vite";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import type { Issue } from "@party-stack/ontology-ui-demo";
import type { Browser, Page } from "playwright";
import type { ViteDevServer } from "vite";

const issues = trackerScenario().ontologies[""]!.objects.Issue as readonly Issue[];
const open = (issue: Issue) => ["backlog", "todo", "in_progress", "in_review"].includes(issue.status ?? "");
const format = (n: number) => n.toLocaleString("en-US");
const shots = process.env.SCREENSHOT_DIR;
if (shots) mkdirSync(shots, { recursive: true });

let server: ViteDevServer | undefined;
let browser: Browser;
let base: string;
beforeAll(async () => {
    if (process.env.APP_URL) base = process.env.APP_URL;
    else {
        server = await createServer({
            root: fileURLToPath(new URL("../", import.meta.url)),
            server: { host: "127.0.0.1", port: 0 },
            logLevel: "error",
        });
        await server.listen();
        base = server.resolvedUrls!.local[0]!;
    }
    browser = await chromium.launch();
}, 120_000);
afterAll(async () => {
    await browser?.close();
    await server?.close();
});

const openApp = async (query = "") => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${base}${query}`);
    await page.waitForFunction(() => Reflect.get(globalThis, "ontologyUiReady"), null, { timeout: 90_000 });
    // The scenario and its live queries run in a worker unless the page asks for `?inline`.
    const ready = await page.evaluate(
        () => Reflect.get(globalThis, "ontologyUiReady") as { worker: boolean }
    );
    expect(ready.worker).toBe(!query.includes("inline"));
    return { page, errors };
};
const shoot = async (page: Page, name: string) => {
    if (!shots) return;
    // Wait for live queries to settle, so the screenshot shows data rather than loading states.
    await expect.poll(() => page.locator(".ou-loading").count(), { timeout: 30_000 }).toBe(0);
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(shots, `${name}.png`) });
};
/** Live data arrives asynchronously; give it time on slow machines. */
const poll = <T>(read: () => Promise<T> | T) => expect.poll(read, { timeout: 30_000, interval: 100 });
const visible = (page: Page) => page.locator(".ou-screen:not([hidden])");

test("the dashboard's aggregates match the scenario", async () => {
    const { page, errors } = await openApp();
    const stat = (label: string) =>
        visible(page).locator(".ou-stat", { hasText: label }).locator(".ou-stat-value");
    await poll(() => stat("Open issues").textContent()).toBe(format(issues.filter(open).length));
    await poll(() => stat("In progress").textContent()).toBe(
        format(issues.filter((i) => i.status === "in_progress").length)
    );
    await poll(() => stat("Urgent and open").textContent()).toBe(
        format(issues.filter((i) => open(i) && i.priority === 1).length)
    );
    const done = visible(page).locator(".ou-bar", { hasText: "Done" }).first().locator(".ou-bar-value");
    await poll(() => done.textContent()).toBe(format(issues.filter((i) => i.status === "done").length));
    await shoot(page, "web-dashboard");
    expect(errors).toEqual([]);
    await page.close();
});

test("the issue list pages, filters, navigates and runs actions", async () => {
    const { page, errors } = await openApp("?screen=issues");
    const screen = visible(page);
    const count = screen.locator(".ou-text-caption", { hasText: " issues" });
    await poll(() => count.textContent()).toBe(`${issues.filter(open).length} issues`);
    await shoot(page, "web-issues");

    // Scrolling near the end of the first page raises its limit.
    const list = screen.locator(".ou-list").first();
    const height = () =>
        list.locator(".ou-list-inner").evaluate((node) => node.getBoundingClientRect().height);
    expect(await height()).toBe(60 * 60);
    await list.evaluate((node) => node.scrollTo(0, node.scrollHeight));
    await poll(height).toBeGreaterThan(60 * 60);

    // Search is an input whose value the host owns; the bound state changes as typing pauses.
    // While the new results load, the previous rows stay: the list never empties.
    await screen.evaluate((node) => {
        Reflect.set(window, "listEmptied", false);
        new MutationObserver(() => {
            if (!node.querySelector(".ou-item")) Reflect.set(window, "listEmptied", true);
        }).observe(node, { childList: true, subtree: true });
    });
    await screen.getByPlaceholder("Search titles").fill("date picker");
    const matching = issues.filter((i) => open(i) && i.title!.toLowerCase().includes("date picker")).length;
    expect(matching).toBeGreaterThan(0);
    await poll(() => count.textContent()).toBe(`${matching} issues`);
    expect(await page.evaluate(() => Reflect.get(window, "listEmptied"))).toBe(false);

    // A row opens its issue, with a transition keyed by the issue's identity.
    const row = screen.locator(".ou-item").first();
    const title = await row.locator(".ou-item-title").textContent();
    await row.click();
    await poll(() => visible(page).locator(".ou-hero-title").textContent()).toBe(title);
    await shoot(page, "web-issue");

    // Durable local state: favorite it, then find it on the dashboard.
    await visible(page).getByRole("button", { name: "☆ Favorite" }).click();
    await poll(() => visible(page).getByRole("button", { name: "★ Favorited" }).count()).toBe(1);
    // An action through the replica: the status badge follows.
    await visible(page).getByRole("button", { name: "Mark done" }).click();
    await poll(() => visible(page).locator(".ou-badge").first().textContent()).toBe("Done");
    await page.getByRole("button", { name: "Dashboard" }).click();
    await poll(() => visible(page).locator(".ou-item-title").first().textContent()).toBe(title);
    expect(errors).toEqual([]);
    await page.close();
});

test("an action form creates an issue", async () => {
    const { page, errors } = await openApp("?screen=issues");
    const screen = visible(page);
    const count = screen.locator(".ou-text-caption", { hasText: " issues" });
    const before = issues.filter(open).length;
    await poll(() => count.textContent()).toBe(`${before} issues`);
    await screen.getByRole("button", { name: "New issue" }).click();
    const sheet = page.getByRole("dialog", { name: "New issue" });
    await sheet.getByLabel("Title").fill("Write the ontology UI format spec");
    await sheet.getByLabel("Project").selectOption({ label: "Comet" });
    await sheet.getByLabel("Priority").selectOption({ label: "High" });
    await page.waitForTimeout(400);
    await shoot(page, "web-new-issue");
    await sheet.getByRole("button", { name: "Create issue" }).click();
    await poll(() => page.getByRole("dialog").count()).toBe(0);
    await poll(() => count.textContent()).toBe(`${before + 1} issues`);
    expect(errors).toEqual([]);
    await page.close();
});

test("detail screens render related lists and grouped stats", async () => {
    for (const [query, name] of [
        ["?screen=projects", "web-projects"],
        ["?screen=project&projectId=project-brz", "web-project"],
        ["?screen=people", "web-people"],
        ["?screen=person&personId=person-1", "web-person"],
    ] as const) {
        const { page, errors } = await openApp(query);
        await poll(() => visible(page).locator(".ou-item, .ou-bar").count()).toBeGreaterThan(0);
        await page.waitForTimeout(500);
        await shoot(page, name);
        expect(errors).toEqual([]);
        await page.close();
    }
    const brz = issues.filter((i) => i.projectId === "project-brz");
    const { page } = await openApp("?screen=project&projectId=project-brz");
    const stat = (label: string) =>
        visible(page).locator(".ou-stat", { hasText: label }).locator(".ou-stat-value");
    await poll(() => stat("Open").first().textContent()).toBe(format(brz.filter(open).length));
    await page.close();
});

test("a missing issue shows its screen's NotFound branch, not an empty issue", async () => {
    const { page, errors } = await openApp("?screen=issue&issueId=NOPE-1");
    await poll(() => visible(page).getByText("This issue was deleted").count()).toBe(1);
    expect(await visible(page).locator(".ou-hero-title").count()).toBe(0);
    expect(errors).toEqual([]);
    await page.close();
});
