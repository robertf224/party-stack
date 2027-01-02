import { test } from "vite-plus/test";
import { iterations, measure, sizes, warmupIterations } from "./contracts/layoutBench.js";

for (const count of sizes) {
    test(`index layouts / ${count} local rows`, async ({ bench }) => {
        await measure(count, async (name, run) => {
            await bench(name, run).run({ iterations, time: 300, warmupTime: 100, warmupIterations });
        });
    }, 900_000);
}
