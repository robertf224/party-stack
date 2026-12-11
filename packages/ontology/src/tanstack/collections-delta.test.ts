import { Table } from "@party-stack/ontology-storage/tables";
import { IR, whenSyncAccepted, type LoadSubsetOptions } from "@tanstack/db";
import { Effect, Queue, Stream } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { persistedCollectionOptions, scopedCollection } from "./collections.js";
import { getCollectionDemands } from "./diagnostics.js";

type Row = { id: string; value: string };
type Batch = { reset: boolean; rows: readonly { key: string; value: Row }[]; removed: readonly string[] };
const snapshot = (...rows: Row[]): Batch => ({
    reset: true,
    rows: rows.map((value) => ({ key: value.id, value })),
    removed: [],
});
const point = (id: string): LoadSubsetOptions => ({
    where: new IR.Func("eq", [new IR.PropRef(["id"]), new IR.Value(id)]),
});
const fixture = Effect.fnUntraced(function* (
    initial: (subset: LoadSubsetOptions) => Batch | undefined,
    holdCommit?: () => Promise<void> | undefined
) {
    const observers = new Map<LoadSubsetOptions, Queue.Enqueue<Batch>>();
    const deliveries = new Map<LoadSubsetOptions, number>();
    let commits = 0;
    const config = yield* persistedCollectionOptions({
        id: "delta-reconciliation",
        getKey: (row: Row) => row.id,
        primaryKey: "id",
        changes: Stream.never,
        load: Effect.succeed([]),
        describeSubset: (subset) => ({ objectType: "Item", requested: subset }),
        observe: (subset) =>
            Stream.callback<Batch>((queue) =>
                Effect.acquireRelease(
                    Effect.sync(() => {
                        observers.set(subset, queue);
                        const batch = initial(subset);
                        if (batch) Queue.offerUnsafe(queue, batch);
                    }),
                    () => Effect.sync(() => observers.delete(subset))
                )
            ).pipe(
                Stream.tap(() => Effect.sync(() => deliveries.set(subset, (deliveries.get(subset) ?? 0) + 1)))
            ),
    });
    const sync = config.sync.sync;
    const source = yield* scopedCollection({
        ...config,
        sync: {
            ...config.sync,
            sync: (methods) =>
                sync({
                    ...methods,
                    commit: () => {
                        commits++;
                        const receipt = methods.commit();
                        const held = holdCommit?.();
                        return held ? Promise.resolve(whenSyncAccepted(receipt)).then(() => held) : receipt;
                    },
                }),
        },
    });
    const lease = source.subscribeChanges(() => {});
    yield* Effect.addFinalizer(() => Effect.sync(() => lease.unsubscribe()));
    return {
        source,
        commits: () => commits,
        values: () => source.toArray.map(({ id, value }) => ({ id, value })),
        load: (subset: LoadSubsetOptions) => Promise.resolve(source._sync.loadSubset(subset)),
        ready: (subset: LoadSubsetOptions) =>
            vi.waitFor(() => {
                if (!getCollectionDemands(source).find((demand) => demand.requested === subset)?.ready)
                    throw new Error("The test demand has not settled.");
            }),
        publish: (subset: LoadSubsetOptions, batch: Batch) => {
            const queue = observers.get(subset);
            if (!queue) throw new Error("The test demand is not observing.");
            Queue.offerUnsafe(queue, batch);
        },
        unload: (subset: LoadSubsetOptions) => source._sync.unloadSubset(subset),
        observing: (subset: LoadSubsetOptions) =>
            vi.waitFor(() => {
                if (!observers.has(subset)) throw new Error("The test demand has not started observing.");
            }),
        delivered: (subset: LoadSubsetOptions, count: number) =>
            vi.waitFor(() => {
                if (deliveries.get(subset) !== count) throw new Error("The test batch has not arrived.");
            }),
    };
});

test("irrelevant removal hints from empty demands do not refingerprint another demand's rows", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                let reads = 0;
                const rows = Array.from({ length: 1400 }, (_, index) => ({
                    id: String(index),
                    get value() {
                        reads++;
                        return `Value ${index}`;
                    },
                }));
                const broad = {};
                const current = yield* fixture((subset) =>
                    subset === broad ? snapshot(...rows) : snapshot()
                );
                yield* Effect.promise(() => current.load(broad));
                yield* Effect.promise(() => current.ready(broad));
                const empty = Array.from({ length: 12 }, (_, index) => point(`missing-${index}`));
                for (const subset of empty) {
                    yield* Effect.promise(() => current.load(subset));
                    yield* Effect.promise(() => current.ready(subset));
                }
                const before = current.commits();
                reads = 0;
                for (const subset of empty)
                    current.publish(subset, {
                        reset: false,
                        rows: [],
                        removed: rows.map((row) => row.id),
                    });
                yield* Effect.promise(() => Promise.all(empty.map((subset) => current.delivered(subset, 2))));
                // Settle a final first batch too: empty results must still become
                // ready and reconcile any pending initial publications.
                const barrier = point("barrier");
                yield* Effect.promise(() => current.load(barrier));
                yield* Effect.promise(() => current.ready(barrier));
                expect(reads).toBe(0);
                expect(current.commits()).toBe(before);
                expect(current.source.size).toBe(1400);
            })
        )
    );
});

test("point demand churn fingerprints only changed keys in a large retained collection", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const reads = new Set<string>();
                const row = (index: number) => ({
                    id: String(index),
                    get value() {
                        reads.add(String(index));
                        return `Value ${index}`;
                    },
                });
                const rows = Array.from({ length: 1000 }, (_, index) => row(index));
                const broad = {};
                const bySubset = new Map<LoadSubsetOptions, Batch>([[broad, snapshot(...rows)]]);
                const current = yield* fixture((subset) => bySubset.get(subset) ?? snapshot());
                yield* Effect.promise(() => current.load(broad));
                yield* Effect.promise(() => current.ready(broad));
                expect(current.source.size).toBe(1000);
                reads.clear();
                const selected = new Set<string>();
                for (const index of [10, 20, 30, 40]) {
                    const subset = point(String(index));
                    selected.add(String(index));
                    // An equal row in a new object, as a second read of the replica returns.
                    bySubset.set(subset, snapshot(row(index)));
                    yield* Effect.promise(() => current.load(subset));
                    yield* Effect.promise(() => current.ready(subset));
                    current.unload(subset);
                }
                const barrier = point("missing");
                yield* Effect.promise(() => current.load(barrier));
                yield* Effect.promise(() => current.ready(barrier));
                expect(reads.size).toBeGreaterThan(0);
                expect([...reads].every((key) => selected.has(key))).toBe(true);
                expect(current.source.size).toBe(1000);
            })
        )
    );
});

test("a first load fingerprints no row, and a row offered again as the same object is not read", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                let reads = 0;
                const rows = Array.from({ length: 600 }, (_, index) => ({
                    id: String(index),
                    get value() {
                        reads++;
                        return `Value ${index}`;
                    },
                }));
                const broad = {};
                // The collection fingerprints a row by encoding it with its value codec.
                let encodes = 0;
                const make = Table.make.bind(Table);
                const spy = vi.spyOn(Table, "make").mockImplementation((options) => {
                    const table = make(options);
                    return options.name !== "collection-value"
                        ? table
                        : {
                              ...table,
                              encode: (value) => {
                                  encodes++;
                                  return table.encode(value);
                              },
                          };
                });
                yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
                const fingerprints = () => encodes;
                const current = yield* fixture(() => snapshot(...rows));
                yield* Effect.promise(() => current.load(broad));
                yield* Effect.promise(() => current.ready(broad));
                expect(current.source.size).toBe(600);
                // Nothing was installed to compare with, so no row was encoded to compare it.
                expect(fingerprints()).toBe(0);
                const loaded = reads;
                const before = current.commits();
                // A second demand over the same rows offers the same objects: nothing to compare.
                const again = {};
                yield* Effect.promise(() => current.load(again));
                yield* Effect.promise(() => current.ready(again));
                expect(reads).toBe(loaded);
                expect(fingerprints()).toBe(0);
                expect(current.commits()).toBe(before);
                // An equal row in a new object is compared, each side encoded once, and not
                // rewritten; a different row is rewritten. The later demand's rows win.
                current.publish(again, {
                    reset: false,
                    rows: [
                        { key: "1", value: { id: "1", value: "Value 1" } },
                        { key: "2", value: { id: "2", value: "Changed" } },
                    ],
                    removed: [],
                });
                yield* Effect.promise(() =>
                    vi.waitFor(() => expect(current.source.get("2")?.value).toBe("Changed"))
                );
                expect(current.commits()).toBe(before + 1);
                expect(current.source.get("1")?.value).toBe("Value 1");
                expect(fingerprints()).toBe(4);
                // The rewritten row kept the fingerprint its comparison took: changing it again
                // encodes only the new value.
                current.publish(again, {
                    reset: false,
                    rows: [{ key: "2", value: { id: "2", value: "Changed again" } }],
                    removed: [],
                });
                yield* Effect.promise(() =>
                    vi.waitFor(() => expect(current.source.get("2")?.value).toBe("Changed again"))
                );
                expect(fingerprints()).toBe(5);
            })
        )
    );
});

test("overlapping demand updates, removal and reset preserve the last demand's row", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const first = {},
                    second = {};
                const current = yield* fixture((subset) =>
                    subset === first
                        ? snapshot({ id: "shared", value: "First" }, { id: "first", value: "First only" })
                        : snapshot({ id: "shared", value: "Second" }, { id: "second", value: "Second only" })
                );
                yield* Effect.promise(() => current.load(first));
                yield* Effect.promise(() => current.ready(first));
                yield* Effect.promise(() => current.load(second));
                yield* Effect.promise(() => current.ready(second));
                expect(current.source.get("shared")?.value).toBe("Second");
                current.publish(first, {
                    reset: false,
                    rows: [{ key: "shared", value: { id: "shared", value: "Updated first" } }],
                    removed: [],
                });
                current.unload(second);
                yield* Effect.promise(() =>
                    vi.waitFor(() => {
                        expect(current.source.get("shared")?.value).toBe("Updated first");
                        expect(current.source.has("second")).toBe(false);
                    })
                );
                current.publish(first, snapshot({ id: "replacement", value: "Replacement" }));
                yield* Effect.promise(() =>
                    vi.waitFor(() =>
                        expect(current.values()).toEqual([{ id: "replacement", value: "Replacement" }])
                    )
                );
                current.publish(first, { reset: false, rows: [], removed: ["replacement"] });
                yield* Effect.promise(() => vi.waitFor(() => expect(current.source.size).toBe(0)));
            })
        )
    );
});

test("a new demand interval reconciles retained rows after every first snapshot arrives", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const old = {},
                    first = {},
                    second = {};
                const current = yield* fixture((subset) =>
                    subset === old ? snapshot({ id: "old", value: "Retained" }) : undefined
                );
                yield* Effect.promise(() => current.load(old));
                yield* Effect.promise(() => current.ready(old));
                current.unload(old);
                expect(current.source.get("old")?.value).toBe("Retained");
                const loadingFirst = current.load(first),
                    loadingSecond = current.load(second);
                yield* Effect.promise(() => current.observing(first));
                yield* Effect.promise(() => current.observing(second));
                current.publish(first, snapshot({ id: "first", value: "New" }));
                yield* Effect.promise(() => current.ready(first));
                expect(current.source.has("old")).toBe(true);
                current.publish(second, snapshot());
                yield* Effect.promise(() => Promise.all([loadingFirst, loadingSecond]));
                yield* Effect.promise(() => current.ready(second));
                // The released demand's row is garbage once no pending demand could return it,
                // and the next sweep removes it.
                yield* Effect.promise(() =>
                    vi.waitFor(() => expect(current.values()).toEqual([{ id: "first", value: "New" }]), {
                        timeout: 3_000,
                    })
                );
            })
        )
    );
});

test("batches arriving during a held publication keep their dirty keys for the next commit", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const subset = {},
                    second = {};
                let release!: () => void;
                let holding = false;
                const held = new Promise<void>((resolve) => {
                    release = resolve;
                });
                const current = yield* fixture(
                    (scope) => (scope === subset ? snapshot({ id: "one", value: "Initial" }) : snapshot()),
                    () => {
                        if (!holding) return;
                        holding = false;
                        return held;
                    }
                );
                yield* Effect.addFinalizer(() => Effect.sync(release));
                yield* Effect.promise(() => current.load(subset));
                yield* Effect.promise(() => current.ready(subset));
                yield* Effect.promise(() => current.load(second));
                yield* Effect.promise(() => current.ready(second));
                holding = true;
                current.publish(subset, snapshot({ id: "one", value: "First publication" }));
                yield* Effect.promise(() =>
                    vi.waitFor(() => expect(current.source.get("one")?.value).toBe("First publication"))
                );
                current.publish(second, snapshot({ id: "two", value: "Queued publication" }));
                yield* Effect.promise(() => current.delivered(second, 2));
                release();
                yield* Effect.promise(() =>
                    vi.waitFor(() =>
                        expect(current.values()).toEqual([
                            { id: "one", value: "First publication" },
                            { id: "two", value: "Queued publication" },
                        ])
                    )
                );
            })
        )
    );
});

const valued = (value: string): LoadSubsetOptions => ({
    where: new IR.Func("eq", [new IR.PropRef(["value"]), new IR.Value(value)]),
});
/** Samples `present` every few milliseconds until stopped: whether it ever saw it false. */
const watch = (present: () => boolean) => {
    let missed = false;
    const timer = setInterval(() => {
        if (!present()) missed = true;
    }, 2);
    return {
        missed: () => missed,
        stop: () => clearInterval(timer),
    };
};

// Safety: a released row a pending demand's filter matches is never deleted while that demand
// could still return it. Progress: rows no pending demand could return are swept while the
// demand is still pending, rather than waiting for its first batch.
test("a pending demand keeps the released rows its filter matches, and the rest are swept", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const broad = {};
                const narrow = valued("x");
                const current = yield* fixture((subset) =>
                    subset === broad
                        ? snapshot({ id: "x1", value: "x" }, { id: "y1", value: "y" })
                        : undefined
                );
                yield* Effect.promise(() => current.load(broad));
                yield* Effect.promise(() => current.ready(broad));
                const kept = watch(() => current.source.has("x1"));
                const loading = current.load(narrow);
                yield* Effect.promise(() => current.observing(narrow));
                current.unload(broad);
                yield* Effect.promise(() =>
                    vi.waitFor(() => expect(current.source.has("y1")).toBe(false), { timeout: 3_000 })
                );
                expect(current.source.get("x1")?.value).toBe("x");
                current.publish(narrow, snapshot({ id: "x1", value: "x" }));
                yield* Effect.promise(() => loading);
                yield* Effect.promise(() => current.ready(narrow));
                expect(current.values()).toEqual([{ id: "x1", value: "x" }]);
                kept.stop();
                expect(kept.missed()).toBe(false);
            })
        )
    );
});

test("a row its demand's data no longer includes leaves at once, without waiting for a sweep", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const subset = {};
                const current = yield* fixture(() => snapshot({ id: "one", value: "Initial" }));
                yield* Effect.promise(() => current.load(subset));
                yield* Effect.promise(() => current.ready(subset));
                current.publish(subset, { reset: false, rows: [], removed: ["one"] });
                yield* Effect.promise(() =>
                    vi.waitFor(() => expect(current.source.has("one")).toBe(false), { timeout: 100 })
                );
            })
        )
    );
});

// Progress under interference: demands keep arriving and leaving, each pending for a while, as
// a search box's do while someone types. A released demand's rows that none of them could
// return are still swept within the sweep's longest wait, before the churn stops.
test("released rows are swept while new demands keep arriving", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const first = {};
                const terms = new Map<LoadSubsetOptions, string>();
                // Each search receives a row of its own, so every release defers another sweep.
                const current = yield* fixture((subset) =>
                    subset === first
                        ? snapshot({ id: "old", value: "old" })
                        : terms.has(subset)
                          ? snapshot({ id: terms.get(subset)!, value: terms.get(subset)! })
                          : undefined
                );
                yield* Effect.promise(() => current.load(first));
                yield* Effect.promise(() => current.ready(first));
                // Keep one demand alive so releases publish, then release the first.
                const keep = valued("kept");
                void current.load(keep);
                yield* Effect.promise(() => current.observing(keep));
                current.unload(first);
                let typing = true;
                const churn = (async () => {
                    let index = 0;
                    let previous: LoadSubsetOptions | undefined;
                    while (typing) {
                        const term = `term-${index++}`;
                        const next = valued(term);
                        terms.set(next, term);
                        void current.load(next);
                        if (previous) current.unload(previous);
                        previous = next;
                        await new Promise((resolve) => setTimeout(resolve, 40));
                    }
                    if (previous) current.unload(previous);
                })();
                const swept = yield* Effect.promise(() =>
                    vi
                        .waitFor(() => expect(current.source.has("old")).toBe(false), { timeout: 2_600 })
                        .then(
                            () => true,
                            () => false
                        )
                );
                typing = false;
                yield* Effect.promise(() => churn);
                expect(swept).toBe(true);
            })
        )
    );
});

test("rows of demands released together leave in one sweep commit", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const keep = valued("kept");
                const released = ["a", "b", "c"].map((id) => ({ id, subset: valued(id) }));
                const current = yield* fixture((subset) => {
                    const match = released.find((entry) => entry.subset === subset);
                    return match ? snapshot({ id: match.id, value: match.id }) : snapshot();
                });
                yield* Effect.promise(() => current.load(keep));
                yield* Effect.promise(() => current.ready(keep));
                for (const { subset } of released) {
                    yield* Effect.promise(() => current.load(subset));
                    yield* Effect.promise(() => current.ready(subset));
                }
                const before = current.commits();
                for (const { subset } of released) current.unload(subset);
                yield* Effect.promise(() =>
                    vi.waitFor(() => expect(current.values()).toEqual([]), { timeout: 3_000 })
                );
                expect(current.commits() - before).toBe(1);
            })
        )
    );
});
