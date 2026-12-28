/// <reference types="node" />
// node bench/operatorRestart.ts [rows=100000] [iterations=5]
// Reopen a real SQLite authority and its private operator tables on each
// sample. Change one row's group. Check every aggregate against the ordinary
// snapshot query on that revision, before comparing either duration.
import { deepStrictEqual, ok } from "node:assert/strict";
import { makeOwnedBackend, maintainFromStorage } from "@party-stack/ontology-backend/owned";
import { durableSelection, type QueryWrites } from "@party-stack/ontology-backend/query";
import { schema as s } from "@party-stack/ontology-spec";
import {
    compileQuery,
    count,
    sum,
    avg,
    max,
    min,
    percentile,
    queryBuilder,
} from "@party-stack/ontology-spec/query";
import { equalValues } from "@party-stack/ontology-spec/query/ir";
import { Runtime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
import { makePlatform, type StatementStats } from "./harness.ts";

const [size = 100_000, samples = 5] = process.argv.slice(2).map(Number);
ok(
    Number.isSafeInteger(size) &&
        size >= 1000 &&
        Number.isSafeInteger(samples) &&
        samples > 0 &&
        samples <= 100
);
const ir = s.ontology({
    id: "field-survey",
    objectTypes: {
        Reading: s.objectType({
            primaryKey: "id",
            properties: {
                id: s.string(),
                location: s.string(),
                operator: s.string(),
                score: s.integer(),
                notes: s.string(),
            },
        }),
    },
});
const { document } = compileQuery({
    sites: queryBuilder<typeof ir.Type>()
        .from({ r: "Reading" })
        .groupBy(({ r }) => ({ site: r.location }))
        .select(({ site, r }) => ({
            site,
            n: count(),
            operators: count(r.operator, { distinct: true }),
            total: sum(r.score),
            average: avg(r.score),
            min: min(r.score),
            max: max(r.score),
            p95: percentile(r.score, 0.95),
        })),
});
const row = (n: number, changed = false) => ({
    id: String(n),
    location: "site-" + ((n + Number(changed)) % 25),
    operator: "team-" + (n % 18),
    score: ((n * 31) % 1000) + Number(changed),
    notes: "survey-" + n + "-".repeat(100 + (n % 512)),
});
const stats: StatementStats = new Map();
const platform = makePlatform("sqlite", stats);
const values = new Map<string, Record<string, unknown>>();
const measure = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
        stats.clear();
        const start = performance.now();
        const result = yield* effect;
        const ms = Number((performance.now() - start).toFixed(2));
        const statements = [...stats.values()].reduce((n, entry) => n + entry.count, 0);
        return { result, measurement: { ms, statements } };
    });
const run = (iteration: number) =>
    Effect.gen(function* () {
        const runtime = yield* (yield* Platform).acquire({
            owner: "benchmark",
            namespace: "operator-recovery",
        });
        const backend = yield* makeOwnedBackend({ ir, history: { maxCommits: 0 } }).pipe(
            Effect.provideService(Runtime, runtime)
        );
        const index = iteration * 7;
        if (!iteration) {
            for (let i = 0; i < size; i += 2000) {
                const rows = Array.from({ length: Math.min(size - i, 2000) }, (_, j) => row(i + j));
                yield* backend.storage.transaction((tx) => tx.append("Reading", rows));
            }
        } else yield* backend.storage.transaction((tx) => tx.put("Reading", row(index, true)));
        const writes: QueryWrites | null = iteration ? [{ objectType: "Reading", key: String(index) }] : null;
        const rehydrate = Effect.gen(function* () {
            const read = maintainFromStorage(backend.storage, { ir })(
                document,
                durableSelection(document, undefined, {
                    tables: runtime.tables,
                    contract: "survey-v1",
                    scope: "survey",
                    project: (result) => result.sites as Record<string, unknown>[],
                    identify: (r) => String(r.site),
                })
            );
            const delta = yield* read(Effect.succeed(writes));
            ok(delta);
            yield* runtime.tables.withTransaction(delta.commit);
            return delta;
        });
        const fresh = backend.query(document);
        const first = iteration % 2 ? yield* measure(fresh) : undefined;
        const changed = yield* measure(rehydrate);
        const snapshot = first ?? (yield* measure(fresh));
        for (const key of changed.result.keys ?? []) values.delete(key);
        for (const r of changed.result.rows) values.set(String(r.site), r);
        const sites = snapshot.result.sites as Record<string, unknown>[];
        ok(
            equalValues(
                [...values.values()].sort((a, b) => String(a.site).localeCompare(String(b.site))),
                [...sites].sort((a, b) => String(a.site).localeCompare(String(b.site)))
            )
        );
        deepStrictEqual(changed.result.rows.length, iteration ? 2 : 25);
        return { incremental: changed.measurement, snapshot: snapshot.measurement };
    });
const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
try {
    const results = [];
    for (let i = 0; i <= samples; i++) {
        results.push(await Effect.runPromise(Effect.scoped(run(i)).pipe(Effect.provide(platform.layer))));
        deepStrictEqual(platform.summary(), []);
    }
    const [initial, ...cold] = results;
    console.log(
        JSON.stringify({
            size,
            samples,
            initial,
            coldMedianMs: median(cold.map((s) => s.incremental.ms)),
            snapshotMedianMs: median(cold.map((s) => s.snapshot.ms)),
            cold,
        })
    );
} finally {
    platform.cleanup();
}
