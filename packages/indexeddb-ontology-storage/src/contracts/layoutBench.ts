import * as IndexedDb from "@effect/platform-browser/IndexedDb";
import { contains, field, Table, type Query } from "@party-stack/ontology-storage/tables";
import { Effect, Exit, Scope } from "effect";
import { make } from "../tables.js";

const rows = Table.make<{ id: number; title: number; tags: string[]; notes: string }>({
    name: "Survey",
    keyField: "id",
});
const item = (id: number, changed = false) => ({
    key: id,
    value: {
        id,
        title: changed ? -1 : Math.floor(id / 2500),
        tags: [changed ? "changed" : "sample", "group" + (id % 5), "group" + (id % 5)],
        notes: String(id).padStart(512 + (id % 1024), "x"),
    },
});

const pageSize = 101;
export const sizes = [10_000, 100_000] as const;
export const iterations = 40;
export const warmupIterations = 3;
export async function measure(
    count: (typeof sizes)[number],
    sample: (operation: string, run: () => Promise<void>) => Promise<void>
) {
    const scope = Scope.makeUnsafe();
    const databaseName = crypto.randomUUID();
    try {
        const store = await Effect.runPromise(
            make({ databaseName }).pipe(
                Scope.provide(scope),
                Effect.provideService(IndexedDb.IndexedDb, IndexedDb.make({ indexedDB, IDBKeyRange }))
            )
        );
        await Effect.runPromise(store.ensureIndex(rows, { name: "title", field: field("title") }));
        await Effect.runPromise(
            store.ensureIndex(rows, { name: "tags", field: field("tags"), multiEntry: true })
        );
        const write = async (size: number, changed: boolean) => {
            const start = performance.now();
            for (let from = 0; from < size; from += 500)
                await Effect.runPromise(
                    store.putMany(
                        rows,
                        Array.from({ length: 500 }, (_, i) => item(from + i, changed))
                    )
                );
            console.log(
                JSON.stringify({
                    count,
                    operation: changed ? "update" : "insert",
                    size,
                    ms: performance.now() - start,
                })
            );
        };
        await write(count, false);
        const boundary = count * 0.9;
        const cases: Record<string, [Query, (i: number) => number]> = {
            order: [
                {
                    orderBy: [{ field: field("title") }],
                    limit: pageSize,
                    after: { key: boundary, values: [Math.floor(boundary / 2500)] },
                },
                (i) => boundary + i + 1,
            ],
            membership: [
                {
                    where: contains(field("tags"), "group0"),
                    limit: pageSize,
                    after: { key: boundary, values: [] },
                },
                (i) => boundary + 5 * (i + 1),
            ],
        };
        for (const [operation, [query, expected]] of Object.entries(cases)) {
            const times: number[] = [];
            await sample(operation, async () => {
                const start = performance.now();
                const result = await Effect.runPromise(store.query(rows, query));
                times.push(performance.now() - start);
                if (
                    result.length !== pageSize ||
                    result.some(({ key, value }, i) => key !== expected(i) || value.id !== key)
                )
                    throw new Error("Wrong page for " + operation);
            });
            const sorted = times.slice(-iterations).sort((a, b) => a - b);
            console.log(
                JSON.stringify({
                    count,
                    operation,
                    samples: sorted.length,
                    median: sorted[Math.floor(sorted.length / 2)],
                    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
                })
            );
        }
        await write(5000, true);
        for (const [tag, start, length] of [
            ["changed", 0, 5000],
            ["sample", 5000, count - 5000],
        ] as const) {
            let read = 0;
            while (read < length) {
                const actual = await Effect.runPromise(
                    store.query(rows, {
                        where: contains(field("tags"), tag),
                        limit: 500,
                        after: read ? { key: start + read - 1, values: [] } : undefined,
                    })
                );
                if (
                    !actual.length ||
                    actual.some(
                        ({ key, value }, i) =>
                            key !== start + read + i || key !== value.id || !value.tags.includes(tag)
                    )
                )
                    throw new Error("Bad index after update");
                read += actual.length;
            }
            if (
                read !== length ||
                (
                    await Effect.runPromise(
                        store.query(rows, {
                            where: contains(field("tags"), tag),
                            limit: 1,
                            after: { key: start + length - 1, values: [] },
                        })
                    )
                ).length
            )
                throw new Error("Wrong cardinality after update");
        }
    } finally {
        await Effect.runPromise(Scope.close(scope, Exit.void));
        indexedDB.deleteDatabase(databaseName);
    }
}

/** Include a late-created index, wide unindexed text, and edits that keep the indexed values. */
export async function measureChurn() {
    for (const width of [1024, 16384]) {
        const databaseName = crypto.randomUUID();
        const scope = Scope.makeUnsafe();
        const count = 10000;
        const stats: Record<string, number> = {};
        try {
            const db = await Effect.runPromise(
                make({ databaseName }).pipe(
                    Scope.provide(scope),
                    Effect.provideService(IndexedDb.IndexedDb, IndexedDb.make({ indexedDB, IDBKeyRange }))
                )
            );
            const timed = async (name: string, run: () => Promise<unknown>) => {
                const start = performance.now();
                await run();
                stats[name] = performance.now() - start;
            };
            const batch = (start: number, changed: boolean) =>
                Array.from({ length: 250 }, (_, i) => {
                    const row = item(start + i);
                    row.value.notes =
                        (changed ? "after " : "before ") + String(row.key).padStart(width, "ab");
                    return row;
                });
            await timed("insert", async () => {
                for (let i = 0; i < count; i += 250)
                    await Effect.runPromise(db.putMany(rows, batch(i, false)));
            });
            await timed("build", () =>
                Effect.runPromise(db.ensureIndex(rows, { name: "title", field: field("title") }))
            );
            await timed("buildTags", () =>
                Effect.runPromise(
                    db.ensureIndex(rows, { name: "tags", field: field("tags"), multiEntry: true })
                )
            );
            await timed("edit", async () => {
                for (let i = 0; i < 1000; i += 250) await Effect.runPromise(db.putMany(rows, batch(i, true)));
            });
            const verify = async () => {
                const result = await Effect.runPromise(
                    db.query(rows, { where: contains(field("tags"), "group0"), limit: 101 })
                );
                if (
                    result.length !== 101 ||
                    result.some(({ key, value }, i) => key !== 5 * i || !value.notes.startsWith("after"))
                )
                    throw new Error("incorrect membership");
            };
            await verify();
            await timed("drop", () => Effect.runPromise(db.dropIndex(rows, "title")));
            await verify();
            console.log(JSON.stringify({ width, count, stats }));
        } finally {
            await Effect.runPromise(Scope.close(scope, Exit.void));
            indexedDB.deleteDatabase(databaseName);
        }
    }
}
