// node scripts/checkpoint-latency.mjs [rows] [iterations]
// Cold subscribers to a selective suffix query. No index can seek this
// predicate directly. Time the query separately from seeding and writes.
import { deepStrictEqual, ok } from "node:assert/strict";
import { objectDocument } from "@party-stack/ontology-backend/query";
import { materializeQuery } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { Type } from "@party-stack/ontology-spec";
import { make as memoryTables } from "@party-stack/ontology-storage/memory/tables";
import { Table, field, like } from "@party-stack/ontology-storage/tables";
import { Effect, Stream } from "effect";
import { replicaController } from "../lib/internal.js";
import { makeReplica } from "../lib/service.js";

const [size = 100_000, iterations = 5] = process.argv.slice(2).map(Number);
ok(Number.isSafeInteger(size) && size >= 1000 && Number.isSafeInteger(iterations) && iterations >= 1);
const ir = {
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
const base = Table.make({ name: JSON.stringify(["replica", namespace, "base:Reading"]) });
const query = objectDocument(
    objectSubset("Reading", {
        where: like(field("description"), "%: revisit"),
        orderBy: [{ field: field("id") }],
    }),
    ["id"]
);
const id = (i) => String(i).padStart(9, "0");
const row = (i, review) => ({
    id: id(i),
    description: "Observation " + i + (review ? ": revisit" : ": closed"),
    notes: "R".repeat(256 + (i % 128)),
});
const metrics = {};
const median = (durations) => durations.toSorted((a, b) => a - b)[Math.floor(durations.length / 2)];
await Effect.runPromise(
    Effect.scoped(
        Effect.gen(function* () {
            const data = yield* memoryTables();
            let scans = 0,
                lookups = 0;
            const tables = {
                ...data,
                read: (body) =>
                    data.read((tx) =>
                        body({
                            ...tx,
                            query: (table, ...args) => {
                                if (table.name === base.name) scans++;
                                return tx.query(table, ...args);
                            },
                            getMany: (table, keys) => {
                                if (table.name === base.name) lookups += keys.length;
                                return tx.getMany(table, keys);
                            },
                        })
                    ),
            };
            const backend = yield* ownedFixture({
                ir,
                namespace: "survey-origin",
                tables: yield* memoryTables(),
                mutators: {},
            });
            const open = () => makeReplica({ namespace, ir, live: false, backend, tables });
            const selected = new Set();
            const period = Math.floor(size / 100);
            const owner = yield* open();
            const kernel = replicaController(owner);
            for (let start = 0; start < size; start += 1000) {
                const chunk = Array.from({ length: Math.min(size - start, 1000) }, (_, offset) => {
                    const i = start + offset;
                    if (i % period === 0) selected.add(id(i));
                    return { key: id(i), value: row(i, i % period === 0) };
                });
                yield* data.putMany(base, chunk);
            }
            const run = Effect.fnUntraced(function* (checkpoint) {
                scans = 0;
                lookups = 0;
                const t = performance.now();
                const [page] = yield* Effect.scoped(
                    materializeQuery(owner.liveQuery(query, { readFrom: "local", checkpoint })).pipe(
                        Stream.take(1),
                        Stream.runCollect
                    )
                );
                const ms = performance.now() - t;
                deepStrictEqual(
                    page.rows.map((r) => r.id),
                    [...selected].sort()
                );
                return { ms: Number(ms.toFixed(2)), scans, lookups };
            });
            metrics.first = yield* run(true);
            const samples = [];
            for (let j = 0; j < iterations; j++) {
                const remove = (j * period) % size,
                    add = remove + 1;
                selected.delete(id(remove));
                selected.add(id(add));
                yield* kernel.localTransaction((tx) =>
                    tx.putMany(base, [
                        { key: id(remove), value: row(remove, false) },
                        { key: id(add), value: row(add, true) },
                    ])
                );
                const cached = yield* run(true);
                const scan = yield* run(false);
                ok(cached.scans === 0 && scan.scans > 0);
                samples.push({ cached, scan });
            }
            console.log(
                JSON.stringify({
                    size,
                    iterations,
                    ...metrics,
                    cacheMedian: median(samples.map((x) => x.cached.ms)),
                    scanMedian: median(samples.map((x) => x.scan.ms)),
                    samples,
                })
            );
        })
    )
);
