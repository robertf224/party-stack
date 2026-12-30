import { it } from "@effect/vitest";
import { BackendError } from "@party-stack/ontology-backend";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { Type } from "@party-stack/ontology-spec";
import { eq, field, gte } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect, Scope, Exit, Result, Deferred } from "effect";
import { TestClock } from "effect/testing";
import { expect, test } from "vitest";
import { makeReplica } from "./testing.js";
import type { ReplicaOptions } from "./testing.js";
import type { OntologyIR } from "@party-stack/ontology-spec";

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    functions: [],
    actionTypes: ["write", "queued"].map((name) => ({ name, displayName: name, parameters: [], logic: [] })),
    objectTypes: [
        {
            name: "Row",
            displayName: "Row",
            pluralDisplayName: "Rows",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "Id", type: Type.string({}) },
                { name: "count", displayName: "Count", type: Type.integer({}) },
            ],
        },
    ],
};

test("closing a replica releases local inspection roots even when the consumer scope outlives it", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const tables = yield* Memory.make();
                const owner = yield* Scope.fork(yield* Effect.scope);
                const consumer = yield* Scope.fork(yield* Effect.scope);
                const backend = yield* ownedFixture({
                    ir,
                    namespace: "inspection-source",
                    tables: yield* Memory.make(),
                    mutators: {},
                });
                let storageClosed = false;
                const replica = yield* Scope.provide(
                    makeReplica({
                        ir,
                        namespace: "inspection-root",
                        startSync: false,
                        execute: () => Effect.void,
                        backend,
                        tables: {
                            ...tables,
                            delete: (table, key) =>
                                storageClosed
                                    ? Effect.die("Inspection release used closed storage")
                                    : tables.delete(table, key),
                        },
                    }),
                    owner
                );
                yield* Scope.provide(replica.retainLocal("Row"), consumer);
                const roots = Table.make({ name: JSON.stringify(["replica", "inspection-root", "roots"]) });
                expect(yield* tables.query(roots)).toHaveLength(1);
                yield* Scope.close(owner, Exit.void);
                expect(yield* tables.query(roots)).toEqual([]);
                storageClosed = true;
                yield* Scope.close(consumer, Exit.void);
            })
        )
    );
});
const setup = Effect.fnUntraced(function* (execute: ReplicaOptions["execute"] = () => Effect.void) {
    const tables = yield* Memory.make();
    const server = yield* ownedFixture({
        namespace: "retention-server",
        ir,
        tables: yield* Memory.make(),
        mutators: {
            write: (tx, action) =>
                tx.put("Row", { id: action.parameters.id, count: action.parameters.count }),
        },
    });
    let sequence = 0;
    const put = (id: string, count: number) =>
        server.applyAction({ id: `seed-${sequence++}`, name: "write", parameters: { id, count } });
    for (let i = 0; i < 5; i++) yield* put(`row${i}`, i);
    const options: ReplicaOptions = {
        namespace: "retention-local",
        ir,
        tables,
        execute,
        startSync: false,
        backend: {
            ...server,
            applyAction: () =>
                Effect.fail(
                    new BackendError({
                        operation: "test",
                        kind: "Unavailable",
                        message: "Keep pending while pulling changes",
                        retryable: true,
                        // Rejected before committing: the action stays queued without an
                        // unknown outcome, which would hold back the changes these tests pull.
                        actionOutcome: "not-committed",
                    })
                ),
        },
    };
    const replica = yield* makeReplica(options);
    yield* replica.syncOnce;
    return { replica, options, tables, put };
});

test("an optimistic request without a local implementation is queued without a prediction", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { replica } = yield* setup();
                const entry = yield* replica.enqueue(
                    { id: "no-program", name: "queued", parameters: {} },
                    { optimistic: true }
                );
                expect(entry).toMatchObject({ optimistic: true, prediction: "none", state: "queued" });
                expect((yield* replica.pending)[0]?.prediction).toBe("none");
            })
        )
    );
});

test("overlapping demands retain only their rows and the prefix influencing a bounded window", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { replica } = yield* setup();
                const window = yield* Scope.make();
                yield* Scope.provide(
                    replica.demand({
                        objectType: "Row",
                        query: {
                            where: gte(field("count"), 1),
                            orderBy: [{ field: field("count"), direction: "desc" }],
                            offset: 1,
                            limit: 1,
                        },
                    }),
                    window
                );
                yield* replica.demand({ objectType: "Row", query: { where: eq(field("id"), "row0") } });
                expect(yield* replica.collectGarbage({ minUnusedAgeMs: 0 })).toBe(2);
                expect((yield* replica.loadSubset("Row")).map((row) => row.key)).toEqual([
                    "row0",
                    "row3",
                    "row4",
                ]);
                yield* Scope.close(window, Exit.void);
                expect(yield* replica.collectGarbage({ minUnusedAgeMs: 0 })).toBe(2);
                expect((yield* replica.loadSubset("Row")).map((row) => row.key)).toEqual(["row0"]);
            })
        )
    );
});

test("persisted-only reader roots are precise across contexts", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { replica, options } = yield* setup();
                const other = yield* makeReplica(options);
                yield* other.retainLocal("Row", { where: eq(field("id"), "row2") });
                expect(yield* replica.collectGarbage({ minUnusedAgeMs: 0 })).toBe(4);
                expect((yield* other.loadSubset("Row")).map((row) => row.key)).toEqual(["row2"]);
            })
        )
    );
});

test("pending point reads and write targets survive GC without retaining unrelated rows, including after restart", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { replica, options } = yield* setup((tx) =>
                    Effect.gen(function* () {
                        const source = yield* tx.get("Row", "row1");
                        yield* tx.put("Row", { id: "row3", count: Number(source?.count ?? 0) + 10 });
                    })
                );
                yield* replica.enqueue({ id: "offline", name: "queued", parameters: {} });
                const reopened = yield* makeReplica(options);
                expect(yield* reopened.collectGarbage({ minUnusedAgeMs: 0 })).toBe(3);
                expect((yield* reopened.confirmed.loadSubset("Row")).map((row) => row.key)).toEqual([
                    "row1",
                    "row3",
                ]);
                expect((yield* reopened.get("Row", "row3"))?.count).toBe(11);
                yield* reopened.remove("offline");
                expect(yield* reopened.collectGarbage({ minUnusedAgeMs: 0 })).toBe(2);
            })
        )
    );
});

test("sync ingestion and dependency replacement commit together while an outbox action remains pending", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { replica, put } = yield* setup((tx) =>
                    Effect.gen(function* () {
                        const rows = yield* tx.loadSubset("Row", {
                            where: gte(field("count"), 3),
                            orderBy: [{ field: field("count"), direction: "desc" }],
                            limit: 1,
                        });
                        yield* tx.put("Row", { id: "derived", count: Number(rows[0]?.value.count ?? 0) });
                    })
                );
                yield* replica.enqueue({ id: "pending", name: "queued", parameters: {} });
                expect(yield* replica.collectGarbage({ minUnusedAgeMs: 0 })).toBe(4);
                yield* put("new-source", 8);
                yield* put("unrelated", 0);
                const dispatch = yield* Effect.result(replica.syncOnce);
                expect(Result.isFailure(dispatch) && dispatch.failure.kind).toBe("Unavailable");
                expect((yield* replica.get("Row", "derived"))?.count).toBe(8);
                expect((yield* replica.pending)[0]?.state).toBe("queued");
                expect(yield* replica.collectGarbage({ minUnusedAgeMs: 0 })).toBe(2);
                expect((yield* replica.confirmed.loadSubset("Row")).map((row) => row.key)).toEqual([
                    "new-source",
                ]);
                expect((yield* replica.get("Row", "derived"))?.count).toBe(8);
            })
        )
    );
});

test("a failed rebase prediction keeps the action pending, its dependencies, and later dispatch", async () => {
    let fail = false;
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { replica, put } = yield* setup((tx) =>
                    Effect.gen(function* () {
                        yield* tx.get("Row", fail ? "row2" : "row1");
                        yield* tx.loadSubset("Row", { where: eq(field("count"), 9) });
                        if (fail)
                            return yield* new BackendError({
                                operation: "test",
                                kind: "ValidationFailed",
                                message: "Prediction failed",
                                retryable: false,
                            });
                    })
                );
                yield* replica.enqueue({ id: "pending", name: "queued", parameters: {} });
                fail = true;
                yield* put("trigger", 0);
                // The source still receives the action: the stub backend is unavailable.
                const dispatch = yield* Effect.result(replica.syncOnce);
                expect(Result.isFailure(dispatch) && dispatch.failure.kind).toBe("Unavailable");
                const [entry] = yield* replica.pending;
                expect(entry?.state).toBe("queued");
                expect(entry?.attempts).toBeGreaterThan(0);
                expect(entry?.failure).not.toBe("ValidationFailed");
                yield* put("phantom", 9);
                yield* Effect.result(replica.syncOnce);
                expect(yield* replica.collectGarbage({ minUnusedAgeMs: 0 })).toBe(4);
                expect((yield* replica.loadSubset("Row")).map((row) => row.key)).toEqual([
                    "phantom",
                    "row1",
                    "row2",
                ]);
                yield* replica.remove("pending");
                expect(yield* replica.collectGarbage({ minUnusedAgeMs: 0 })).toBe(3);
            })
        )
    );
});

test("later actions keep their predictions after an earlier prediction fails on rebase", async () => {
    let fail = false;
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { replica, put } = yield* setup((tx, action) =>
                    Effect.gen(function* () {
                        const id = String(action.parameters.id);
                        if (fail && id === "row1")
                            return yield* new BackendError({
                                operation: "test",
                                kind: "ValidationFailed",
                                message: "Prediction failed",
                                retryable: false,
                            });
                        yield* tx.put("Row", { id, count: Number(action.parameters.count) });
                    })
                );
                yield* replica.enqueue({
                    id: "first",
                    name: "queued",
                    parameters: { id: "row1", count: 10 },
                });
                yield* replica.enqueue({
                    id: "second",
                    name: "queued",
                    parameters: { id: "row2", count: 20 },
                });
                fail = true;
                yield* put("trigger", 0);
                yield* Effect.result(replica.syncOnce);
                expect((yield* replica.pending).map((entry) => [entry.invocation.id, entry.state])).toEqual([
                    ["first", "queued"],
                    ["second", "queued"],
                ]);
                // The failed prediction is dropped; the later one still applies.
                expect((yield* replica.get("Row", "row1"))?.count).toBe(1);
                expect((yield* replica.get("Row", "row2"))?.count).toBe(20);
                // The outbox reports which actions are not reflected locally, and why.
                const [first, second] = yield* replica.pending;
                expect([first?.prediction, first?.predictionFailure, first?.predictionMessage]).toEqual([
                    "dropped",
                    "ValidationFailed",
                    "Prediction failed",
                ]);
                expect(second?.prediction).toBe("applied");
                // A later successful replay applies it again and clears the failure.
                fail = false;
                yield* put("trigger", 1);
                yield* Effect.result(replica.syncOnce);
                const [recovered] = yield* replica.pending;
                expect([recovered?.prediction, recovered?.predictionFailure]).toEqual(["applied", undefined]);
                expect((yield* replica.get("Row", "row1"))?.count).toBe(10);
            })
        )
    );
});

it.effect("automatic bounded collection belongs to the replica scope and preserves a narrow demand", () =>
    Effect.scoped(
        Effect.gen(function* () {
            const { options } = yield* setup();
            let transactions = 0;
            const deliveryInstalled = yield* Deferred.make<void>();
            const incomingState = JSON.stringify([
                JSON.stringify(["replica", options.namespace, "upstream"]),
                "incoming-delivery",
                "state",
            ]);
            const owner = yield* Scope.make();
            const replica = yield* Scope.provide(
                makeReplica({
                    ...options,
                    startSync: true,
                    pollIntervalMs: 1_000_000,
                    objectCacheGc: { sweepIntervalMs: 10, minUnusedAgeMs: 0, maxCandidates: 2 },
                    tables: {
                        ...options.tables,
                        transaction: (body) =>
                            Effect.gen(function* () {
                                transactions++;
                                let installed = false;
                                const result = yield* options.tables.transaction((tx) =>
                                    body({
                                        ...tx,
                                        put: (table, key, value) =>
                                            tx.put(table, key, value).pipe(
                                                Effect.tap(() =>
                                                    Effect.sync(() => {
                                                        if (
                                                            table.name === incomingState &&
                                                            key === "installed"
                                                        )
                                                            installed = true;
                                                    })
                                                )
                                            ),
                                    })
                                );
                                if (installed) yield* Deferred.succeed(deliveryInstalled, undefined);
                                return result;
                            }),
                    },
                }),
                owner
            );
            yield* Scope.provide(replica.retainLocal("Row", { where: eq(field("id"), "row0") }), owner);
            // Startup delivery shares the table gate with GC. Its first atomic
            // install must finish before virtual sweep deadlines are advanced.
            yield* Deferred.await(deliveryInstalled);
            // One sweep interval at a time: TestClock waits only for work on Effect's
            // scheduler, so a sweep's next sleep may not exist yet after one long step.
            for (let sweep = 0; sweep < 10; sweep++) yield* TestClock.adjust(10);
            expect((yield* replica.loadSubset("Row")).map((row) => row.key)).toEqual(["row0"]);
            yield* Scope.close(owner, Exit.void);
            const closedAt = transactions;
            yield* TestClock.adjust(30);
            expect(transactions).toBe(closedAt);
        })
    )
);

test("owner restart discards abandoned query leases while retaining pins and pending action dependencies", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const oldScope = yield* Scope.fork(yield* Effect.scope);
                const { replica, tables, options } = yield* Scope.provide(
                    setup((tx) => tx.get("Row", "row1").pipe(Effect.asVoid)),
                    oldScope
                );
                yield* replica.pin("Row", "row0", true);
                yield* replica.enqueue({ id: "pending", name: "queued", parameters: {} });
                yield* Scope.close(oldScope, Exit.void);
                // A process crash cannot execute finalizers. Seed the persisted lease it leaves behind.
                const roots = Table.make<{ owner: string; objectType: string; kind: "remote"; query: {} }>({
                    name: JSON.stringify(["replica", options.namespace, "roots"]),
                });
                yield* tables.put(roots, "old-query", {
                    owner: "previous-process",
                    objectType: "Row",
                    kind: "remote",
                    query: {},
                });
                const reopened = yield* makeReplica(options);
                expect(yield* tables.query(roots)).toEqual([]);
                expect(yield* reopened.collectGarbage({ minUnusedAgeMs: 0 })).toBe(3);
                expect((yield* reopened.loadSubset("Row")).map((row) => row.key)).toEqual(["row0", "row1"]);
                expect((yield* reopened.pending).map((entry) => entry.invocation.id)).toEqual(["pending"]);
            })
        )
    );
});

it.effect("a rebase only rewrites changed action dependencies and predictions", () =>
    Effect.gen(function* () {
        const raw = yield* Memory.make();
        const namespace = "rebase";
        const name = (key: string) => JSON.stringify(["replica", namespace, key]);
        const roots = new Set([name("action-rows"), name("action-queries"), name("outbox")]);
        let writes = 0;
        const count = (table: { name: string }, n = 1) => {
            if (roots.has(table.name)) writes += n;
        };
        const tables: typeof raw = {
            ...raw,
            transaction: (body) =>
                raw.transaction((tx) =>
                    body({
                        ...tx,
                        put: (table, key, value) => {
                            count(table);
                            return tx.put(table, key, value);
                        },
                        putMany: (table, rows) => {
                            count(table, rows.length);
                            return tx.putMany(table, rows);
                        },
                        delete: (table, key) => {
                            count(table);
                            return tx.delete(table, key);
                        },
                        ...(tx.deleteMany
                            ? {
                                  deleteMany: (table, keys) => {
                                      count(table, keys.length);
                                      return tx.deleteMany!(table, keys);
                                  },
                              }
                            : {}),
                    })
                ),
        };
        const backend = yield* ownedFixture({ namespace: "rebase-source", ir, tables: yield* Memory.make() });
        let executions = 0;
        const replica = yield* makeReplica({
            namespace,
            ir,
            tables,
            backend,
            startSync: false,
            execute: (tx, invocation) =>
                Effect.gen(function* () {
                    executions++;
                    if (invocation.id === "switch") return yield* tx.put("Row", { id: "selector", count: 1 });
                    if (invocation.id === "tail") return;
                    const dynamic = invocation.id === "consumer";
                    const next = dynamic ? ((yield* tx.get("Row", "selector"))?.count ?? 0) : 0;
                    yield* tx.get("Row", "dep-" + String(next));
                    yield* tx.loadSubset("Row", { where: eq(field("count"), Number(next) + 20) });
                    yield* tx.put("Row", { id: invocation.id, count: next });
                }),
        });
        const enqueue = (id: string) => replica.enqueue({ id, name: "queued", parameters: {} });
        yield* enqueue("switch");
        yield* enqueue("consumer");
        for (let i = 0; i < 40; i++) yield* enqueue("sibling-" + i);
        yield* enqueue("tail");
        writes = 0;
        executions = 0;
        yield* replica.remove("tail");
        expect(executions).toBe(42);
        expect(writes).toBe(1);
        expect((yield* replica.get("Row", "consumer"))?.count).toBe(1);
        writes = 0;
        yield* replica.remove("switch");
        expect((yield* replica.get("Row", "consumer"))?.count).toBe(0);
        // Drop the switch and its row, then replace one row and one predicate.
        expect(writes).toBe(6);
        const keys = Table.make<{ action: string; key: string }>({ name: name("action-rows") });
        const predicate = Table.make<{ action: string; subset: unknown }>({ name: name("action-queries") });
        const where = eq(field("action"), "consumer");
        expect((yield* raw.query(keys, { where })).map((row) => row.value.key).sort()).toEqual([
            "consumer",
            "dep-0",
            "selector",
        ]);
        expect((yield* raw.query(predicate, { where })).map((row) => row.value.subset)).toEqual([
            { objectType: "Row", query: { where: eq(field("count"), 20) } },
        ]);
    })
);
