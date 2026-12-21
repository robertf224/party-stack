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
const seedInline = (databaseName: string) =>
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

// Create the earlier on-disk formats independently of the driver's open path.
// Only the raw data and definitions are shared. v1 kept each projected tuple
// separately, while v2 always stored projections on the payload record.
const seed = async (databaseName: string, version = 1) => {
    const temp = crypto.randomUUID();
    await seedInline(temp);
    const original = await openNative(temp);
    const read = (name: string) =>
        new Promise<
            { table: string; key: string; data: string; projections?: [string, string, string, string][] }[]
        >((resolve, reject) => {
            const req = original.transaction(name).objectStore(name).getAll();
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    const [contents, definitions] = await Promise.all([read("rows"), read("definitions")]);
    original.close();
    indexedDB.deleteDatabase(temp);
    await new Promise<void>((resolve, reject) => {
        const req = indexedDB.open(databaseName, version);
        req.onupgradeneeded = () => {
            const db = req.result;
            const data = db.createObjectStore("rows", { keyPath: ["table", "key"] });
            data.createIndex("table", "table");
            const metadata = db.createObjectStore("definitions", { keyPath: ["table", "name"] });
            metadata.createIndex("table", "table");
            for (const entry of definitions) metadata.put(entry);
            if (version === 2) {
                data.createIndex("projections", "projections", { multiEntry: true });
                for (const row of contents) data.put(row);
            } else {
                const entries = db.createObjectStore("entries", {
                    keyPath: ["table", "index", "value", "key"],
                });
                entries.createIndex("row", ["table", "index", "key"]);
                for (const { projections, ...row } of contents) {
                    data.put(row);
                    for (const [table, index, value, key] of projections ?? [])
                        entries.put({ table, index, value, key });
                }
            }
        };
        req.onsuccess = () => {
            req.result.close();
            resolve();
        };
        req.onerror = () => reject(req.error);
    });
};

export const testIndexedDbUpgrade = () => {
    test(`two open connections agree through index changes and concurrent writes`, async () => {
        const databaseName = crypto.randomUUID();
        try {
            await run(
                Effect.scoped(
                    Effect.gen(function* () {
                        const migration = yield* make({ databaseName });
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
                        yield* Effect.all([migration.dropIndex(rows, "tags"), writer.putMany(rows, values)], {
                            concurrency: 2,
                        });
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

    test("late unique and membership indexes avoid rewriting wide rows and cannot survive a clear", async () => {
        const databaseName = crypto.randomUUID();
        try {
            await run(
                Effect.scoped(
                    Effect.gen(function* () {
                        const db = yield* make({ databaseName });
                        const title = "long".repeat(4096);
                        yield* db.ensureIndex(rows, { name: "inline", field: field("title") });
                        yield* db.putMany(
                            rows,
                            Array.from({ length: 140 }, (_, key) => ({
                                key,
                                value: { title, tags: ["a", "b", "a"], rank: key },
                            }))
                        );
                        const put = vi.spyOn(IDBObjectStore.prototype, "put");
                        try {
                            yield* db.ensureIndex(rows, { name: "rank", field: field("rank"), unique: true });
                            yield* db.ensureIndex(rows, {
                                name: "tags",
                                field: field("tags"),
                                multiEntry: true,
                            });
                            expect(
                                put.mock.calls.filter(([v]) => v.table === rows.name && v.data !== undefined)
                            ).toHaveLength(0);
                            // Compare both pages, including a value-only change with equal cardinality
                            // and an emptied list. Unchanged records require no auxiliary writes.
                            put.mockClear();
                            yield* db.putMany(
                                rows,
                                Array.from({ length: 140 }, (_, key) => ({
                                    key,
                                    value: {
                                        title: "edited",
                                        rank: key,
                                        tags: key === 1 ? ["a", "c"] : key === 129 ? [] : ["a", "b"],
                                    },
                                }))
                            );
                            expect(
                                put.mock.calls.filter(([v]) => Array.isArray(v.table)).map(([v]) => v.key)
                            ).toHaveLength(2);
                            expect(
                                (yield* db.query(rows, { where: contains(field("tags"), "c") })).map(
                                    (r) => r.key
                                )
                            ).toEqual([1]);
                            expect(
                                yield* db.query(rows, { where: contains(field("tags"), "b") })
                            ).toHaveLength(138);
                        } finally {
                            put.mockRestore();
                        }
                    })
                )
            );
            await run(
                Effect.scoped(
                    Effect.gen(function* () {
                        const db = yield* make({ databaseName });
                        yield* db.transaction((tx) =>
                            Effect.gen(function* () {
                                yield* tx.deleteMany!(rows, [0, 1, 2, 1]);
                                yield* tx.put(rows, 42, { title: "short", tags: [], rank: 0 });
                                expect(
                                    yield* tx.query(rows, { where: contains(field("tags"), "b") })
                                ).toHaveLength(135);
                                yield* tx.clear(rows);
                                yield* tx.put(rows, 999, { title: "short", tags: ["a"], rank: 0 });
                                expect(
                                    yield* tx.query(rows, { where: contains(field("tags"), "b") })
                                ).toEqual([]);
                                expect(
                                    (yield* tx.query(rows, { where: eq(field("rank"), 0) })).map((r) => r.key)
                                ).toEqual([999]);
                            })
                        );
                    })
                )
            );
            const native = await openNative(databaseName);
            try {
                const total = await new Promise<number>((resolve, reject) => {
                    const r = native.transaction("rows").objectStore("rows").count();
                    r.onsuccess = () => resolve(r.result);
                    r.onerror = () => reject(r.error);
                });
                expect(total).toBe(3); // One payload plus the two late projections
            } finally {
                native.close();
            }
        } finally {
            indexedDB.deleteDatabase(databaseName);
        }
    }, 30000);

    test("Native multiEntry indexes only actual strings for folded search and preserves other scalar keys", async () => {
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
                        const tables = yield* make({ databaseName });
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

    test.each([1, 2])(
        "v%s conversion, unique conflicts, new logical indexes and a module rename survive reopening",
        async (version) => {
            const databaseName = crypto.randomUUID();
            try {
                await seed(databaseName, version);
                await run(
                    Effect.scoped(
                        Effect.gen(function* () {
                            const tables = yield* make({ databaseName });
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
                                        tx.ensureIndex(rows, {
                                            name: "rank",
                                            field: field("rank"),
                                            unique: true,
                                        })
                                    );
                                    expect(Exit.isFailure(conflict)).toBe(true);
                                    yield* tx.ensureIndex(rows, { name: "rank", field: field("rank") });
                                    expect(
                                        yield* tx.query(rows, { where: eq(field("rank"), 0) })
                                    ).toHaveLength(33);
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
                for (const prior of [1, 2]) {
                    const result = await new Promise<string>((resolve, reject) => {
                        const req = indexedDB.open(databaseName, prior);
                        req.onsuccess = () => {
                            req.result.close();
                            reject(new Error("Old writer reopened"));
                        };
                        req.onerror = () => resolve(req.error!.name);
                    });
                    expect(result).toBe("VersionError");
                }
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
        },
        30_000
    );
    test("a blocked or interrupted upgrade does not publish a partial native index", async () => {
        const databaseName = crypto.randomUUID();
        await seed(databaseName);
        const upgrade = () => run(Effect.exit(Effect.scoped(make({ databaseName }))));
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
            const untouched = await openNative(databaseName);
            try {
                const count = await new Promise<number>((resolve, reject) => {
                    const req = untouched
                        .transaction("entries")
                        .objectStore("entries")
                        .count(IDBKeyRange.bound([rows.name, "tags"], [rows.name, "tags", []]));
                    req.onsuccess = () => resolve(req.result);
                    req.onerror = () => reject(req.error);
                });
                expect(count).toBe(257 * 2);
            } finally {
                untouched.close();
            }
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
