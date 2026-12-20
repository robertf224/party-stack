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
const label = ["entries", "multiEntry"] as const;
const pageSize = 101;
export const sizes = [10_000, 100_000] as const;
export const iterations = 40;
export const warmupIterations = 3;
export async function measure(
    count: (typeof sizes)[number],
    sample: (operation: string, run: () => Promise<void>) => Promise<void>
) {
    const scope = Scope.makeUnsafe();
    const names = label.map((layout) => layout + crypto.randomUUID());
    try {
        const stores = await Effect.runPromise(
            Effect.forEach(names, (databaseName, i) =>
                make({ databaseName, indexLayout: label[i] }).pipe(
                    Scope.provide(scope),
                    Effect.provideService(IndexedDb.IndexedDb, IndexedDb.make({ indexedDB, IDBKeyRange }))
                )
            )
        );
        for (const db of stores) {
            await Effect.runPromise(db.ensureIndex(rows, { name: "title", field: field("title") }));
            await Effect.runPromise(
                db.ensureIndex(rows, { name: "tags", field: field("tags"), multiEntry: true })
            );
        }
        const write = async (size: number, changed: boolean) => {
            const ms = [0, 0];
            for (let from = 0; from < size; from += 500) {
                const batch = Array.from({ length: 500 }, (_, i) => item(from + i, changed));
                for (const index of from % 1000 ? [0, 1] : [1, 0]) {
                    const at = performance.now();
                    await Effect.runPromise(stores[index]!.putMany(rows, batch));
                    ms[index] = ms[index]! + performance.now() - at;
                }
            }
            console.log(
                JSON.stringify({
                    count,
                    operation: changed ? "update" : "insert",
                    size,
                    entries: ms[0],
                    multiEntry: ms[1],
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
            const times: number[][] = [[], []];
            let n = 0;
            await sample(operation, async () => {
                for (const index of ++n % 2 ? [0, 1] : [1, 0]) {
                    const at = performance.now();
                    const actual = await Effect.runPromise(stores[index]!.query(rows, query));
                    times[index]!.push(performance.now() - at);
                    if (
                        actual.length !== pageSize ||
                        actual.some(({ key, value }, i) => key !== expected(i) || value.id !== key)
                    )
                        throw new Error("Wrong " + label[index] + " page for " + operation);
                }
            });
            const stats = times.map((samples) => {
                const sorted = samples.slice(-iterations).sort((a, b) => a - b);
                return {
                    samples: sorted.length,
                    median: sorted[Math.floor(sorted.length / 2)],
                    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
                };
            });
            console.log(JSON.stringify({ count, operation, entries: stats[0], multiEntry: stats[1] }));
        }
        await write(5000, true);
        for (const store of stores) {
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
        }
    } finally {
        await Effect.runPromise(Scope.close(scope, Exit.void));
        for (const name of names) indexedDB.deleteDatabase(name);
    }
}

/** Time a cold v1 -> v2 open independently of the steady-state comparisons. */
export async function measureUpgrade(count: (typeof sizes)[number]) {
    const databaseName = crypto.randomUUID();
    const open = (indexLayout: (typeof label)[number], scope: Scope.Scope) =>
        Effect.runPromise(
            make({ databaseName, indexLayout }).pipe(
                Scope.provide(scope),
                Effect.provideService(IndexedDb.IndexedDb, IndexedDb.make({ indexedDB, IDBKeyRange }))
            )
        );
    try {
        const original = Scope.makeUnsafe();
        try {
            const db = await open("entries", original);
            await Effect.runPromise(db.ensureIndex(rows, { name: "title", field: field("title") }));
            await Effect.runPromise(
                db.ensureIndex(rows, { name: "tags", field: field("tags"), multiEntry: true })
            );
            for (let from = 0; from < count; from += 500)
                await Effect.runPromise(
                    db.putMany(
                        rows,
                        Array.from({ length: 500 }, (_, i) => item(from + i))
                    )
                );
        } finally {
            await Effect.runPromise(Scope.close(original, Exit.void));
        }
        const used = async () => (await navigator.storage.estimate()).usage;
        const before = await used();
        const scope = Scope.makeUnsafe();
        const start = performance.now();
        let last = start;
        let maxGap = 0;
        const tick = () => {
            const now = performance.now();
            maxGap = Math.max(maxGap, now - last);
            last = now;
        };
        const timer = setInterval(tick, 16);
        try {
            const db = await open("multiEntry", scope);
            tick();
            clearInterval(timer);
            const duration = last - start;
            const after = await used();
            for (let offset = 0; offset < count; offset += 500) {
                const actual = await Effect.runPromise(
                    db.query(rows, {
                        where: contains(field("tags"), "sample"),
                        limit: 500,
                        after: offset ? { key: offset - 1, values: [] } : undefined,
                    })
                );
                if (
                    actual.length !== 500 ||
                    actual.some(
                        ({ key, value }, i) =>
                            key !== i + offset ||
                            value.id !== key ||
                            value.title !== Math.floor((i + offset) / 2500) ||
                            value.notes !== item(i + offset).value.notes ||
                            value.tags.join(",") !== item(i + offset).value.tags.join(",")
                    )
                )
                    throw new Error("Wrong row after v2 conversion");
            }
            const result = await Effect.runPromise(
                db.query(rows, {
                    limit: pageSize,
                    orderBy: [{ field: field("title") }],
                    after: { key: count - pageSize - 1, values: [Math.floor((count - pageSize - 1) / 2500)] },
                })
            );
            if (result.length !== pageSize || result.some(({ key }, i) => key !== count - pageSize + i))
                throw new Error("Wrong title after v2 conversion");
            console.log(JSON.stringify({ count, operation: "upgrade", duration, maxGap, before, after }));
        } finally {
            clearInterval(timer);
            await Effect.runPromise(Scope.close(scope, Exit.void));
        }
    } finally {
        indexedDB.deleteDatabase(databaseName);
    }
}
