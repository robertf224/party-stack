// Compare real Tables on independent browser profiles. Intercept the synthetic
// origin in-process so no development server or user browser state is needed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { build } from "vite-plus";

const mode = process.argv[2] ?? "disk";
if (!["disk", "private", "upgrade"].includes(mode)) throw new Error("Expected disk, private or upgrade.");
const result = await build({
    configFile: false,
    logLevel: "error",
    build: {
        write: false,
        lib: { entry: "src/contracts/layoutBench.ts", name: "LayoutBench", formats: ["iife"] },
    },
});
const code = (Array.isArray(result) ? result[0] : result).output[0].code;
const folder = await mkdtemp(join(tmpdir(), "party-index-layout-"));
try {
    const browser = mode === "private" ? await chromium.launch() : undefined;
    try {
        const context = browser
            ? await browser.newContext()
            : await chromium.launchPersistentContext(folder, { headless: true });
        try {
            await context.route("**/*", (route) =>
                route.fulfill({ contentType: "text/html", body: "<!doctype html>" })
            );
            const page = await context.newPage();
            page.on("console", (line) => console.log(line.text()));
            await page.goto("https://layout.test/");
            await page.addScriptTag({ content: code });
            await page.evaluate(async (profile) => {
                console.log(JSON.stringify({ profile, agent: navigator.userAgent }));
                const { measure, measureUpgrade, sizes, iterations, warmupIterations } =
                    globalThis.LayoutBench;
                if (profile === "upgrade") {
                    for (const count of sizes) await measureUpgrade(count);
                    return;
                }
                for (const count of sizes)
                    await measure(count, async (_name, run) => {
                        for (let i = 0; i < warmupIterations + iterations; i++) await run();
                    });
            }, mode);
        } finally {
            await context.close();
        }
    } finally {
        await browser?.close();
    }
} finally {
    await rm(folder, { force: true, recursive: true });
}
