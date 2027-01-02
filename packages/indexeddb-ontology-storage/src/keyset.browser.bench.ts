import * as IndexedDb from "@effect/platform-browser/IndexedDb";
import { Table, field, type Query } from "@party-stack/ontology-storage/tables";
import { Effect, Exit, Scope } from "effect";
import { test } from "vite-plus/test";
import { make } from "./tables.js";

// Each title has thousands of ties. Read at 90% depth without retaining the
// preceding pages. The independent expected order follows the input generator.
for (const count of [10_000, 100_000]) {
    test(`keyset / ${count} local rows`, async ({ bench }) => {
        const scope = Scope.makeUnsafe();
        const databaseName = "seek-" + crypto.randomUUID();
        try {
            const tables = await Effect.runPromise(
                make({ databaseName }).pipe(
                    Scope.provide(scope),
                    Effect.provideService(IndexedDb.IndexedDb, IndexedDb.make({ indexedDB, IDBKeyRange }))
                )
            );
            const rows = Table.make<{ id: number; title: number; notes: string }>({
                name: "Survey",
                keyField: "id",
            });
            const start = count * 0.9;
            const n = 101;
            const loadStart = performance.now();
            await Effect.runPromise(
                Effect.gen(function* () {
                    yield* tables.ensureIndex(rows, { name: "title", field: field("title") });
                    for (let from = 0; from < count; from += 500) {
                        yield* tables.putMany(
                            rows,
                            Array.from({ length: 500 }, (_, i) => {
                                const id = from + i;
                                return {
                                    key: id,
                                    value: {
                                        id,
                                        title: Math.floor(id / 2500),
                                        notes: String(id).padStart(512 + (id % 1024), "x"),
                                    },
                                };
                            })
                        );
                    }
                })
            );
            console.log(JSON.stringify({ count, setupMs: Math.round(performance.now() - loadStart) }));
            const orderBy = [{ field: field("title") }, { field: field("id") }];
            const cases: Record<string, Query> = {
                byKey: { limit: n, after: { key: start, values: [] } },
                byTitle: {
                    orderBy,
                    limit: n,
                    after: { key: start, values: [Math.floor(start / 2500), start] },
                },
            };
            for (const [label, query] of Object.entries(cases)) {
                const read = () => Effect.runPromise(tables.query(rows, query));
                const actual = await read();
                if (
                    actual.length !== n ||
                    actual.some(({ value, key }, i) => key !== start + i + 1 || value.id !== key)
                )
                    throw new Error("Wrong page for " + label);
                const samples: number[] = [];
                await bench(label, async () => {
                    const start = performance.now();
                    await read();
                    samples.push(performance.now() - start);
                }).run({
                    iterations: 20,
                    time: 350,
                    warmupTime: 100,
                    warmupIterations: 3,
                });
                // Emit samples as well as Vitest metrics for headless test reporters.
                const last = samples.slice(-20).sort((a, b) => a - b);
                console.log(
                    JSON.stringify({
                        count,
                        label,
                        samples: last.length,
                        medianMs: last[Math.floor(last.length / 2)],
                        p95Ms: last[Math.ceil(last.length * 0.95) - 1],
                    })
                );
            }
        } finally {
            await Effect.runPromise(Scope.close(scope, Exit.void));
            indexedDB.deleteDatabase(databaseName);
        }
    }, 480000);
}
