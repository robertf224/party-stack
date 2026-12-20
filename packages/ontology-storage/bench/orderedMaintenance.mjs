// node bench/orderedMaintenance.mjs [rows = 100000] [trials = 5]
// Time only the maintained index and the production of ordered deltas.
// Verify every resulting position against a recomputation outside timings.
import { strictEqual, ok } from "node:assert/strict";
import { field } from "../lib/model.js";
import { orderedChanges } from "../lib/query/orderedChanges.js";

const [n = 100_000, trials = 5] = process.argv.slice(2).map(Number);
ok(Number.isSafeInteger(n) && n >= 1000 && Number.isSafeInteger(trials) && trials > 0);
const row = (key, rank) => ({ key, value: { rank } });
const original = Array.from({ length: n }, (_, i) => row(i, i));
const query = { orderBy: [{ field: field("rank") }] };
for (const edits of [1, Math.floor(n / 100), Math.floor(n / 10), Math.floor(n / 4), Math.floor(n / 2), n]) {
    const times = [];
    for (let run = 0; run <= trials; run++) {
        const plan = orderedChanges(query, (r) => r.value.rank);
        plan.start(original);
        const next = original.slice();
        const batch = Array.from({ length: edits }, (_, i) => {
            const key = Math.floor((i * n) / edits);
            return (next[key] = row(key, (((n - key) * 9973 + run) % n) + 0.5));
        });
        const before = performance.now();
        const delta = plan.update(batch, []);
        const elapsed = performance.now() - before;
        if (run) times.push(elapsed);
        strictEqual(delta.rows.length, edits);
        const predecessor = new Map(delta.rows.map((r) => [r.key, r.after]));
        const result = plan.snapshot();
        next.sort((a, b) => a.value.rank - b.value.rank || a.key - b.key);
        let prev = null;
        next.forEach(({ key }, i) => {
            strictEqual(result.rows[i].key, key);
            if (predecessor.has(key)) strictEqual(predecessor.get(key), prev);
            prev = key;
        });
    }
    console.log(
        JSON.stringify({ n, edits, trials, ms: times.sort((a, b) => a - b)[Math.floor(trials / 2)] })
    );
}
