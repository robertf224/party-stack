/// <reference types="node" />
// node bench/resultCoverage.ts [records=100000] [observers=64] [edits=7]
// Same grouped query as operatorRestart, now at the edge of two separate
// SQLite stores. Compare every delivery with an independent authority scan.
import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { queryData, liveQueryHandler } from "@party-stack/ontology-backend";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { queryMaterializer, type LiveQueryBatch } from "@party-stack/ontology-backend/query";
import { makeReplica } from "@party-stack/ontology-replica";
import { compileQuery, queryBuilder } from "@party-stack/ontology-spec/query";
import { equalValues } from "@party-stack/ontology-spec/query/ir";
import { Platform, Runtime } from "@party-stack/runtime";
import { Effect, Stream, Queue } from "effect";
import { makePlatform, type StatementStats } from "./harness.ts";
import { document, ir, row } from "./surveyAggregate.ts";

const [size = 100000, listeners = 64, edits = 7] = process.argv.slice(2).map(Number);
ok([size, listeners, edits].every((n) => Number.isSafeInteger(n) && n > 0));
ok(size > edits && size >= 100);
const stats: StatementStats = new Map();
const platform = makePlatform("sqlite", stats);
const run = Effect.gen(function* () {
    const host = yield* Platform;
    const source = yield* host.acquire({ owner: "survey", namespace: "authority" });
    const client = yield* host.acquire({ owner: "survey", namespace: "client" });
    const owned = yield* makeOwnedBackend({ ir, history: { maxCommits: 0 } }).pipe(
        Effect.provideService(Runtime, source)
    );
    for (let i = 0; i < size; i += 2000) {
        const readings = Array.from({ length: Math.min(size - i, 2000) }, (_, j) => row(i + j));
        yield* owned.storage.transaction((tx) => tx.append("Reading", readings));
    }
    let upstream = 0;
    const patches: number[] = [];
    const backend = {
        ...owned,
        liveQuery: liveQueryHandler((doc, inputs) => {
            upstream++;
            const stream = owned.liveQuery!(doc, inputs);
            ok(stream);
            return stream.pipe(
                Stream.tap((batch) =>
                    Effect.sync(() => {
                        const change = batch.roots.sites;
                        ok(change?.kind === "rows");
                        patches.push(change.rows.length);
                    })
                )
            );
        }),
    };
    const replica = yield* makeReplica({ definition: { kind: "static", ir }, backend, live: false }).pipe(
        Effect.provideService(Runtime, client)
    );
    const listen = Effect.gen(function* () {
        const queue = yield* Queue.unbounded<LiveQueryBatch>();
        const view = queryMaterializer();
        yield* replica.liveQuery(document, { waitFor: "complete", checkpoint: true }).pipe(
            Stream.runForEach((batch) => Queue.offer(queue, batch)),
            Effect.forkScoped
        );
        return Effect.map(Queue.take(queue), (batch) => view.update(batch).data.sites);
    });
    const next = [];
    const results = [];
    const ordered = (sites: unknown) =>
        [...(sites as { site: string }[])].sort((a, b) => a.site.localeCompare(b.site));
    for (let i = 0; i <= edits; i++) {
        stats.clear();
        const start = performance.now();
        if (!i) {
            for (let j = 0; j < listeners; j++) next.push(yield* listen);
        } else yield* owned.storage.transaction((tx) => tx.put("Reading", row(i, true)));
        const answers = yield* Effect.all(next);
        const ms = Number((performance.now() - start).toFixed(2));
        const statements = Array.from(stats.values()).reduce((n, v) => n + v.count, 0);
        const expected = ordered((yield* queryData(owned, document)).sites);
        for (const answer of answers) ok(equalValues(expected, ordered(answer)));
        equal(patches[i], i ? 2 : 25);
        results.push({ ms, statements });
    }
    equal(upstream, 1);
    const all = compileQuery({ readings: queryBuilder<typeof ir.Type>().from({ r: "Reading" }) }).document;
    deepStrictEqual((yield* replica.query(all, { readFrom: "local" })).readings, []);
    return {
        size,
        listeners,
        upstream,
        patches,
        clientRows: 0,
        initial: results[0],
        medianEditMs: results
            .slice(1)
            .map((r) => r.ms)
            .sort((a, b) => a - b)[Math.floor(edits / 2)],
        edits: results.slice(1),
    };
});
try {
    console.log(
        JSON.stringify(
            await Effect.runPromise(
                Effect.scoped(run).pipe(Effect.provide(platform.layer), Effect.timeout("90 seconds"))
            )
        )
    );
    deepStrictEqual(platform.summary(), []);
} finally {
    platform.cleanup();
}
