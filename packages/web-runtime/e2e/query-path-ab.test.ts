import { writeFile } from "node:fs/promises";
import { expect, test } from "vite-plus/test";
import { browserFixture } from "./browserFixture.js";

const fixture = browserFixture();

test("matched visible read and speculative delivery over one ready IndexedDB parent", async () => {
    const context = await fixture.newContext();
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
        await page.goto(`${fixture.origin}e2e/query-path-tab.html?scope=${crypto.randomUUID()}`);
        await page.waitForFunction(() => Boolean(document.getElementById("result")?.textContent), null, {
            timeout: 90_000,
        });
        const result = JSON.parse((await page.locator("#result").textContent())!) as {
            error?: unknown;
            assertions?: Record<string, boolean>;
        };
        await writeFile("/tmp/party-query-path-ab.json", JSON.stringify(result, null, 2));
        expect(errors).toEqual([]);
        expect(result.error).toBeUndefined();
        expect(result.assertions).toEqual({
            matchedInitialUnion: true,
            matchedEditedUnion: true,
            acceptedUnexecuted: true,
            speculativeBaselinePreserved: true,
        });
        console.log("Matched query-path measurements: /tmp/party-query-path-ab.json");
    } finally {
        await context.close();
    }
}, 120_000);
