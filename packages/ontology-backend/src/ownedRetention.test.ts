import { Type, type OntologyIR } from "@party-stack/ontology-spec";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { afterCommit, Table } from "@party-stack/ontology-storage/tables";
import { MemoryBlobBytesStore, Runtime, RuntimePartition, type MakeAlarm } from "@party-stack/runtime";
import { Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { expect, test } from "vitest";
import { makeOwnedBackend } from "./owned.js";
import { readObjects } from "./query.js";
import { objectSubset } from "./subset.js";
import { ownedFixture } from "./testing.js";
import { BackendError } from "./index.js";
import type { ActionRequest } from "./index.js";

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Counter",
            displayName: "Counter",
            pluralDisplayName: "Counters",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "count", displayName: "Count", type: Type.integer({}) },
            ],
        },
    ],
    actionTypes: ["increment", "fail"].map((name) => ({
        name,
        displayName: name,

        parameters: [],
    })),
};
const invocation = (id: string, name = "increment"): ActionRequest => ({ id, name, parameters: {} });
const setup = Effect.fnUntraced(function* (maxCommits?: number) {
    const tables = yield* Memory.make();
    const options = {
        namespace: "owned-protocol",
        ir,
        tables,
        history: { maxCommits },
        mutators: Object.fromEntries(
            ["increment", "fail"].map((name) => [
                name,
                Effect.fnUntraced(function* (tx: import("./owned.js").OwnedTransaction) {
                    const previous = yield* tx.get("Counter", "one");
                    yield* tx.put("Counter", { id: "one", count: Number(previous?.count ?? 0) + 1 });
                    if (name === "fail")
                        return yield* new BackendError({
                            operation: "test",
                            kind: "ValidationFailed",
                            message: "Reject after write.",
                            retryable: false,
                        });
                }),
            ])
        ),
    };
    const backend = yield* ownedFixture(options);
    return { tables, options, backend };
});

test("owned replay history is bounded and expired cursors require a coordinated snapshot", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const f = yield* setup(2);
            const before = yield* readObjects(f.backend, objectSubset("Counter"));
            for (let n = 1; n <= 5; n++) yield* f.backend.applyAction(invocation(`action-${n}`));
            expect(yield* Effect.result(f.backend.changes!.pull({ cursor: before.cursor }))).toMatchObject({
                _tag: "Failure",
                failure: { kind: "HistoryExpired" },
            });
            const snapshot = yield* readObjects(f.backend, objectSubset("Counter"));
            expect(snapshot.rows[0]?.value.count).toBe(5);
            expect((yield* f.backend.changes!.pull({ cursor: snapshot.cursor })).commits).toEqual([]);
            const journal = yield* f.tables.query(
                Table.make({ name: JSON.stringify(["backend", f.options.namespace, "journal"]) })
            );
            expect(journal.map((row) => row.key)).toEqual([4, 5]);
        }).pipe(Effect.scoped)
    );
});

test("failed authority changes and receipts roll back, and successful receipts survive reopen", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const f = yield* setup();
            expect(yield* Effect.result(f.backend.applyAction(invocation("bad", "fail")))).toMatchObject({
                _tag: "Failure",
                failure: { kind: "ValidationFailed" },
            });
            expect((yield* readObjects(f.backend, objectSubset("Counter"))).rows).toEqual([]);
            expect((yield* f.backend.changes!.pull({})).commits).toEqual([]);
            const committed = yield* f.backend.applyAction(invocation("good"));
            const reopened = yield* ownedFixture(f.options);
            expect(yield* reopened.applyAction(invocation("good"))).toEqual(committed);
            expect((yield* readObjects(reopened, objectSubset("Counter"))).rows[0]?.value.count).toBe(1);
            expect((yield* reopened.changes!.pull({})).commits).toHaveLength(1);
        }).pipe(Effect.scoped)
    );
});

test("result and journal retention are independent of committed application rows", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const fixture = yield* setup();
            const backend = yield* ownedFixture({
                ...fixture.options,
                resultRetentionMs: 100,
                history: { maxCommits: Infinity, maxAgeMs: 50 },
            });
            const before = yield* readObjects(backend, objectSubset("Counter"));
            yield* backend.applyAction(invocation("one"));
            yield* backend.applyAction(invocation("one"));
            expect((yield* readObjects(backend, objectSubset("Counter"))).rows[0]?.value.count).toBe(1);
            yield* TestClock.adjust(101);
            yield* backend.maintenance!;
            expect(
                yield* fixture.tables.query(
                    Table.make({ name: JSON.stringify(["backend", "owned-protocol", "receipts"]) })
                )
            ).toEqual([]);
            expect(yield* Effect.result(backend.changes!.pull({ cursor: before.cursor }))).toMatchObject({
                _tag: "Failure",
                failure: { kind: "HistoryExpired" },
            });
            expect((yield* readObjects(backend, objectSubset("Counter"))).rows[0]?.value.count).toBe(1);
            // Finite idempotency is explicit: after retention the same ID is a new invocation.
            yield* backend.applyAction(invocation("one"));
            expect((yield* readObjects(backend, objectSubset("Counter"))).rows[0]?.value.count).toBe(2);
        })
            .pipe(Effect.provide(TestClock.layer()))
            .pipe(Effect.scoped)
    );
});

test("reducing journal retention drains an old backlog in bounded batches", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const fixture = yield* setup(Infinity);
            const before = yield* readObjects(fixture.backend, objectSubset("Counter"));
            for (let n = 0; n < 450; n++) yield* fixture.backend.applyAction(invocation(`old-${n}`));
            const journal = Table.make({
                name: JSON.stringify(["backend", fixture.options.namespace, "journal"]),
            });
            const requests: number[] = [];
            const tables = {
                ...fixture.tables,
                query: (<A>(table: Table<A>, query?: import("@party-stack/ontology-storage").Query) => {
                    if (table.name === journal.name) {
                        expect(query?.limit).toBeDefined();
                        requests.push(query!.limit!);
                    }
                    return fixture.tables.query(table, query);
                }) as typeof fixture.tables.query,
            };
            const backend = yield* ownedFixture({
                ...fixture.options,
                tables,
                history: { maxCommits: 2 },
            });
            yield* backend.applyAction(invocation("new"));
            // Publication and post-action maintenance each reclaim at most 100 records.
            expect(yield* fixture.tables.query(journal)).toHaveLength(251);
            expect(yield* Effect.result(backend.changes!.pull({ cursor: before.cursor }))).toMatchObject({
                _tag: "Failure",
                failure: { kind: "HistoryExpired" },
            });
            for (let n = 0; n < 3; n++) yield* backend.maintenance!;
            expect((yield* fixture.tables.query(journal)).map((row) => row.key)).toEqual([450, 451]);
            expect(Math.max(...requests)).toBeLessThanOrEqual(100);
            expect((yield* readObjects(backend, objectSubset("Counter"))).rows[0]?.value.count).toBe(451);
            const reopened = yield* ownedFixture({ ...fixture.options, history: { maxCommits: 2 } });
            const snapshot = yield* readObjects(reopened, objectSubset("Counter"));
            expect((yield* reopened.changes!.pull({ cursor: snapshot.cursor })).commits).toEqual([]);
        }).pipe(Effect.scoped)
    );
});

test.each([true, false])(
    "owned GC follows host startup (started=%s) and the backend scope",
    async (started) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const tables = yield* Memory.make();
                    const owner = yield* Scope.make();
                    yield* Effect.addFinalizer(() => Scope.close(owner, Exit.void));
                    const runtime = yield* Runtime.make({
                        tables,
                        blobBytes: new MemoryBlobBytesStore(),
                    }).pipe(
                        Effect.provideService(RuntimePartition, { owner: "test", namespace: "maintenance" })
                    );
                    const backend = yield* makeOwnedBackend({
                        ir,
                        resultRetentionMs: 1,
                        mutators: { increment: () => Effect.void },
                    }).pipe(Effect.provideService(Runtime, runtime), Scope.provide(owner));
                    if (started) yield* runtime.scheduler.start;
                    const receipts = Table.make({
                        name: JSON.stringify(["backend", "maintenance", "receipts"]),
                    });
                    yield* backend.applyAction(invocation("before-close"));
                    yield* TestClock.adjust(60_000);
                    expect(yield* tables.query(receipts)).toHaveLength(started ? 0 : 1);
                    yield* backend.maintenance!;
                    expect(yield* tables.query(receipts)).toHaveLength(0);
                    yield* backend.applyAction(invocation("after-close"));
                    yield* Scope.close(owner, Exit.void);
                    yield* TestClock.adjust(60_000);
                    expect(yield* tables.query(receipts)).toHaveLength(1);
                })
            ).pipe(Effect.provide(TestClock.layer()))
        );
    }
);

test("runtime GC shares the host alarm, keeps its deadline on reopen and advances only due owners", () =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const tables = yield* Memory.make();
                let slot: number | null = null;
                let wake: Parameters<MakeAlarm>[0] = Effect.die("unbound");
                const bind: MakeAlarm = (handler) =>
                    Effect.sync(() => {
                        wake = handler;
                        return {
                            guarantee: "best-effort",
                            get: Effect.sync(() => slot),
                            set: (at) =>
                                afterCommit(
                                    tables,
                                    Effect.sync(() => {
                                        slot = at;
                                    })
                                ),
                        };
                    });
                const bytes = new MemoryBlobBytesStore();
                const open = Effect.gen(function* () {
                    const runtime = yield* Runtime.make({ tables, blobBytes: bytes, alarm: bind }).pipe(
                        Effect.provideService(RuntimePartition, { owner: "alice", namespace: "a" })
                    );
                    const backend = (intervalMs: number, namespace?: string) =>
                        makeOwnedBackend({
                            ir,
                            namespace,
                            resultRetentionMs: 1,
                            mutators: { increment: () => Effect.void },
                            maintenance: { intervalMs, orphanGraceMs: 0 },
                        }).pipe(Effect.provideService(Runtime, runtime));
                    const a = yield* backend(1000);
                    const b = yield* backend(1500, "b");
                    yield* runtime.scheduler.start;
                    return { a, b };
                });
                const receipts = (ns: string) =>
                    tables.query(
                        Table.make({
                            name: JSON.stringify(["backend", ns, "receipts"]),
                        })
                    );
                yield* Effect.scoped(
                    Effect.gen(function* () {
                        const { a, b } = yield* open;
                        yield* a.applyAction(invocation("first"));
                        yield* b.applyAction(invocation("second"));
                        yield* a.attachments!.stage!({ id: "orphan" }, new Blob(["data"]));
                        expect(slot).toBe(1000);
                    })
                );
                yield* TestClock.adjust(750);
                const { a } = yield* open;
                expect(slot).toBe(1000);
                yield* TestClock.adjust(250);
                // No process timer can run the pass on a host with a native alarm.
                expect(yield* receipts("a")).toHaveLength(1);
                expect(yield* a.blobs.metadata("orphan")).toBeDefined();
                slot = null;
                yield* wake;
                expect(yield* receipts("a")).toHaveLength(0);
                expect(yield* receipts("b")).toHaveLength(1);
                expect(yield* a.blobs.metadata("orphan")).toBeUndefined();
                expect(slot).toBe(1500);
                yield* TestClock.adjust(500);
                slot = null;
                yield* wake;
                expect(yield* receipts("b")).toHaveLength(0);
                expect(slot).toBe(2000);
            })
        ).pipe(Effect.provide(TestClock.layer()))
    ));
