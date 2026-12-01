/// <reference types="node" />
/**
 * Benchmark: open a route whose definition follows a large Ontology's metadata, as an app does,
 * and time each phase.
 *
 *   node packages/ontology/bench/metadataInstall.ts [--scale 1] [--storage sqlite|memory] [--reopen]
 *
 * The metadata is synthetic (`syntheticOntology.ts`), shaped like a large Foundry Ontology at
 * `--scale 1`. First the definition is pulled straight from the metadata backend. Then the app's
 * route opens: `{ kind: "replica", definition: { kind: "dynamic", meta }, onDefinitionChange:
 * "reset" }` on the chosen storage (SQLite mimics the Expo bridge: synchronous statements,
 * prepared per call, inside a native exclusive transaction), and a UI view opens a memory child
 * of it through `localClient` and `makeLiveOntology`. `--reopen` opens it again over the same
 * SQLite files, as an app restart does.
 *
 * It reports when the view is ready and when work stops, spans aggregated by name, and thread
 * stalls measured by a timer probe, as the app's probe does. `--sql-stats` times each SQLite
 * statement shape, `--parents <span>` prints what each span of that name ran under, and
 * `--json <file>` saves the report. Run with `node --cpu-prof` to find hot spots.
 *
 * Packages are imported from their built `lib/`: rebuild a package after editing it.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { makeOntologyBackend } from "@party-stack/ontology-backend";
import { makeMetadataBackend, pull } from "@party-stack/ontology-backend/meta";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { evaluateQuery } from "@party-stack/ontology-storage";
import {
    MemoryBlobBytesStore,
    MemoryRuntime,
    makeMemoryEncryptionKeyring,
    Runtime,
    RuntimePartition,
    Runtimes,
} from "@party-stack/runtime";
import * as SQLite from "@party-stack/sql-ontology-storage/sqlite";
import * as SqlTables from "@party-stack/sql-ontology-storage/tables";
import { Effect, Exit, Layer, Option, Scope, Tracer } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import { describeOntology, syntheticOntology } from "./syntheticOntology.ts";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { OntologyIR } from "@party-stack/ontology-spec";

// This package's own modules run from its build; checks run before it, so take their types from
// the sources and load the built modules by path.
const built = <A>(path: string) => import(new URL(`../lib/${path}`, import.meta.url).href) as Promise<A>;
const { makeLiveOntology } =
    await built<typeof import("../src/live/LiveOntology.js")>("live/LiveOntology.js");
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
const statementStats = args["sql-stats"]
    ? new Map<string, { count: number; prepareMs: number; runMs: number }>()
    : undefined;
const scale = Number(args.scale);
const storage = args.storage as "sqlite" | "memory";

// ---- Span aggregation -------------------------------------------------------------------------
interface Totals {
    count: number;
    totalMs: number;
    maxMs: number;
}
const spans = new Map<string, Totals>();
let lastSpanEnd = performance.now();
class TimedSpan extends Tracer.NativeSpan {
    override end(endTime: bigint, exit: Exit.Exit<unknown, unknown>) {
        super.end(endTime, exit);
        const ms = Number(endTime - this.startTime) / 1e6;
        if (args.parents === this.name) {
            const chain: string[] = [];
            for (let parent = this.parent; parent._tag === "Some";) {
                const span = parent.value;
                chain.push("name" in span ? span.name : "(external)");
                parent = "parent" in span ? span.parent : Option.none();
            }
            console.log(`  ${this.name} ${Math.round(ms)} ms <- ${chain.join(" <- ")}`);
        }
        const totals = spans.get(this.name) ?? { count: 0, totalMs: 0, maxMs: 0 };
        totals.count++;
        totals.totalMs += ms;
        totals.maxMs = Math.max(totals.maxMs, ms);
        spans.set(this.name, totals);
        lastSpanEnd = performance.now();
    }
}
const tracer = Tracer.make({ span: (options) => new TimedSpan(options) });

// ---- Thread stalls (as the app's timer drift probe measures them) ----------------------------
const stalls: number[] = [];
let probe: ReturnType<typeof setInterval> | undefined;
const startProbe = () => {
    let last = performance.now();
    probe = setInterval(() => {
        const now = performance.now();
        const late = now - last - 50;
        if (late > 100) stalls.push(late);
        last = now;
    }, 50);
};
const stallSummary = () => ({
    over100ms: stalls.length,
    totalMs: Math.round(stalls.reduce((a, b) => a + b, 0)),
    maxMs: Math.round(Math.max(0, ...stalls)),
});

// ---- Storage -----------------------------------------------------------------------------------
const directory = mkdtempSync(join(tmpdir(), "party-stack-bench-"));
const databases = new Set<DatabaseSync>();
const storageSummary = () =>
    [...databases].map((db) => {
        const count = (query: string) => (db.prepare(query).get() as { n: number }).n;
        return {
            indexes: count("SELECT count(*) AS n FROM sqlite_master WHERE type='index'"),
            rows: count("SELECT count(*) AS n FROM party_tables_rows"),
            tables: count("SELECT count(DISTINCT table_name) AS n FROM party_tables_rows"),
        };
    });
/** One SQLite file per partition, bridged the way the Expo runtime bridges expo-sqlite. */
const sqliteRuntime = Layer.effect(
    Runtime,
    Effect.gen(function* () {
        const partition = yield* RuntimePartition;
        const file = join(
            directory,
            `${Buffer.from(JSON.stringify(partition)).toString("hex").slice(0, 120)}.db`
        );
        const database = yield* Effect.acquireRelease(
            Effect.sync(() => new DatabaseSync(file)),
            (db) =>
                Effect.sync(() => {
                    databases.delete(db);
                    db.close();
                })
        );
        databases.add(database);
        database.exec("PRAGMA journal_mode = WAL");
        const sql = yield* SQLite.makeClient({
            exec: (query) => database.exec(query),
            prepare: (query) => {
                const started = performance.now();
                const statement = database.prepare(query);
                const prepared = performance.now() - started;
                const record = (ran: number) => {
                    if (!statementStats) return;
                    const shape = query.replace(/'[^']*'/g, "'…'").slice(0, 110);
                    const stats = statementStats.get(shape) ?? { count: 0, prepareMs: 0, runMs: 0 };
                    stats.count++;
                    stats.prepareMs += prepared;
                    stats.runMs += ran;
                    statementStats.set(shape, stats);
                };
                return {
                    all: (...values) => {
                        const started = performance.now();
                        const result = statement.all(...(values as never[]));
                        record(performance.now() - started);
                        return result;
                    },
                    run: (...values) => {
                        const started = performance.now();
                        const result = statement.run(...(values as never[]));
                        record(performance.now() - started);
                        return result;
                    },
                };
            },
            transactionAsync: async (body) => {
                database.exec("BEGIN IMMEDIATE");
                try {
                    const value = await body();
                    database.exec("COMMIT");
                    return value;
                } catch (error) {
                    database.exec("ROLLBACK");
                    throw error;
                }
            },
        }).pipe(Effect.provide(Reactivity.layer), Effect.orDie);
        const tables = yield* SqlTables.make().pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.orDie
        );
        return yield* Runtime.make({
            tables,
            blobBytes: new MemoryBlobBytesStore(),
            encryptionKeyring: yield* makeMemoryEncryptionKeyring(),
        });
    })
);
// Memory partitions are discarded with their owner, so a memory reopen is not meaningful.
const platform = storage === "sqlite" ? Runtimes.layer(sqliteRuntime) : Runtimes.layer(MemoryRuntime.layer);

// ---- Backends ----------------------------------------------------------------------------------
const counters = { metaLoads: 0, metaQueries: 0, metaRows: 0 };
const countedMetadata = (ir: OntologyIR): OntologyBackendService => {
    const backend = makeMetadataBackend(ir);
    return {
        ...backend,
        loadSubset: (subset) =>
            backend.loadSubset(subset).pipe(
                Effect.tap((result) =>
                    Effect.sync(() => {
                        counters.metaLoads++;
                        counters.metaRows += result.rows.length;
                    })
                )
            ),
        query: (document, settings) =>
            Effect.suspend(() => {
                counters.metaQueries++;
                return backend.query(document, settings);
            }),
    };
};
const emptyData = (ir: OntologyIR) =>
    makeOntologyBackend({
        ir,
        name: "data",
        sourceId: "data",
        supportsIdempotency: true,
        queryFunction: () => Effect.void,
        loadSubset: (request) =>
            Effect.map(compileObjectSubset(ir, request), (subset) => ({
                complete: true,
                rows: evaluateQuery([], subset.query ?? {}),
            })),
        applyAction: (request) => Effect.succeed({ operationId: request.id, outcome: "committed" as const }),
    });

// ---- Phases ------------------------------------------------------------------------------------
const time = async <A>(run: () => Promise<A>) => {
    const started = performance.now();
    const value = await run();
    return { value, ms: Math.round(performance.now() - started) };
};
/** Wait until no span has ended for `quietMs`: background installs and deliveries are done. */
const settle = async (quietMs: number) => {
    const started = performance.now();
    while (performance.now() - lastSpanEnd < quietMs)
        await new Promise((resolve) => setTimeout(resolve, 100));
    return Math.max(0, Math.round(lastSpanEnd - started));
};
const snapshotSpans = () => {
    const result = new Map(spans);
    spans.clear();
    return result;
};
const printSpans = (label: string, taken: Map<string, Totals>) => {
    const rows = [...taken].sort((a, b) => b[1].totalMs - a[1].totalMs).slice(0, Number(args.spans));
    console.log(`\n  spans (${label}), by total ms:`);
    for (const [name, totals] of rows)
        console.log(
            `    ${name.padEnd(48)} ${String(totals.count).padStart(6)}x  total ${String(Math.round(totals.totalMs)).padStart(8)}  max ${String(Math.round(totals.maxMs)).padStart(8)}`
        );
};

const ir = syntheticOntology(scale);
console.log(`scale ${scale}, storage ${storage}:`, JSON.stringify(describeOntology(ir)));
const metadata = countedMetadata(ir);
const report: Record<string, unknown> = { scale, storage, shape: describeOntology(ir) };
startProbe();

// Phase 1: compile a definition from meta rows, straight from the backend.
{
    const { ms } = await time(() => Effect.runPromise(pull(metadata).pipe(Effect.withTracer(tracer))));
    report.pullMs = ms;
    console.log(`\npull from backend: ${ms} ms`);
    printSpans("pull", snapshotSpans());
}

/** Open the route and a UI view of it; resolve when the view is ready, and again once idle. */
const openRoute = async (label: string) => {
    stalls.length = 0;
    Object.assign(counters, { metaLoads: 0, metaQueries: 0, metaRows: 0 });
    const scope = Effect.runSync(Scope.make());
    const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
        Effect.runPromise(Scope.provide(effect, scope).pipe(Effect.withTracer(tracer)));
    const started = performance.now();
    const server = await run(
        Effect.gen(function* () {
            const context = yield* Layer.build(platform);
            return yield* makeOntologyServer({
                enableRealtime: true,
                replicas: { scope: "bench" },
                routes: {
                    host: {
                        kind: "replica",
                        definition: { kind: "dynamic", meta: metadata },
                        onDefinitionChange: "reset",
                        backend: (ir: OntologyIR) => Effect.succeed(emptyData(ir)),
                        dangerouslyAllowInternalAccess: true,
                    },
                },
            }).pipe(Effect.provideContext(context));
        })
    );
    const view = await run(
        Effect.gen(function* () {
            const client = yield* localClient(server, { ontology: "host" });
            return yield* makeLiveOntology({ client }).pipe(
                Effect.provide(Runtimes.layer(MemoryRuntime.layer))
            );
        })
    );
    const readyMs = Math.round(performance.now() - started);
    const readySpans = snapshotSpans();
    const readyStalls = stallSummary();
    const quiet = Number(args.settle);
    const settledAfter = await settle(quiet);
    const settledMs = readyMs + settledAfter;
    const afterSpans = snapshotSpans();
    console.log(
        `\n${label}: view ready ${readyMs} ms (${Object.keys(view.objects).length} object types), idle after ${settledMs} ms`
    );
    console.log(
        `  stalls >100ms: ${JSON.stringify(stallSummary())}; until ready ${JSON.stringify(readyStalls)}`
    );
    console.log(`  metadata backend: ${JSON.stringify(counters)}`);
    if (storage === "sqlite") console.log(`  SQLite files: ${JSON.stringify(storageSummary())}`);
    printSpans(`${label}, until ready`, readySpans);
    printSpans(`${label}, after ready until idle`, afterSpans);
    if (statementStats) {
        console.log(`\n  SQLite statements (${label}), by prepare + run ms:`);
        for (const [shape, stats] of [...statementStats]
            .sort((a, b) => b[1].prepareMs + b[1].runMs - (a[1].prepareMs + a[1].runMs))
            .slice(0, 25))
            console.log(
                `    ${String(stats.count).padStart(6)}x  prepare ${String(Math.round(stats.prepareMs)).padStart(6)}  run ${String(Math.round(stats.runMs)).padStart(6)}  ${shape}`
            );
        statementStats.clear();
    }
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
clearInterval(probe);
rmSync(directory, { recursive: true, force: true });
void Option;
