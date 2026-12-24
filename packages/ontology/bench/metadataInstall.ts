import { parseArgs } from "node:util";
import { queryHandler } from "@party-stack/ontology-backend";
import { makeOntologyBackend } from "@party-stack/ontology-backend";
import { makeMetadataBackend, pull } from "@party-stack/ontology-backend/meta";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
/// <reference types="node" />
/**
 * Benchmark: open a route whose definition follows a large Ontology's metadata, as an app does,
 * and time each phase.
 *
 *   node packages/ontology/bench/metadataInstall.ts [--scale 1] [--storage sqlite|memory] [--reopen]
 *
 * The metadata is synthetic (`@party-stack/ontology-seed`), shaped like a large Foundry Ontology at
 * `--scale 1`. First the definition is pulled straight from the metadata backend. Then the app's
 * route opens: `{ kind: "replica", definition: { kind: "dynamic", meta }, onDefinitionChange:
 * "reset" }` on the chosen storage (SQLite mimics the Expo bridge: synchronous statements,
 * prepared per call, inside a native exclusive transaction), and a UI view opens a memory child
 * of it through `localClient` and `makeOntologyView`. `--reopen` opens it again over the same
 * SQLite files, as an app restart does.
 *
 * It reports when the view is ready and when work stops, spans aggregated by name, and thread
 * stalls measured by a timer probe, as the app's probe does. `--sql-stats` times each SQLite
 * statement shape, `--parents <span>` prints what each span of that name ran under, and
 * `--json <file>` saves the report. Run with `node --cpu-prof` to find hot spots.
 *
 * Packages are imported from their built `lib/`: rebuild a package after editing it.
 */
import { makeReplicaHost } from "@party-stack/ontology-host";
import { describeOntology, syntheticOntology } from "@party-stack/ontology-seed";
import { replicaResolver, makeOntologyServer } from "@party-stack/ontology-server";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { MemoryRuntime, Runtimes } from "@party-stack/runtime";
import { Effect, Exit, Layer, Scope } from "effect";
import { makePlatform, makeSpanRecorder, makeStallProbe, time } from "./harness.ts";
import type { StatementStats, Totals } from "./harness.ts";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { OntologyIR } from "@party-stack/ontology-spec";

// This package's own modules run from its build; checks run before it, so take their types from
// the sources and load the built modules by path.
const built = <A>(path: string) => import(new URL(`../lib/${path}`, import.meta.url).href) as Promise<A>;
const { makeOntologyView } =
    await built<typeof import("../src/live/OntologyReplica.js")>("live/OntologyReplica.js");
const { localClient } = await built<typeof import("../src/local.js")>("local.js");

const { values: args } = parseArgs({
    options: {
        scale: { type: "string", default: "1" },
        storage: { type: "string", default: "sqlite" },
        reopen: { type: "boolean", default: false },
        settle: { type: "string", default: "3000" },
        spans: { type: "string", default: "40" },
        json: { type: "string" },
        // Time each SQLite statement shape (prepare and run).
        "sql-stats": { type: "boolean", default: false },
        // Print the parent spans of each span with this name, as it ends.
        parents: { type: "string" },
    },
});
const statementStats: StatementStats | undefined = args["sql-stats"] ? new Map() : undefined;
const scale = Number(args.scale);
const storage = args.storage as "sqlite" | "memory";

const recorder = makeSpanRecorder({ parents: args.parents });
const tracer = recorder.tracer;
const snapshotSpans = recorder.snapshot;
const printSpans = (label: string, taken: Map<string, Totals>) =>
    recorder.print(label, taken, Number(args.spans));
const probe = makeStallProbe();
const stallSummary = probe.summary;
const storageRuntime = makePlatform(storage, statementStats);
const platform = storageRuntime.layer;

// ---- Backends ----------------------------------------------------------------------------------
const counters = { metaLoads: 0, metaQueries: 0, metaRows: 0 };
const countedMetadata = (ir: OntologyIR): OntologyBackendService => {
    const backend = makeMetadataBackend(ir);
    return {
        ...backend,
        query: queryHandler(
            (document, settings) =>
                Effect.suspend(() => {
                    counters.metaQueries++;
                    return backend.query(document, settings);
                }),
            (subset) =>
                backend.query(subset).pipe(
                    Effect.tap((result) =>
                        Effect.sync(() => {
                            counters.metaLoads++;
                            counters.metaRows += result.rows.length;
                        })
                    )
                )
        ),
    };
};
const emptyData = (ir: OntologyIR) =>
    makeOntologyBackend({
        ir,
        name: "data",
        sourceId: "data",
        supportsIdempotency: true,
        executeFunction: () => Effect.void,
        scan: (request) =>
            Effect.map(compileObjectSubset(ir, request), (subset) => ({
                complete: true,
                rows: evaluateQuery([], subset.query ?? {}),
            })),
        applyAction: (request) => Effect.succeed({ operationId: request.id, outcome: "committed" as const }),
    });

// ---- Phases ------------------------------------------------------------------------------------
const ir = syntheticOntology({ scale });
console.log(`scale ${scale}, storage ${storage}:`, JSON.stringify(describeOntology(ir)));
const metadata = countedMetadata(ir);
const report: Record<string, unknown> = { scale, storage, shape: describeOntology(ir) };

// Phase 1: compile a definition from meta rows, straight from the backend.
{
    const { ms } = await time(() => Effect.runPromise(pull(metadata).pipe(Effect.withTracer(tracer))));
    report.pullMs = ms;
    console.log(`\npull from backend: ${ms} ms`);
    printSpans("pull", snapshotSpans());
}

/** Open the route and a UI view of it; resolve when the view is ready, and again once idle. */
const openRoute = async (label: string) => {
    probe.reset();
    Object.assign(counters, { metaLoads: 0, metaQueries: 0, metaRows: 0 });
    const scope = Effect.runSync(Scope.make());
    const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
        Effect.runPromise(Scope.provide(effect, scope).pipe(Effect.withTracer(tracer)));
    const started = performance.now();
    const server = await run(
        Effect.gen(function* () {
            const context = yield* Layer.build(platform);
            const localReplicas = yield* makeReplicaHost({
                scope: "bench",
                resolve: {
                    host: {
                        definition: { kind: "dynamic", meta: metadata },
                        onDefinitionChange: "reset",
                        backend: (ir: OntologyIR) => Effect.succeed(emptyData(ir)),
                    },
                },
            }).pipe(Effect.provideContext(context));
            return yield* makeOntologyServer({
                enableRealtime: true,
                resolve: replicaResolver(localReplicas, { dangerouslyAllowInternalAccess: true }),
            });
        })
    );
    const view = await run(
        Effect.gen(function* () {
            const client = yield* localClient(server, { ontology: "host" });
            return yield* makeOntologyView({ client }).pipe(
                Effect.provide(Runtimes.layer(MemoryRuntime.layer))
            );
        })
    );
    const readyMs = Math.round(performance.now() - started);
    const readySpans = snapshotSpans();
    const readyStalls = stallSummary();
    const quiet = Number(args.settle);
    const settledAfter = await recorder.settle(quiet);
    const settledMs = readyMs + settledAfter;
    const afterSpans = snapshotSpans();
    console.log(
        `\n${label}: view ready ${readyMs} ms (${view.ir.objectTypes.length} object types), idle after ${settledMs} ms`
    );
    console.log(
        `  stalls >100ms: ${JSON.stringify(stallSummary())}; until ready ${JSON.stringify(readyStalls)}`
    );
    console.log(`  metadata backend: ${JSON.stringify(counters)}`);
    if (storage === "sqlite") console.log(`  SQLite files: ${JSON.stringify(storageRuntime.summary())}`);
    printSpans(`${label}, until ready`, readySpans);
    printSpans(`${label}, after ready until idle`, afterSpans);
    storageRuntime.printStatements(label);
    report[label] = {
        readyMs,
        settledMs,
        stalls: stallSummary(),
        readyStalls,
        counters: { ...counters },
        spans: Object.fromEntries(
            [...new Set([...readySpans.keys(), ...afterSpans.keys()])].map((name) => {
                const [ready, after] = [readySpans.get(name), afterSpans.get(name)];
                return [
                    name,
                    {
                        count: (ready?.count ?? 0) + (after?.count ?? 0),
                        totalMs: (ready?.totalMs ?? 0) + (after?.totalMs ?? 0),
                        maxMs: Math.max(ready?.maxMs ?? 0, after?.maxMs ?? 0),
                    },
                ];
            })
        ),
    };
    await Effect.runPromise(Scope.close(scope, Exit.void));
};

await openRoute("first open");
if (args.reopen && storage === "sqlite") await openRoute("reopen");

if (args.json) {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(args.json, JSON.stringify(report, null, 2));
}
probe.stop();
storageRuntime.cleanup();
