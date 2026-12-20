// After building the package, node scripts/correlations.mjs [rows] [iterations]
// One child changes per revision. Both paths include producing the nested
// result, without transport, persistence, or drawing it. Compare every result
// to a fresh, normally optimized execution outside the timing interval.
import { ok, strictEqual } from "node:assert/strict";
import { executeQuery } from "@party-stack/ontology-backend/query";
import { o } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { Effect } from "effect";
import { correlatedQuery } from "../lib/correlatedQuery.js";
import { queryMaterializer } from "../lib/queryChanges.js";
import { QueryInput } from "../lib/queryInput.js";

const [size = 100000, trials = 5] = process.argv.slice(2).map(Number);
ok(Number.isSafeInteger(size) && size >= 100 && Number.isSafeInteger(trials) && trials >= 1);
const ir = {
    types: [],
    functions: [],
    actionTypes: [],
    linkTypes: [],
    objectTypes: ["Project", "Task"].map((name) => ({
        name,
        displayName: name,
        pluralDisplayName: name + "s",
        primaryKey: "id",
        properties: ["id", "label", ...(name === "Task" ? ["owner"] : [])].map((name) => ({
            name,
            displayName: name,
            type: o.string({}),
        })),
    })),
};
const fields = (binding) => ["id", "label"].map((name) => q.selectField(name, q.field(binding, name)));
const document = {
    select: [
        q.sub(
            "projects",
            {
                from: { binding: "p", source: { objectType: "Project" } },
                select: [
                    ...fields("p"),
                    q.sub(
                        "tasks",
                        {
                            from: { binding: "t", source: { objectType: "Task" } },
                            where: q.eq(q.field("t", "owner"), q.field("p", "id")),
                            orderBy: [{ expression: q.field("t", "label"), direction: "asc" }],
                            select: fields("t"),
                        },
                        "many"
                    ),
                ],
            },
            "many"
        ),
    ],
};
const parents = Array.from({ length: 100 }, (_, i) => ({
    key: "p" + i,
    value: { id: "p" + i, label: "Project " + i },
}));
const tasks = Array.from({ length: size }, (_, i) => ({
    key: "t" + i,
    value: { id: "t" + i, label: "Task " + i, owner: "p" + (i % parents.length) },
}));
let scans = 0;
const load = (name, scan) => {
    scans++;
    return evaluateQuery(name === "Task" ? tasks : parents, scan);
};
const reader = { ir, loadSubset: (name, scan) => Effect.sync(() => load(name, scan)) };
const plan = await Effect.runPromise(correlatedQuery({ ir, context: {} }, document, {}));
ok(plan);
const output = queryMaterializer();
const inputs = new Map();
const update = Effect.fnUntraced(function* (revision, edited) {
    const commit = yield* plan(({ scan }) =>
        Effect.sync(() => {
            let input = inputs.get(scan);
            if (!input) {
                input = new QueryInput(scan.query);
                inputs.set(scan, input);
                input.apply({ revision, reset: true, rows: load(scan.objectType, scan.query), removed: [] });
            } else if (scan.objectType === "Task")
                input.apply({ revision, reset: false, rows: [edited], removed: [] });
            return input;
        })
    );
    const roots = commit();
    output.apply({ revision, reset: revision === 0, roots });
    for (const input of inputs.values()) input.before.clear();
    return { snapshot: output.read(), changed: roots.projects.rows.length };
});
const median = (xs) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const incremental = [],
    fresh = [];
const start = performance.now();
await Effect.runPromise(update(0));
const initialMs = performance.now() - start;
strictEqual(scans, 2);
for (let revision = 1; revision <= trials + 1; revision++) {
    const i = (revision * 9973) % size;
    const old = tasks[i];
    const row = (tasks[i] = { key: old.key, value: { ...old.value, label: "Edited " + revision } });
    scans = 0;
    const before = performance.now();
    const delta = await Effect.runPromise(update(revision, row));
    const middle = performance.now();
    strictEqual(scans, 0);
    strictEqual(delta.changed, 1);
    const oracle = await Effect.runPromise(executeQuery(document, { reader }));
    const after = performance.now();
    strictEqual(scans, 2);
    ok(q.equalValues(delta.snapshot, oracle.value));
    if (revision > 1) {
        incremental.push(middle - before);
        fresh.push(after - middle);
    }
}
console.log(
    JSON.stringify({
        size,
        trials,
        initialMs,
        parents: parents.length,
        incrementalMs: median(incremental),
        snapshotMs: median(fresh),
    })
);
