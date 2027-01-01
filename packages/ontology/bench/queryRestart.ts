/// <reference types="node" />
// node bench/queryRestart.ts [rows=100000] [iterations=5]
// Time local reads after closing and reopening the database, including
// one changed pair per iteration. Compare with a fresh scan of the same DB.
import { deepStrictEqual, ok } from "node:assert/strict";
import { objectExecutor, makeOntologyBackend } from "@party-stack/ontology-backend";
import { objectDocument } from "@party-stack/ontology-backend/query";
import { compileObjectSubset, objectSubset } from "@party-stack/ontology-backend/subset";
import { makeReplica, materializeQuery, type ReplicaService } from "@party-stack/ontology-replica";
import { Type, type OntologyIR } from "@party-stack/ontology-spec";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { field, inArray, like } from "@party-stack/ontology-storage/tables";
import { Runtime, Platform } from "@party-stack/runtime";
import { Effect, Stream } from "effect";
import { makePlatform, type StatementStats } from "./harness.ts";

const [size = 100_000, iterations = 5] = process.argv.slice(2).map(Number);
ok(
    Number.isSafeInteger(size) &&
        size >= 1000 &&
        Number.isSafeInteger(iterations) &&
        iterations >= 1 &&
        iterations <= 100
);
const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    functions: [],
    actionTypes: [],
    objectTypes: [
        {
            name: "Reading",
            displayName: "Reading",
            pluralDisplayName: "Readings",
            primaryKey: "id",
            properties: ["id", "description", "notes"].map((name) => ({
                name,
                displayName: name,
                type: Type.string({}),
            })),
        },
    ],
};
const namespace = "survey-recovery";
const query = objectDocument(
    objectSubset("Reading", {
        where: like(field("description"), "%: revisit"),
        orderBy: [{ field: field("id") }],
    }),
    ["id"]
);
const id = (i: number) => String(i).padStart(9, "0");
const row = (i: number, review: boolean) => ({
    key: id(i),
    value: {
        id: id(i),
        description: "Observation " + i + (review ? ": revisit" : ": closed"),
        notes: "R".repeat(256 + (i % 128)),
    },
});
const selected = new Set<string>();
const period = Math.floor(size / 100);
const source = Array.from({ length: size }, (_, i) => {
    const keep = i % period === 0;
    if (keep) selected.add(id(i));
    return row(i, keep);
});
let calls = 0;
const backend = makeOntologyBackend({
    name: "survey",
    sourceId: "survey",
    ir,
    supportsIdempotency: true,
    executeFunction: () => Effect.void,
    applyAction: () => Effect.die("read only"),
    execute: objectExecutor((request) =>
        Effect.gen(function* () {
            const scan = yield* compileObjectSubset(ir, request);
            calls++;
            return { complete: true, rows: evaluateQuery(source, scan.query) };
        })
    ),
});
const stats: StatementStats = new Map();
const platform = makePlatform("sqlite", stats);
const session = async <A, E>(
    run: (replica: ReplicaService) => Effect.Effect<A, E, import("effect").Scope.Scope>
) => {
    const result = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const runtime = yield* (yield* Platform).acquire({ owner: "benchmark", namespace });
                const replica = yield* makeReplica({
                    definition: { kind: "static", ir },
                    backend,
                    live: false,
                    demand: { idleRetentionMs: 0 },
                }).pipe(Effect.provideService(Runtime, runtime));
                return yield* run(replica);
            })
        ).pipe(Effect.provide(platform.layer))
    );
    deepStrictEqual(platform.summary(), []);
    return result;
};
const read = (checkpoint: boolean) =>
    session((replica) =>
        Effect.gen(function* () {
            stats.clear();
            const before = calls;
            const start = performance.now();
            const [page] = yield* materializeQuery(
                replica.liveQuery(query, { readFrom: "local", checkpoint })
            ).pipe(Stream.take(1), Stream.runCollect);
            const ms = Number((performance.now() - start).toFixed(2));
            deepStrictEqual(
                (page!.rows as { id: string }[]).map((row) => row.id),
                [...selected].sort()
            );
            deepStrictEqual(calls, before);
            return { ms, sql: [...stats.values()].reduce((n, entry) => n + entry.count, 0) };
        })
    );
const median = (durations: number[]) =>
    [...durations].sort((a, b) => a - b)[Math.floor(durations.length / 2)];
try {
    await session((replica) => replica.demand.acquire(objectSubset("Reading"), { resultType: "complete" }));
    const first = await read(true);
    const samples = [];
    for (let j = 0; j < iterations; j++) {
        const remove = j * period,
            add = remove + 1;
        selected.delete(id(remove));
        selected.add(id(add));
        source[remove] = row(remove, false);
        source[add] = row(add, true);
        // Deliver just this pair while there is no query consumer.
        await session((replica) =>
            Effect.gen(function* () {
                yield* replica.demand.acquire(
                    objectSubset("Reading", { where: inArray(field("id"), [id(remove), id(add)]) })
                );
                yield* replica.revalidate;
            })
        );
        // Alternate which path gets the first read after reopening.
        if (j % 2) samples.push({ scan: await read(false), cached: await read(true) });
        else samples.push({ cached: await read(true), scan: await read(false) });
    }
    console.log(
        JSON.stringify({
            size,
            iterations,
            first,
            cacheMedian: median(samples.map((x) => x.cached.ms)),
            scanMedian: median(samples.map((x) => x.scan.ms)),
            samples,
        })
    );
} finally {
    platform.cleanup();
}
