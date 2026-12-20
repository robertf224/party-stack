/// <reference types="node" />
/**
 * Run from the app directory with vpx scripts/benchTasks.ts [tasks] [seed] [samples] [memory|sqlite].
 * Uses the generated app ontology and the actual board query. No Salesforce connection.
 * Build workspace dependencies first. Every sample checks its result before reporting.
 */
import { deepStrictEqual, ok } from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeRuntime } from "@party-stack/node-runtime";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { seedOntology, type SeedDescription } from "@party-stack/ontology-backend/testing";
import { compileQuery } from "@party-stack/ontology/query";
import { MemoryRuntime, Runtimes, Runtime } from "@party-stack/runtime";
import { Effect, Stream } from "effect";
import { Temporal } from "temporal-polyfill";
import { recentTasks } from "../src/app/queries.js";
import ontology from "../src/ontology/ontology.js";

const [count = 10_000, seed = 42, samples = 5] = process.argv.slice(2, 5).map(Number);
const storage = process.argv[5] ?? "memory";
ok(storage === "memory" || storage === "sqlite");
ok(Number.isSafeInteger(count) && count >= 100);
ok(Number.isSafeInteger(samples) && samples > 0);
const limit = 50;
const startMs = Date.UTC(2025, 0, 1);
const users = Math.max(10, Math.floor(count / 100));
const description: SeedDescription = {
    version: 1,
    seed,
    objects: {
        User: {
            count: users,
            properties: {
                Name: { kind: "name" },
                Email: { kind: "text", template: "user-{index}@example.invalid" },
            },
        },
        Task: {
            count,
            properties: {
                Subject: { kind: "text", template: "Follow up on ticket {key}" },
                CreatedDate: { kind: "timestamp", startMs, stepMs: 1000 },
                LastModifiedDate: { kind: "timestamp", startMs, stepMs: 1000 },
                OwnerId: { kind: "reference", target: "User", hot: { count: 3, probability: 0.8 } },
            },
        },
    },
};
const data = seedOntology(ontology, description);
const selection = objectSubset("Task", {
    orderBy: [{ field: { _tag: "Field", path: ["CreatedDate"] }, direction: "desc" }],
    limit,
});
const board = compileQuery(recentTasks(limit));
const timings = new Map<string, number[]>();
const record = (phase: string, start: number) => {
    const times = timings.get(phase) ?? [];
    times.push(performance.now() - start);
    timings.set(phase, times);
};

const benchmark = Effect.gen(function* () {
    const owner = yield* (yield* Runtimes).acquire({ owner: "benchmark", namespace: "tasks" });
    const backend = yield* makeOwnedBackend({
        ir: ontology,
        mutators: {},
        history: { maxCommits: 64 },
    }).pipe(Effect.provideService(Runtime, owner));
    const load = performance.now();
    for (const [type, { count: total }] of Object.entries(description.objects)) {
        for (let i = 0; i < total; i += 500)
            yield* backend.storage.transaction((tx) =>
                Effect.gen(function* () {
                    for (const row of data.rows(type, i, Math.min(total, i + 500))) yield* tx.put(type, row);
                })
            );
    }
    record("generateAndStore", load);
    let expected = Array.from({ length: limit }, (_, i) => data.key("Task", count - 1 - i));
    const read = Effect.gen(function* () {
        const value = yield* backend.query(board.document);
        deepStrictEqual(
            (board.unwrap(value) as readonly { Id: string }[]).map((row) => row.Id),
            expected
        );
    });
    const finite = Effect.fnUntraced(function* (phase: string, n: number) {
        for (let sample = 0; sample < n; sample++) {
            const start = performance.now();
            yield* read;
            record(phase, start);
        }
    });
    yield* finite("firstQuery", 1);
    yield* finite("repeatQuery", samples);
    const start = performance.now();
    const opened = yield* backend.subscribe!(objectDocument(selection));
    const pull = yield* Stream.toPull(opened.frames);
    const installed = new Set<string | number>();
    const batches: number[] = [];
    const receive = Effect.gen(function* () {
        let changes = 0;
        for (;;) {
            for (const frame of yield* pull) {
                for (const change of frame.changes) {
                    if (change.kind === "remove" && change.ref.kind === "base")
                        installed.delete(change.ref.key);
                    else if (change.kind === "put" && change.record.kind === "base")
                        installed.add(change.record.key);
                    changes++;
                }
                if (frame.end) {
                    yield* opened.acknowledge(frame);
                    deepStrictEqual(installed, new Set(expected));
                    batches.push(changes);
                    return;
                }
            }
        }
    });
    yield* receive;
    record("firstDelivery", start);
    const displace = Effect.fnUntraced(function* (phase: string, offset: number) {
        for (let sample = 0; sample < samples; sample++) {
            const index = (offset + sample) % count;
            const row = data.row("Task", index);
            const timestamp = Temporal.Instant.fromEpochMilliseconds(
                startMs + (count + offset + sample) * 1000
            );
            expected = [
                data.key("Task", index),
                ...expected.filter((key) => key !== data.key("Task", index)),
            ].slice(0, limit);
            const before = performance.now();
            yield* backend.storage.transaction((tx) =>
                tx.put("Task", { ...row, CreatedDate: timestamp, LastModifiedDate: timestamp })
            );
            record("commit", before);
            const committed = performance.now();
            yield* receive;
            record(phase, committed);
        }
    });
    yield* displace("refresh", 0);
    const prepare = performance.now();
    const subset = yield* backend.query(selection);
    record("subsetRead", prepare);
    deepStrictEqual(
        subset.rows.map((row) => row.key),
        expected
    );
    yield* finite("queryAfterSubset", samples);
    yield* displace("refreshAfterSubset", samples);
    yield* read;
    console.log(
        JSON.stringify({
            node: process.version,
            storage,
            peakRssMiB: Math.round(process.resourceUsage().maxRSS / 1024),
            seed,
            count,
            users,
            samples,
            limit,
            batches,
            ms: Object.fromEntries(
                [...timings].map(([name, times]) => [name, times.map((t) => Number(t.toFixed(2)))])
            ),
        })
    );
});
const directory = storage === "sqlite" ? await mkdtemp(join(tmpdir(), "seed-ontology-")) : undefined;
try {
    await Effect.runPromise(
        benchmark.pipe(
            Effect.scoped,
            Effect.provide(
                directory ? nodeRuntime({ dataDirectory: directory }) : Runtimes.layer(MemoryRuntime.layer)
            ),
            Effect.timeout("30 minutes")
        )
    );
} finally {
    if (directory) await rm(directory, { recursive: true, force: true });
}
