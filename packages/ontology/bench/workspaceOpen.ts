import { parseArgs } from "node:util";
import {
    objectExecutor,
    aggregateRead,
    aggregateResult,
    makeOntologyBackend,
} from "@party-stack/ontology-backend";
import { compileObjectSubset, objectSubset } from "@party-stack/ontology-backend/subset";
/// <reference types="node" />
/**
 * Benchmark: open a workspace of a few thousand wide objects the way a mobile app does, then open
 * an edit form for one of them.
 *
 *   node packages/ontology/bench/workspaceOpen.ts [--rows 3000] [--properties 110] [--storage sqlite|memory]
 *     [--search car]
 *
 * The setup mirrors the app's:
 *
 * - a device replica over a snapshot backend (no change journal; a subset watch that stays quiet),
 *   on SQLite bridged like the Expo runtime (see `harness.ts`), served by an Ontology server;
 * - a UI view: a memory child of it through `localClient` and `makeOntologyView`;
 * - a status subscriber on the view's system ontology (`system.liveQuery`), as a sync
 *   indicator has (`--monitor` also follows the full diagnostic status, as devtools do);
 * - a native live query sorted by title, limit 100, plus a count over the whole type;
 * - an edit action whose parameters default to the edited object's properties, resolved once.
 *
 * It reports, per phase: wall time, thread stalls (a timer probe, as the app's), and Effect spans
 * aggregated by name. `--trace <file>` saves every span and mark in the app trace's shape,
 * `--sql-stats` times each SQLite statement shape, `--parents <span>` prints what each span of
 * that name ran under, and `--json <file>` saves the summary. Run with `node --cpu-prof` to find
 * hot spots.
 *
 * Packages are imported from their built `lib/`: rebuild a package after editing it.
 */
import { makeReplicaHost } from "@party-stack/ontology-host";
import { replicaResolver, makeOntologyServer } from "@party-stack/ontology-server";
import { Type, Expression, ObjectEdit } from "@party-stack/ontology-spec";
import { count, like, or, queryBuilder } from "@party-stack/ontology-spec/query";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect, Exit, Layer, Scope, Stream } from "effect";
import { Temporal } from "temporal-polyfill";
import { makePlatform, makeSpanRecorder, makeStallProbe, time } from "./harness.ts";
import type { LiveQuery } from "../src/live/OntologyReplica.js";
import type { StatementStats, Totals } from "./harness.ts";
import type { OntologyIR } from "@party-stack/ontology-spec";

// This package's own modules run from its build; checks run before it, so take their types from
// the sources and load the built modules by path.
const built = <A>(path: string) => import(new URL(`../lib/${path}`, import.meta.url).href) as Promise<A>;
const { makeOntologyView } =
    await built<typeof import("../src/live/OntologyReplica.js")>("live/OntologyReplica.js");
const { systemQuery } = await built<typeof import("../src/live/pins.js")>("live/pins.js");
const { localClient } = await built<typeof import("../src/local.js")>("local.js");

const { values: args } = parseArgs({
    options: {
        rows: { type: "string", default: "3000" },
        properties: { type: "string", default: "110" },
        storage: { type: "string", default: "sqlite" },
        // Simulated source round trip for each subset load, in ms.
        latency: { type: "string", default: "50" },
        // Also follow the view's and its parent's full diagnostic status, as devtools do.
        monitor: { type: "boolean", default: false },
        // Skip the status subscriber, to measure what it costs.
        "no-status": { type: "boolean", default: false },
        // What the source returns for an ordered, limited subset: only that `window`, or every
        // row its filter matches (`filter`), leaving the order and limit to the replica.
        source: { type: "string", default: "window" },
        // The workspace list: by `title`, or most `recent` first with the key as tie-break,
        // an order the collection can ask for as an exact prefix.
        list: { type: "string", default: "title" },
        // Skip the count of the whole type, which needs every row whatever the list loads.
        "no-count": { type: "boolean", default: false },
        settle: { type: "string", default: "1000" },
        spans: { type: "string", default: "30" },
        json: { type: "string" },
        trace: { type: "string" },
        "sql-stats": { type: "boolean", default: false },
        parents: { type: "string" },
        // After opening, search titles that start with this text, either case of its first
        // letter, as a search screen does: an OR of two LIKE prefixes, 101 rows by title.
        search: { type: "string" },
    },
});
const rowCount = Number(args.rows);
const propertyCount = Number(args.properties);
const storage = args.storage as "sqlite" | "memory";
const statementStats: StatementStats | undefined = args["sql-stats"] ? new Map() : undefined;

const recorder = makeSpanRecorder({ parents: args.parents, keep: args.trace !== undefined });
const probe = makeStallProbe((durationMs) => recorder.mark("javascript.stall", { durationMs }));
const platform = makePlatform(storage, statementStats);

// ---- Definition and data -----------------------------------------------------------------------
type PropertyDef = OntologyIR["objectTypes"][number]["properties"][number];
type ParameterDef = OntologyIR["actionTypes"][number]["parameters"][number];

/** A wide object type: mostly text, with numbers, flags, dates and timestamps, many optional. */
const properties: PropertyDef[] = [
    { name: "id", displayName: "ID", type: Type.string({}) },
    { name: "title", displayName: "Title", type: Type.string({}) },
    ...Array.from({ length: propertyCount - 2 }, (_, index): PropertyDef => {
        const name = `field${index}`;
        const kind = index % 10;
        const type =
            kind < 4
                ? Type.optional({ type: Type.string({}) })
                : kind < 6
                  ? Type.string({})
                  : kind === 6
                    ? Type.optional({ type: Type.double({}) })
                    : kind === 7
                      ? Type.optional({ type: Type.boolean({}) })
                      : kind === 8
                        ? Type.optional({ type: Type.timestamp({}) })
                        : Type.optional({ type: Type.date({}) });
        return { name, displayName: `Field ${index}`, type };
    }),
];
/** An edit form: the task, then one parameter per property, each defaulting to the task's value. */
const parameters: ParameterDef[] = [
    { name: "task", displayName: "Task", type: Type.objectReference({ objectType: "Task" }) },
    ...properties.slice(1).map((property): ParameterDef => ({
        name: property.name,
        displayName: property.displayName,
        type: property.type,
        defaultValue: Expression.getAt({
            source: Expression.lookup({ reference: Expression.inputReference({ name: "task" }) }),
            path: [property.name],
        }),
    })),
];
const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Task",
            displayName: "Task",
            pluralDisplayName: "Tasks",
            primaryKey: "id",
            properties,
        },
    ],
    actionTypes: [
        {
            name: "editTask",
            displayName: "Edit task",
            parameters,
            program: {
                kind: "atomic",
                edits: [
                    ObjectEdit.updateObject({
                        object: { name: "task" },
                        values: properties.slice(1).map((property) => ({
                            property: [property.name],
                            value: Expression.inputReference({ name: property.name }),
                        })),
                    }),
                ],
            },
        },
    ],
};

const words = ["asset", "batch", "carrier", "depot", "event", "fleet", "gauge", "harbor", "job", "kit"];
const text = (seed: number, length: number) =>
    Array.from({ length }, (_, index) => words[(seed * 7 + index * 3) % words.length]).join(" ");
const epoch = Temporal.Instant.from("2026-01-01T00:00:00Z");
const day = Temporal.PlainDate.from("2026-01-01");
const rows = Array.from({ length: rowCount }, (_, row) => {
    const id = `task-${String(row).padStart(6, "0")}`;
    const value: Record<string, unknown> = {
        id,
        // Titles are not in key order, so the sorted window is not the first rows loaded.
        title: `${text(row * 31, 3)} ${String((row * 7919) % rowCount).padStart(6, "0")}`,
    };
    for (const [index, property] of properties.slice(2).entries()) {
        const kind = index % 10;
        // A third of the optional values are unset, as sparse real rows are.
        if (property.type.kind === "optional" && (row + index) % 3 === 0) continue;
        value[property.name] =
            kind < 6
                ? text(row + index, 2 + (index % 5))
                : kind === 6
                  ? (row * 31 + index) / 7
                  : kind === 7
                    ? (row + index) % 2 === 0
                    : kind === 8
                      ? epoch.add({ seconds: row * 60 + index })
                      : day.add({ days: (row + index) % 365 });
    }
    return { key: id, value };
});

// What the source returned: loads, rows, and their size as JSON. The source here is in memory,
// so the transfer and decoding a real source's rows cost are not part of any time reported.
const counters = { loads: 0, loadedRows: 0, loadedBytes: 0 };
const rowBytes = new Map(
    rows.map((row) => [
        row.key,
        JSON.stringify(row.value, (_, value: unknown) =>
            value instanceof Temporal.Instant || value instanceof Temporal.PlainDate
                ? value.toString()
                : value
        ).length,
    ])
);
const latencyMs = Number(args.latency);
const backend = makeOntologyBackend({
    ir,
    name: "data",
    sourceId: "data",
    supportsIdempotency: true,
    executeFunction: () => Effect.void,
    // This benchmark's aggregate is the total number of tasks. Count at the
    // source so the first page need not transfer thousands of unrelated rows.

    execute: (document, settings) => {
        const grouped = aggregateRead(document);
        if (!grouped)
            return objectExecutor((request) =>
                Effect.gen(function* () {
                    const subset = yield* compileObjectSubset(ir, request);
                    yield* Effect.sleep(latencyMs);
                    // `filter`: as an adapter that sends its source only the filter.
                    const whole = args.source === "filter";
                    const selected = evaluateQuery(
                        rows,
                        whole ? { where: subset.query?.where } : (subset.query ?? {})
                    );
                    counters.loads++;
                    counters.loadedRows += selected.length;
                    for (const row of selected) counters.loadedBytes += rowBytes.get(String(row.key))!;
                    return {
                        complete: true,
                        rows: selected,
                        ...(whole
                            ? {
                                  fulfilledSubset: objectSubset(subset.objectType, {
                                      where: subset.query?.where,
                                  }),
                              }
                            : {}),
                    };
                }).pipe(Effect.withSpan("Bench.backend.scan"))
            )(document, settings);
        const request = grouped.query;
        return Effect.gen(function* () {
            const measure = request.measures[0];
            if (
                request.keys.length ||
                request.where ||
                request.measures.length !== 1 ||
                !measure ||
                measure.expression.kind !== "count" ||
                measure.expression.value.where ||
                measure.expression.value.expression
            )
                return yield* Effect.die("Unexpected benchmark aggregate");
            yield* Effect.sleep(latencyMs);
            const result = { [measure.name]: rows.length };
            counters.loads++;
            counters.loadedRows++;
            counters.loadedBytes += JSON.stringify(result).length;
            return { rows: [result], approximate: false, truncated: false };
        }).pipe(Effect.flatMap((result) => aggregateResult(grouped.query, result)));
    },
    // A healthy watch with nothing to report keeps coverage current, as a websocket feed does.
    watch: () => Effect.succeed(Stream.never),
    applyAction: (request) => Effect.succeed({ operationId: request.id, outcome: "committed" as const }),
});

// ---- Phases ------------------------------------------------------------------------------------
const report: Record<string, unknown> = {
    rows: rowCount,
    properties: propertyCount,
    storage,
    latencyMs,
    source: args.source,
    list: args.list,
    count: !args["no-count"],
};
const summarize = (taken: Map<string, Totals>, names: readonly string[]) =>
    Object.fromEntries(
        names.map((name) => {
            const totals = taken.get(name);
            return [
                name,
                totals
                    ? {
                          count: totals.count,
                          totalMs: Math.round(totals.totalMs),
                          maxMs: Math.round(totals.maxMs),
                      }
                    : undefined,
            ];
        })
    );
// Spans the report compares before and after a change.
const tracked = [
    "Replica.engineStatus",
    "Replica.status",
    "Replica.usage",
    "Replica.cacheUsage",
    "Replica.resolveParameters",
    "Replica.readCovered",
    "Replica.installSnapshot",
    "Replica.snapshot.write",
    "Delivery.prepare",
    "Delivery.capture",
    "Delivery.install",
    "Replica.delivery.applyRecords",
    "Replica.observe.read",
    "Ontology.collection.publish",
    "Ontology.collection.commit",
    "Replica.stateSyncWork",
    "Replica.demand",
    "sqlite",
];
/** Run one phase: time it, then let background work stop, and report both. */
const phase = async <A>(label: string, run: () => Promise<A>) => {
    probe.reset();
    Object.assign(counters, { loads: 0, loadedRows: 0, loadedBytes: 0 });
    recorder.mark(`${label}.start`);
    const startedAt = performance.now();
    const { value, ms } = await time(run);
    const finishedAt = performance.now();
    recorder.mark(`${label}.end`);
    const readySpans = recorder.snapshot();
    const readyStalls = probe.summary();
    const settledAfter = await recorder.settle(Number(args.settle));
    const afterSpans = recorder.snapshot();
    const all = new Map(readySpans);
    for (const [name, totals] of afterSpans) {
        const previous = all.get(name);
        all.set(
            name,
            previous
                ? {
                      count: previous.count + totals.count,
                      totalMs: previous.totalMs + totals.totalMs,
                      maxMs: Math.max(previous.maxMs, totals.maxMs),
                  }
                : totals
        );
    }
    console.log(`\n${label}: ${ms} ms, idle after ${ms + settledAfter} ms`);
    console.log(
        `  stalls >100ms: until done ${JSON.stringify(readyStalls)}; until idle ${JSON.stringify(probe.summary())}`
    );
    console.log(`  backend: ${JSON.stringify(counters)}`);
    recorder.print(`${label}, until done`, readySpans, Number(args.spans));
    if (afterSpans.size > 0)
        recorder.print(`${label}, after done until idle`, afterSpans, Number(args.spans));
    platform.printStatements(label);
    report[label] = {
        ms,
        // In `performance.now()` ms, with `endedAt` below, to cut a `--cpu-prof` profile to a phase.
        window: [startedAt, finishedAt],
        idleMs: ms + settledAfter,
        stalls: readyStalls,
        stallsUntilIdle: probe.summary(),
        backend: { ...counters },
        spans: summarize(all, tracked),
    };
    return value;
};

console.log(
    `${rowCount} rows of ${propertyCount} properties (${Math.round(
        JSON.stringify(rows.slice(0, 50), (_, value: unknown) =>
            value instanceof Temporal.Instant || value instanceof Temporal.PlainDate
                ? value.toString()
                : value
        ).length / 50
    )} bytes of JSON each), ${parameters.length} action parameters, storage ${storage}, source latency ${latencyMs} ms`
);

const scope = Effect.runSync(Scope.make());
const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
    Effect.runPromise(Scope.provide(effect, scope).pipe(Effect.withTracer(recorder.tracer)));

// Phase 1: the device replica's server, and the UI's memory view of it.
const view = await phase("open view", async () => {
    const server = await run(
        Effect.gen(function* () {
            const context = yield* Layer.build(platform.layer);
            const localReplicas = yield* makeReplicaHost({
                scope: "bench",
                resolve: {
                    host: {
                        definition: { kind: "static", ir },
                        backend,
                    },
                },
            }).pipe(Effect.provideContext(context));
            return yield* makeOntologyServer({
                enableRealtime: true,
                resolve: replicaResolver(localReplicas, { dangerouslyAllowInternalAccess: true }),
            });
        })
    );
    return run(
        Effect.gen(function* () {
            const client = yield* localClient(server, { ontology: "host" });
            return yield* makeOntologyView({ client, parent: { label: "Device" } }).pipe(
                Effect.provide(Platform.layer(MemoryRuntime.layer))
            );
        })
    );
});
const tasks = queryBuilder<{
    objectTypes: {
        Task: { primaryKey: "id"; properties: { id: string; title: string; field8?: typeof epoch } };
    };
    actionTypes: {};
    functions: {};
}>().from({ task: "Task" });
const stops: (() => void)[] = [];
const firstResult = <T>(handle: LiveQuery<T>) =>
    new Promise<T>((onData, onError) => stops.push(handle.subscribe({ onData, onError })));

// Phase 2: the sync indicator's status row (and, with --monitor, the diagnostic status streams).
let statusChanges = 0;
if (!args["no-status"])
    await phase("status subscriber", async () => {
        await new Promise<void>((resolve, reject) =>
            view.system.liveQuery(systemQuery.from({ replica: "Replica" })).subscribe({
                onData: () => {
                    statusChanges++;
                    resolve();
                },
                onError: reject,
            })
        );
        if (args.monitor) {
            view.diagnostics?.replica.subscribe(() => statusChanges++);
            view.diagnostics?.parent?.replica.subscribe(() => statusChanges++);
        }
    });

// Phase 3: the workspace: the first hundred, and (unless skipped) how many there are.
// The first optional timestamp stands in for a last-updated time.
const stamp = "field8";
const results = await phase("open workspace", async () => {
    const ordered =
        args.list === "recent"
            ? tasks.orderBy(({ task }) => task[stamp]!, "desc", "last").orderBy(({ task }) => task.id)
            : tasks.orderBy(({ task }) => task.title);
    const start = performance.now();
    const page = firstResult(view.liveQuery(ordered.limit(100))).then((rows) => {
        recorder.mark("workspace.page.ready");
        return { pageMs: Math.round(performance.now() - start), page: rows.length, first: rows[0]?.id };
    });
    const total = args["no-count"]
        ? undefined
        : firstResult(view.liveQuery(tasks.aggregate(() => ({ total: count() })))).then((result) => {
              recorder.mark("workspace.count.ready");
              return { totalMs: Math.round(performance.now() - start), total: result.total };
          });
    const [items, summary] = await Promise.all([page, total]);
    return { ...items, ...summary };
});
console.log(`\n  workspace: ${JSON.stringify(results)}`);
Object.assign(report["open workspace"] as object, { results });

// Optionally, a search: the rows whose titles start with the text, either case of its first letter.
if (args.search) {
    const [first = "", ...rest] = args.search;
    const patterns = [first.toUpperCase(), first.toLowerCase()].map((letter) => `${letter}${rest.join("")}%`);
    const found = await phase(`search "${args.search}"`, async () => {
        const matching = tasks
            .where(({ task }) => or(like(task.title, patterns[0]!), like(task.title, patterns[1]!)))
            .orderBy(({ task }) => task.title, "asc", "last")
            .orderBy(({ task }) => task.id)
            .limit(101);
        return (await firstResult(view.liveQuery(matching))).length;
    });
    console.log(`\n  search found ${found}`);
}

// Phase 4: open the edit form for one of the listed objects: resolve its parameter defaults.
const target = results.first ?? rows[0]!.key;
const resolved = await phase("resolve parameters", () =>
    (
        view.actions as unknown as Record<
            string,
            { resolveParameters: (parameters: Record<string, unknown>) => Promise<Record<string, unknown>> }
        >
    ).editTask!.resolveParameters({ task: target })
);
console.log(`\n  resolved ${Object.keys(resolved).length} of ${parameters.length} parameters`);
// A second form for another object, now that the first has warmed every path.
const other = rows[Math.floor(rowCount / 2)]!.key;
await phase("resolve parameters (second object)", () =>
    (
        view.actions as unknown as Record<
            string,
            { resolveParameters: (parameters: Record<string, unknown>) => Promise<Record<string, unknown>> }
        >
    ).editTask!.resolveParameters({ task: other })
);

console.log(`\nstatus row changes seen: ${statusChanges}`);
if (storage === "sqlite") console.log(`SQLite files: ${JSON.stringify(platform.summary())}`);
report.statusChanges = statusChanges;
for (const stop of stops) stop();
await Effect.runPromise(Scope.close(scope, Exit.void));
probe.stop();
platform.cleanup();
report.endedAt = performance.now();
if (args.json) {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(args.json, JSON.stringify(report, null, 2));
}
if (args.trace) recorder.writeTrace(args.trace);
