import * as IndexedDb from "@effect/platform-browser/IndexedDb";
import { makeOntologyStorage } from "@party-stack/ontology-storage";
import { installModule, retireLayouts } from "@party-stack/ontology-storage/module";
import { applyQuery, contains, eq, field, ilike, not, Table } from "@party-stack/ontology-storage/tables";
import { notesUpgradeFixture } from "@party-stack/ontology-storage/testing";
import { Effect, Exit } from "effect";
import { expect, test, vi } from "vitest";
import { make } from "../tables.js";

const openNative = (databaseName: string) =>
    new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(databaseName);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
const run = <A, E>(operation: Effect.Effect<A, E, IndexedDb.IndexedDb>) =>
    Effect.runPromise(
        operation.pipe(Effect.provideService(IndexedDb.IndexedDb, IndexedDb.make({ indexedDB, IDBKeyRange })))
    );
const rows = Table.make<{ title: string; tags: string[]; rank: number }>({ name: "tagged" });
const seed = (databaseName: string) =>
    run(
        Effect.scoped(
            Effect.gen(function* () {
                const tables = yield* make({ databaseName });
                yield* tables.ensureIndex(rows, { name: "title", field: field("title"), unique: true });
                yield* tables.ensureIndex(rows, { name: "tags", field: field("tags"), multiEntry: true });
                yield* tables.putMany(
                    rows,
                    Array.from({ length: 257 }, (_, i) => ({
                        key: i,
                        value: { title: "Item " + i, tags: ["x", "y", "x"], rank: i % 8 },
                    }))
                );
                const first = yield* installModule({
                    tables,
                    namespace: "notes",
                    module: notesUpgradeFixture.v1,
                });
                yield* makeOntologyStorage(first.model, tables).put(first.model.objects.Note!, {
                    id: "a",
                    body: "lost response",
                });
            })
        )
    );

export const testIndexedDbUpgrade = () => {
    for (const indexLayout of ["entries", "multiEntry"] as const) {
        test(`two open connections agree through index changes and concurrent writes (${indexLayout})`, async () => {
            const databaseName = crypto.randomUUID();
            try {
                await run(
                    Effect.scoped(
                        Effect.gen(function* () {
                            const migration = yield* make({ databaseName, indexLayout });
                            const writer = yield* make({ databaseName });
                            const values = Array.from({ length: 12 }, (_, i) => ({
                                key: i,
                                value: { title: "v1", tags: ["a", "a"], rank: i },
                            }));
                            yield* writer.putMany(rows, values);
                            const index = { name: "tags", field: field("tags"), multiEntry: true };
                            const byTag = { where: contains(field("tags"), "a") };
                            const shifted = values.map(({ key, value }) => ({
                                key,
                                value: { ...value, tags: key % 2 ? ["b"] : ["a"] },
                            }));
                            // Either request can start first. Once both commit, the prior
                            // writer must see the index and its complete new membership.
                            yield* Effect.all(
                                [migration.ensureIndex(rows, index), writer.putMany(rows, shifted)],
                                { concurrency: 2 }
                            );
                            expect(yield* writer.indexes(rows)).toMatchObject([index]);
                            expect(yield* writer.query(rows, byTag)).toEqual(applyQuery(shifted, byTag));
                            yield* Effect.all(
                                [migration.dropIndex(rows, "tags"), writer.putMany(rows, values)],
                                { concurrency: 2 }
                            );
                            expect(yield* writer.indexes(rows)).toEqual([]);
                            expect(yield* writer.query(rows, byTag)).toEqual(values);
                            // Reuse the name for a different field. Old entries must not
                            // leak back into existence when a new definition is published.
                            yield* migration.ensureIndex(rows, { name: "tags", field: field("title") });
                            expect(yield* writer.query(rows, { where: eq(field("title"), "a") })).toEqual([]);
                            const changed = { title: "a", tags: [], rank: 6 };
                            yield* writer.put(rows, 6, changed);
                            expect(yield* migration.query(rows, { where: eq(field("title"), "a") })).toEqual([
                                { key: 6, value: changed },
                            ]);
                        })
                    )
                );
            } finally {
                indexedDB.deleteDatabase(databaseName);
            }
        });
    }

    test("v2 indexes only actual strings for folded search and preserves other scalar keys", async () => {
        const databaseName = crypto.randomUUID();
        const table = Table.make<{ value?: string | number | boolean | null }>({ name: "mixed" });
        const input = [undefined, null, 1, false, 0, "", "Ab", "abC"].map((value, key) => ({
            key,
            value: { value },
        }));
        const column = field("value");
        const prefix = ilike(column, "a%");
        try {
            await run(
                Effect.scoped(
                    Effect.gen(function* () {
                        const tables = yield* make({ databaseName, indexLayout: "multiEntry" });
                        yield* tables.putMany(table, input);
                        yield* tables.ensureIndex(table, { name: "value", field: column });
                        for (const where of [
                            prefix,
                            not(prefix),
                            eq(column, undefined),
                            eq(column, null),
                            eq(column, 1),
                            eq(column, false),
                        ])
                            expect(yield* tables.query(table, { where })).toEqual(
                                applyQuery(input, { where })
                            );
                        yield* tables.putMany(table, [
                            { key: 6, value: { value: false } },
                            { key: 0, value: { value: "Another" } },
                        ]);
                        expect((yield* tables.query(table, { where: prefix })).map((r) => r.key)).toEqual([
                            0, 7,
                        ]);
                    })
                )
            );
            const db = await openNative(databaseName);
            try {
                expect(db.objectStoreNames.contains("entries")).toBe(false);
                const index = db.transaction("rows").objectStore("rows").index("projections");
                const count = await new Promise<number>((resolve, reject) => {
                    const result = index.count(IDBKeyRange.bound([table.name], [table.name, []]));
                    result.onsuccess = () => resolve(result.result);
                    result.onerror = () => reject(result.error);
                });
                // Every row has its normal key, only three are strings.
                expect(count).toBe(input.length + 3);
            } finally {
                db.close();
            }
        } finally {
            indexedDB.deleteDatabase(databaseName);
        }
    });

    test("multi-page conversion, unique conflicts, new logical indexes and a module rename survive reopening", async () => {
        const databaseName = crypto.randomUUID();
        try {
            await seed(databaseName);
            await run(
                Effect.scoped(
                    Effect.gen(function* () {
                        const tables = yield* make({ databaseName, indexLayout: "multiEntry" });
                        expect(
                            (yield* tables.query(rows, {
                                where: contains(field("tags"), "y"),
                                limit: 3,
                                after: { key: 253, values: [] },
                            })).map((r) => r.key)
                        ).toEqual([254, 255, 256]);
                        expect(
                            (yield* tables.query(rows, { where: ilike(field("title"), "item 256") })).map(
                                (r) => r.key
                            )
                        ).toEqual([256]);
                        yield* tables.transaction((tx) =>
                            Effect.gen(function* () {
                                const conflict = yield* Effect.exit(
                                    tx.ensureIndex(rows, { name: "rank", field: field("rank"), unique: true })
                                );
                                expect(Exit.isFailure(conflict)).toBe(true);
                                yield* tx.ensureIndex(rows, { name: "rank", field: field("rank") });
                                expect(yield* tx.query(rows, { where: eq(field("rank"), 0) })).toHaveLength(
                                    33
                                );
                                expect(
                                    Exit.isFailure(
                                        yield* Effect.exit(
                                            tx.put(rows, 258, { title: "Item 1", tags: [], rank: 1 })
                                        )
                                    )
                                ).toBe(true);
                                yield* tx.dropIndex(rows, "tags");
                                yield* tx.ensureIndex(rows, {
                                    name: "tags",
                                    field: field("tags"),
                                    multiEntry: true,
                                });
                                yield* tx.delete(rows, 1);
                                yield* tx.put(rows, 2, { title: "Item 1", tags: [], rank: 7 });
                            })
                        );
                        yield* installModule({
                            tables,
                            namespace: "notes",
                            module: notesUpgradeFixture.contentAndPins,
                        });
                        yield* retireLayouts({ tables, namespace: "notes", throughGeneration: 1 });
                    })
                )
            );
            // A legacy client that explicitly asks for v1 must not write
            // stale separate entries or erase the row's native projections.
            expect(
                Exit.isFailure(
                    await run(Effect.exit(Effect.scoped(make({ databaseName, indexLayout: "entries" }))))
                )
            ).toBe(true);
            await run(
                Effect.scoped(
                    Effect.gen(function* () {
                        const tables = yield* make({ databaseName });
                        const { model } = yield* installModule({
                            tables,
                            namespace: "notes",
                            module: notesUpgradeFixture.contentAndPins,
                        });
                        expect(
                            yield* makeOntologyStorage(model, tables).get(model.objects.Note!, "a")
                        ).toEqual({ id: "a", content: "lost response", pinned: false });
                        expect(
                            yield* tables.query(rows, { where: contains(field("tags"), "x") })
                        ).toHaveLength(255);
                        expect(
                            (yield* tables.query(rows, { where: eq(field("title"), "Item 1") })).map(
                                (r) => r.key
                            )
                        ).toEqual([2]);
                    })
                )
            );
        } finally {
            indexedDB.deleteDatabase(databaseName);
        }
    }, 30_000);
    test("a blocked or interrupted upgrade does not publish a partial native index", async () => {
        const databaseName = crypto.randomUUID();
        await seed(databaseName);
        const upgrade = () =>
            run(Effect.exit(Effect.scoped(make({ databaseName, indexLayout: "multiEntry" }))));
        const blocker = await openNative(databaseName);
        try {
            expect(Exit.isFailure(await upgrade())).toBe(true);
        } finally {
            blocker.close();
        }
        const checkOld = async () => {
            const old = await openNative(databaseName);
            try {
                expect(old.version).toBe(1);
                expect(old.transaction("rows").objectStore("rows").indexNames.contains("projections")).toBe(
                    false
                );
            } finally {
                old.close();
            }
            await run(
                Effect.scoped(
                    Effect.gen(function* () {
                        const tables = yield* make({ databaseName });
                        expect(
                            yield* tables.query(rows, { where: contains(field("tags"), "y") })
                        ).toHaveLength(257);
                    })
                )
            );
        };
        await checkOld();
        let pages = 0;
        const original = IDBObjectStore.prototype.getAll;
        const abort = vi.spyOn(IDBObjectStore.prototype, "getAll").mockImplementation(function (
            this: IDBObjectStore,
            ...args
        ) {
            const request = original.apply(this, args);
            if (this.transaction.mode === "versionchange" && this.name === "rows" && ++pages === 2)
                this.transaction.abort();
            return request;
        });
        try {
            expect(Exit.isFailure(await upgrade())).toBe(true);
            expect(pages).toBe(2);
        } finally {
            abort.mockRestore();
        }
        await checkOld();
        const put = IDBObjectStore.prototype.put;
        let writes = 0;
        const tracker = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
            this: IDBObjectStore,
            ...args
        ) {
            if (
                this.transaction.mode === "versionchange" &&
                this.name === "rows" &&
                args[0].table === rows.name
            )
                writes++;
            return put.apply(this, args);
        });
        try {
            expect(Exit.isSuccess(await upgrade())).toBe(true);
            // title, folded title and two distinct tags still need just one native write per row.
            expect(writes).toBe(257);
            const converted = await openNative(databaseName);
            try {
                expect(converted.objectStoreNames.contains("entries")).toBe(false);
            } finally {
                converted.close();
            }
        } finally {
            tracker.mockRestore();
            indexedDB.deleteDatabase(databaseName);
        }
    }, 30_000);
};
