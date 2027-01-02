import babel from "@rolldown/plugin-babel";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import { expect, test } from "vite-plus/test";
import { browserFixture } from "./browserFixture.js";

const browser = browserFixture("readiness", [react(), babel({ presets: [reactCompilerPreset()] })]);

type Fixture = {
    records: { id: string; fallback?: number; commit?: number }[];
    active(): number;
    close(): Promise<void>;
};

test.each(["cold", "cold&strict", "preload", "preload&strict"])(
    "native detail queries release old demand, preserve focus and reuse ready data (%s)",
    async (mode) => {
        const page = await browser.newPage();
        try {
            const errors: string[] = [];
            page.on("pageerror", (error) => errors.push(error.message));
            await page.goto(`${browser.origin}e2e/ready-latency.html?${mode}`);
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
            await page.close();
        }
    },
    30_000
);
