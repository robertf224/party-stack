import { env } from "node:process";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";

// Start the app with vp run @party-stack/issue-tracker#dev and pass its printed worktree URL.
const url = env.ISSUE_TRACKER_TEST_URL;
let browser: Browser;
beforeAll(async () => {
    if (url) browser = await chromium.launch();
});
afterAll(async () => {
    await browser?.close();
});

test.skipIf(!url)(
    "issue stats are grouped queries the server answers, refreshed after a new issue",
    async () => {
        const context = await browser.newContext({ ignoreHTTPSErrors: true });
        try {
            const page = await context.newPage();
            await page.goto(url!);
            await page.getByRole("heading", { name: "Connect profile" }).waitFor();
            await page.getByRole("button", { name: "Connect", exact: true }).click();
            const totals = page.getByTestId("issue-stats-totals");
            await totals.waitFor();
            const issues = async () => Number(/(\d+) issues/.exec(await totals.innerText())?.[1]);
            const before = await issues();
            expect(before).toBeGreaterThanOrEqual(0);
            await page.getByRole("button", { name: "New issue", exact: true }).click();
            const form = page.getByRole("dialog", { name: "Create issue", exact: true });
            await form.getByLabel("Title", { exact: true }).fill(`Stats ${crypto.randomUUID().slice(0, 8)}`);
            await form.getByRole("button", { name: "Create issue", exact: true }).click();
            // One-shot queries read the server: refresh until the confirmed issue is counted.
            await expect
                .poll(
                    async () => {
                        await page.getByRole("button", { name: "Refresh issue stats" }).click();
                        return issues();
                    },
                    { timeout: 20_000 }
                )
                .toBe(before + 1);
            await expect.poll(() => page.getByTestId("issue-stats-status").innerText()).toContain("Open");
        } finally {
            await context.close();
        }
    }
);
