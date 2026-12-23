// After building the package, node scripts/correlations.mjs [rows] [iterations] [nested|exists]
// One child changes per revision. Both paths include producing the nested
// result, without transport, persistence, or drawing it. Compare every result
// to a fresh, normally optimized execution outside the timing interval.
import { ok, strictEqual } from "node:assert/strict";
import { executeQuery } from "@party-stack/ontology-backend/query";
import { queryMaterializer } from "@party-stack/ontology-backend/query";
import { Type } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { Effect } from "effect";
import { correlatedQuery } from "../lib/correlatedQuery.js";
import { QueryInput } from "../lib/queryInput.js";

const [size = 100000, trials = 5] = process.argv.slice(2).map(Number);
ok(Number.isSafeInteger(size) && size >= 100 && Number.isSafeInteger(trials) && trials >= 1);
const mode = process.argv[4] ?? "nested";
ok(mode === "exists" || mode === "nested");
const membership = mode === "exists";
const ir = {
    types: [],
    functions: [],
    actionTypes: [],
    linkTypes: [
        {
            source: { objectType: "Task", name: "tasks", displayName: "Tasks" },
            target: { objectType: "Project", name: "project", displayName: "Project" },
            foreignKey: "owner",
            cardinality: "many",
        },
    ],
    objectTypes: ["Project", "Task"].map((name) => ({
        name,
        displayName: name,
        pluralDisplayName: name + "s",
        primaryKey: "id",
        properties: ["id", "label", ...(name === "Task" ? ["owner"] : [])].map((name) => ({
            name,
            displayName: name,
            type: Type.string({}),
        })),
    })),
};
const fields = (binding) => ["id", "label"].map((name) => q.selectField(name, q.field(binding, name)));
const document = membership
    ? {
          select: [
              q.sub("projects", {
                  from: { binding: "p", source: { objectType: "Project" } },
                  where: q.exists({
                      from: { binding: "t", source: q.related(q.local("p"), "tasks") },
                      select: [],
                  }),
                  select: fields("p"),
                  orderBy: [{ expression: q.field("p", "id"), direction: "asc" }],
                  page: { limit: 50 },
              }),
          ],
      }
    : {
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
    value: {
        id: "t" + i,
        label: "Task " + i,
        owner: "p" + (membership && i ? 1 + ((i - 1) % (parents.length - 1)) : i % parents.length),
    },
}));
let scans = 0;
const load = (name, scan) => {
    scans++;
    return evaluateQuery(name === "Task" ? tasks : parents, scan);
};
const reader = { ir, loadSubset: (name, scan) => Effect.sync(() => load(name, scan)) };
const plan = await Effect.runPromise(correlatedQuery({ ir, context: {} }, document, { readFrom: "local" }));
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
    return {
        snapshot: output.read(),
        changed: (roots.projects?.rows.length ?? 0) + (roots.projects?.removed.length ?? 0),
    };
});
const median = (xs) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const incremental = [],
    fresh = [];
const start = performance.now();
await Effect.runPromise(update(0));
const initialMs = performance.now() - start;
strictEqual(scans, 2);
for (let revision = 1; revision <= trials + 1; revision++) {
    // Project 0 has exactly one witness. Move it between that project
    // and an already-active one so the page must replace its first or last row.
    const i = membership ? 0 : (revision * 9973) % size;
    const old = tasks[i];
    const row = (tasks[i] = {
        key: old.key,
        value: {
            ...old.value,
            label: "Edited " + revision,
            ...(membership ? { owner: revision % 2 ? "p1" : "p0" } : {}),
        },
    });
    scans = 0;
    const before = performance.now();
    const delta = await Effect.runPromise(update(revision, row));
    const middle = performance.now();
    strictEqual(scans, 0);
    strictEqual(delta.changed, membership ? 2 : 1);
    const oracle = await Effect.runPromise(executeQuery(document, { reader }));
    const after = performance.now();
    if (!membership) strictEqual(scans, 2);
    ok(q.equalValues(delta.snapshot, oracle.value));
    if (revision > 1) {
        incremental.push(middle - before);
        fresh.push(after - middle);
    }
}
console.log(
    JSON.stringify({
        mode,
        size,
        trials,
        initialMs,
        parents: parents.length,
        incrementalMs: median(incremental),
        snapshotMs: median(fresh),
    })
);
