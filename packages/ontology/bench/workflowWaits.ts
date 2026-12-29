import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { CurrentUser } from "@party-stack/ontology-backend/policy";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { activateModule, openModuleOutput } from "@party-stack/ontology-host/projection";
import { schema as s, implementation } from "@party-stack/ontology-spec";
import { and, eq } from "@party-stack/ontology-spec/query";
import { buildModule } from "@party-stack/ontology-storage/module";
/// <reference types="node" />
// node bench/workflowWaits.ts [runs=1000] [distinct gates=1]
// Measure activation and the work triggered by an unrelated edit, an
// invalidation with no match, and a real match separately.
import { workflowAction } from "@party-stack/ontology-subscriptions";
import { Platform, Runtime, type MakeAlarm } from "@party-stack/runtime";
import { Effect } from "effect";
import { makePlatform, type StatementStats } from "./harness.ts";

const [size = 1000, distinct = 1] = process.argv.slice(2).map(Number);
ok([size, distinct].every((n) => Number.isSafeInteger(n) && n > 0) && distinct <= size);
const stats: StatementStats = new Map();
let at: number | null = null;
const alarm: MakeAlarm = () =>
    Effect.succeed({
        guarantee: "while-running",
        get: Effect.sync(() => at),
        set: (time) =>
            Effect.sync(() => {
                at = time;
            }),
    });
const platform = makePlatform("sqlite", stats, alarm);
const ontology = s.ontology({
    id: "maintenance",
    objectTypes: {
        Gate: s.objectType({ primaryKey: "id", properties: { id: s.integer(), enabled: s.boolean() } }),
    },
    actionTypes: {
        wait: s.actionType({ parameters: { gate: s.integer() }, returnType: s.workflowRun() }),
    },
});
const release = buildModule(
    implementation({
        ontology,
        actions: {
            wait: {
                component: workflowAction,
                run: ({ parameters, query, waitFor }) => {
                    waitFor(
                        query
                            .from({ g: "Gate" })
                            .where(({ g }) => and(eq(g.id, parameters.gate), eq(g.enabled, true)))
                            .select(({ g }) => ({ id: g.id }))
                    );
                },
            },
        },
    })
);
const run = Effect.gen(function* () {
    const host = yield* Platform;
    const runtime = yield* host.acquire({ owner: "benchmark", namespace: "wait" });
    const { backend, outputs } = yield* activateModule(release, {
        installation: { deployment: "maintenance", node: "owner", instance: "bench" },
        history: { maxCommits: 0 },
    }).pipe(Effect.provideService(Runtime, runtime));
    const output = outputs.get("party-stack.workflow");
    ok(output);
    const activity = yield* openModuleOutput(outputs, output.surface, "a");
    const check = (expected: number) =>
        Effect.gen(function* () {
            const { rows } = yield* activity.backend.query(objectSubset("WorkflowRun"));
            equal(rows.length, size);
            equal(rows.filter((r) => r.value.status === "completed").length, expected);
            equal(rows.filter((r) => r.value.status === "waiting").length, size - expected);
        });
    yield* runtime.scheduler.start;
    const results: { label: string; wakes: number; statements: number; ms: number }[] = [];
    const drain = Effect.gen(function* () {
        let count = 0;
        while (at !== null && at <= Date.now()) {
            ok(++count <= size + 4);
            yield* runtime.scheduler.wake;
        }
        return count;
    });
    const measure = Effect.fnUntraced(function* <R, E, A>(label: string, work: Effect.Effect<A, E, R>) {
        stats.clear();
        const start = performance.now();
        yield* work;
        const wakes = yield* drain;
        const ms = Number((performance.now() - start).toFixed(2));
        const statements = Array.from(stats.values()).reduce((n, v) => n + v.count, 0);
        results.push({ label, wakes, statements, ms });
        if (process.env.BENCH_STATEMENTS) platform.printStatements(label);
    });
    const start = Effect.gen(function* () {
        for (let i = 0; i < size; i++)
            yield* backend
                .applyAction({ name: "wait", id: String(i), parameters: { gate: i % distinct } })
                .pipe(Effect.provideService(CurrentUser, "a"));
    });
    const change = (id: number, enabled: boolean) =>
        backend.storage.transaction((tx) => tx.put("Gate", { id, enabled }));
    yield* measure("start", start);
    yield* check(0);
    yield* measure("unrelated", change(-1, true));
    yield* check(0);
    yield* measure("closed", change(0, false));
    yield* check(0);
    yield* measure("opened", change(0, true));
    yield* check(Math.ceil(size / distinct));
    return { size, distinct, results };
});
try {
    console.log(
        JSON.stringify(
            await Effect.runPromise(
                Effect.scoped(run).pipe(Effect.provide(platform.layer), Effect.timeout("120 seconds"))
            )
        )
    );
    deepStrictEqual(platform.summary(), []);
} finally {
    platform.cleanup();
}
