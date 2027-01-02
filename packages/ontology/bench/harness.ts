/// <reference types="node" />
/**
 * Shared measurement for the benchmarks in this folder: Effect spans aggregated by name (and
 * optionally kept whole, for a trace file), thread stalls measured by a timer probe as the app's
 * probe measures them, and a file-backed SQLite runtime exposed through Effect SQL.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
    MemoryBlobBytesStore,
    MemoryRuntime,
    makeMemoryEncryptionKeyring,
    Runtime,
    RuntimePartition,
    type MakeAlarm,
    Platform,
} from "@party-stack/runtime";
import * as SQLite from "@party-stack/sql-ontology-storage/sqlite";
import * as SqlTables from "@party-stack/sql-ontology-storage/tables";
import { Effect, Layer, Option, Tracer } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import type { Exit } from "effect";

export interface Totals {
    count: number;
    totalMs: number;
    maxMs: number;
}
interface RecordedSpan {
    readonly id: string;
    readonly parent?: string;
    readonly name: string;
    readonly start: number;
    readonly end: number;
    readonly ok: boolean;
}
interface Mark {
    readonly name: string;
    readonly at: number;
    readonly detail?: unknown;
}

/**
 * Aggregates every span by name as it ends. `keep` also records each span and the marks, in the
 * shape the app's trace uses (`{ spans, marks }`, times in `performance.now()` ms), so a run can be
 * read with the same scripts as a device trace.
 */
export const makeSpanRecorder = (options?: { readonly parents?: string; readonly keep?: boolean }) => {
    const spans = new Map<string, Totals>();
    const kept: RecordedSpan[] = [];
    const marks: Mark[] = [];
    let lastSpanEnd = performance.now();
    // Span times are epoch nanoseconds; the probe and marks use `performance.now()`.
    const origin = performance.timeOrigin;
    const toNow = (time: bigint) => Number(time) / 1e6 - origin;
    class TimedSpan extends Tracer.NativeSpan {
        override end(endTime: bigint, exit: Exit.Exit<unknown, unknown>) {
            super.end(endTime, exit);
            const ms = Number(endTime - this.startTime) / 1e6;
            if (options?.parents === this.name) {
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
            if (options?.keep)
                kept.push({
                    id: this.spanId,
                    parent: this.parent._tag === "Some" ? this.parent.value.spanId : undefined,
                    name: this.name,
                    start: toNow(this.startTime),
                    end: toNow(endTime),
                    ok: exit._tag === "Success",
                });
            lastSpanEnd = performance.now();
        }
    }
    const snapshot = () => {
        const result = new Map(spans);
        spans.clear();
        return result;
    };
    return {
        tracer: Tracer.make({ span: (spanOptions) => new TimedSpan(spanOptions) }),
        snapshot,
        mark: (name: string, detail?: unknown) => {
            if (options?.keep) marks.push({ name, at: performance.now(), detail });
        },
        /** Wait until no span has ended for `quietMs`: background installs and deliveries are done. */
        settle: async (quietMs: number) => {
            const started = performance.now();
            while (performance.now() - lastSpanEnd < quietMs)
                await new Promise((resolve) => setTimeout(resolve, 50));
            return Math.max(0, Math.round(lastSpanEnd - started));
        },
        print: (label: string, taken: Map<string, Totals>, limit: number) => {
            const rows = [...taken].sort((a, b) => b[1].totalMs - a[1].totalMs).slice(0, limit);
            console.log(`\n  spans (${label}), by total ms:`);
            for (const [name, totals] of rows)
                console.log(
                    `    ${name.padEnd(48)} ${String(totals.count).padStart(6)}x  total ${String(Math.round(totals.totalMs)).padStart(8)}  max ${String(Math.round(totals.maxMs)).padStart(8)}`
                );
        },
        writeTrace: (file: string) => writeFileSync(file, JSON.stringify({ spans: kept, marks })),
    };
};
export type SpanRecorder = ReturnType<typeof makeSpanRecorder>;

/** Thread stalls, as the app's timer drift probe measures them: a 50 ms timer firing late. */
export const makeStallProbe = (onStall?: (durationMs: number) => void) => {
    const stalls: number[] = [];
    let last = performance.now();
    const probe = setInterval(() => {
        const now = performance.now();
        const late = now - last - 50;
        if (late > 100) {
            stalls.push(late);
            onStall?.(late);
        }
        last = now;
    }, 50);
    return {
        reset: () => {
            stalls.length = 0;
        },
        summary: () => ({
            over100ms: stalls.length,
            totalMs: Math.round(stalls.reduce((a, b) => a + b, 0)),
            maxMs: Math.round(Math.max(0, ...stalls)),
        }),
        stop: () => clearInterval(probe),
    };
};

export type StatementStats = Map<string, { count: number; prepareMs: number; runMs: number }>;

/**
 * One SQLite file per partition exposed through an Effect SQL client with synchronous
 * statements cached as in the Node runtime, inside a native exclusive transaction. Memory partitions are
 * discarded with their owner, so a memory reopen is not meaningful.
 */
export const makePlatform = (
    storage: "sqlite" | "memory",
    statementStats?: StatementStats,
    alarm?: MakeAlarm
) => {
    const directory = mkdtempSync(join(tmpdir(), "party-stack-bench-"));
    const databases = new Set<DatabaseSync>();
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
            const adapter: SQLite.SQLiteDatabase = {
                exec: (query) => database.exec(query),
                prepare: (query) => {
                    const started = performance.now();
                    const statement = database.prepare(query);
                    let prepared = performance.now() - started;
                    const record = (ran: number) => {
                        if (!statementStats) return;
                        const shape = query.replace(/'[^']*'/g, "'…'").slice(0, 110);
                        const stats = statementStats.get(shape) ?? { count: 0, prepareMs: 0, runMs: 0 };
                        stats.count++;
                        stats.prepareMs += prepared;
                        prepared = 0;
                        stats.runMs += ran;
                        statementStats.set(shape, stats);
                    };
                    return {
                        all: (...values) => {
                            const started = performance.now();
                            const result = statement.all(...(values as never[]));
                            const elapsed = performance.now() - started;
                            record(elapsed);
                            if (
                                process.env.BENCH_EXPLAIN === "1" &&
                                elapsed > 2 &&
                                /SELECT row_key,data .*ORDER BY/.test(query)
                            )
                                console.log(
                                    "EXPLAIN",
                                    JSON.stringify({
                                        query,
                                        elapsed,
                                        plan: database
                                            .prepare("EXPLAIN QUERY PLAN " + query)
                                            .all(...(values as never[])),
                                    })
                                );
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
            };
            const sql = yield* SQLite.makeClient(adapter, { statementCacheSize: 128 }).pipe(
                Effect.provide(Reactivity.layer),
                Effect.orDie
            );
            // As the Expo runtime configures it.
            const tables = yield* SqlTables.make({ maxParameters: 900 }).pipe(
                Effect.provideService(SqlClient.SqlClient, sql),
                Effect.orDie
            );
            return yield* Runtime.make({
                alarm,
                tables,
                blobBytes: new MemoryBlobBytesStore(),
                encryptionKeyring: yield* makeMemoryEncryptionKeyring(),
            });
        })
    );
    return {
        layer: storage === "sqlite" ? Platform.layer(sqliteRuntime) : Platform.layer(MemoryRuntime.layer),
        summary: () =>
            [...databases].map((db) => {
                const count = (query: string) => (db.prepare(query).get() as { n: number }).n;
                return {
                    indexes: count("SELECT count(*) AS n FROM sqlite_master WHERE type='index'"),
                    rows: count("SELECT count(*) AS n FROM party_tables_rows"),
                    tables: count("SELECT count(DISTINCT table_name) AS n FROM party_tables_rows"),
                };
            }),
        printStatements: (label: string) => {
            if (!statementStats) return;
            console.log(`\n  SQLite statements (${label}), by prepare + run ms:`);
            for (const [shape, stats] of [...statementStats]
                .sort((a, b) => b[1].prepareMs + b[1].runMs - (a[1].prepareMs + a[1].runMs))
                .slice(0, 25))
                console.log(
                    `    ${String(stats.count).padStart(6)}x  prepare ${String(Math.round(stats.prepareMs)).padStart(6)}  run ${String(Math.round(stats.runMs)).padStart(6)}  ${shape}`
                );
            statementStats.clear();
        },
        cleanup: () => rmSync(directory, { recursive: true, force: true }),
    };
};

export const time = async <A>(run: () => Promise<A>) => {
    const started = performance.now();
    const value = await run();
    return { value, ms: Math.round(performance.now() - started) };
};
