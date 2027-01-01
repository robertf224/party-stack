import {
    objectResult,
    coverageSelection,
    objectExecutor,
    readObjects,
    makeOntologyBackend,
    BackendError,
} from "@party-stack/ontology-backend";
import { liveQuery, materializeQuery, objectDocument } from "@party-stack/ontology-backend/query";
import { compileObjectSubset, objectSubset } from "@party-stack/ontology-backend/subset";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { Type, type OntologyIR } from "@party-stack/ontology-spec";
import { eq, field, evaluateQuery } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Cause, Deferred, Effect, Exit, Fiber, Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect, test } from "vitest";
import { makeReplica, makeCachedProxy } from "./testing.js";
import type { OntologyBackendService } from "@party-stack/ontology-backend";

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    functions: [],
    actionTypes: [{ name: "save", displayName: "Save", parameters: [] }],
    objectTypes: [
        {
            name: "Item",
            displayName: "Item",
            pluralDisplayName: "Items",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "count", displayName: "Count", type: Type.integer({}) },
            ],
        },
    ],
};

const quietBackend: OntologyBackendService = makeOntologyBackend({
    ir,
    name: "cache-lifetime",
    sourceId: "cache-lifetime",
    supportsIdempotency: false,
    execute: objectExecutor(() => Effect.succeed({ rows: [], complete: true })),
    applyAction: () => Effect.die("Unexpected action"),
    executeFunction: () => Effect.void,
    refresh: () => ({ pollIntervalMs: false }),
});
const subsetFor = (key: string) => objectSubset("Item", { where: eq(field("id"), key) });

test("cached demand renews its idle TTL and evicts the oldest idle lease at capacity", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const replica = yield* makeReplica({
                    namespace: "idle-cache",
                    demand: { idleRetentionMs: 60_000, maxSubsets: 2 },
                    ir,
                    backend: quietBackend,
                    tables: yield* Memory.make(),
                    startSync: false,
                    objectCacheGc: false,
                    execute: () => Effect.void,
                });
                const proxy = yield* makeCachedProxy({ replica, backend: quietBackend });
                yield* readObjects(proxy, subsetFor("a"));
                yield* TestClock.adjust(10_000);
                yield* readObjects(proxy, subsetFor("b"));
                yield* TestClock.adjust(10_000);
                yield* readObjects(proxy, subsetFor("a"));
                yield* TestClock.adjust(10_000);
                yield* readObjects(proxy, subsetFor("c"));
                expect((yield* replica.status).demands.map((demand) => demand.query)).toEqual([
                    { where: eq(field("id"), "a") },
                    { where: eq(field("id"), "c") },
                ]);
                // A's original deadline was 60s. Reuse at 20s renewed it to 80s.
                yield* TestClock.adjust(30_000);
                expect((yield* replica.status).demands).toHaveLength(2);
                yield* TestClock.adjust(20_000);
                expect((yield* replica.status).demands.map((demand) => demand.query)).toEqual([
                    { where: eq(field("id"), "c") },
                ]);
                yield* TestClock.adjust(10_000);
                expect((yield* replica.status).demands).toEqual([]);
            })
        ).pipe(Effect.provide(TestClock.layer()))
    );
});

test("cached demand never evicts a subset while its request is reading", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const replica = yield* makeReplica({
                    namespace: "active-cache",
                    demand: { idleRetentionMs: 60_000, maxSubsets: 1 },
                    ir,
                    backend: quietBackend,
                    tables: yield* Memory.make(),
                    startSync: false,
                    objectCacheGc: false,
                    execute: () => Effect.void,
                });
                const reading = yield* Deferred.make<void>();
                const release = yield* Deferred.make<void>();
                const proxy = yield* makeCachedProxy({
                    replica: {
                        ...replica,
                        snapshotSubset: (subset, confirmed) =>
                            Deferred.succeed(reading, undefined).pipe(
                                Effect.andThen(Deferred.await(release)),
                                Effect.andThen(replica.snapshotSubset(subset, confirmed))
                            ),
                    },
                    backend: quietBackend,
                });
                const request = yield* Effect.forkChild(readObjects(proxy, subsetFor("a")));
                yield* Deferred.await(reading);
                expect(yield* Effect.result(readObjects(proxy, subsetFor("b")))).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "RateLimited" },
                });
                expect((yield* replica.status).demands.map((demand) => demand.query)).toEqual([
                    { where: eq(field("id"), "a") },
                ]);
                yield* Deferred.succeed(release, undefined);
                yield* Fiber.join(request);
                yield* readObjects(proxy, subsetFor("b"));
                expect((yield* replica.status).demands.map((demand) => demand.query)).toEqual([
                    { where: eq(field("id"), "b") },
                ]);
            })
        )
    );
});
test("cached proxy shares demand, forwards writes, and never enqueues them locally", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* ownedFixture({
                    namespace: "authority",
                    ir,
                    tables: yield* Memory.make(),
                    mutators: {
                        save: (tx) =>
                            Effect.gen(function* () {
                                const previous = yield* tx.get("Item", "one");
                                yield* tx.put("Item", { id: "one", count: Number(previous?.count ?? 0) + 1 });
                            }),
                    },
                });
                let loads = 0;
                const backend = {
                    ...owned,
                    changes: undefined,
                    refresh: () => ({ pollIntervalMs: false as const }),
                    execute: (
                        ...[requestDocument, requestSettings]: Parameters<
                            import("@party-stack/ontology-backend").BackendQuery
                        >
                    ) => {
                        if (requestSettings?.coverage)
                            return coverageSelection(requestDocument, requestSettings).pipe(
                                Effect.flatMap((subset) => {
                                    return Effect.sync(() => loads++).pipe(
                                        Effect.andThen(readObjects(owned, subset))
                                    );
                                }),
                                Effect.map((snapshot) => objectResult(snapshot))
                            );
                        return owned.execute(requestDocument, requestSettings);
                    },
                };
                const replica = yield* makeReplica({
                    namespace: "cache",
                    demand: { idleRetentionMs: 60_000, maxSubsets: 1 },
                    ir,
                    backend,
                    tables: yield* Memory.make(),
                    startSync: false,
                    execute: () => Effect.void,
                });
                const proxy = yield* makeCachedProxy({
                    replica,
                    backend,
                });
                const subset = objectSubset("Item");
                yield* readObjects(proxy, subset);
                yield* readObjects(proxy, subset);
                expect(loads).toBe(1);
                expect((yield* replica.status).demands).toHaveLength(1);
                const quietProxy = yield* makeCachedProxy({
                    replica,
                    backend: {
                        ...backend,
                        applyAction: (action) =>
                            Effect.succeed({
                                operationId: action.id,
                                outcome: "committed",
                                affected: [{ objectType: "Telemetry" }],
                                affectedComplete: true,
                            }),
                    },
                });
                yield* quietProxy.applyAction({ id: "event", name: "recordEvent", parameters: {} });
                yield* readObjects(proxy, subset);
                expect(loads).toBe(1);
                const receipt = yield* proxy.applyAction({ id: "one", name: "save", parameters: {} });
                expect(receipt.outcome).toBe("committed");
                expect(yield* replica.pending).toEqual([]);
                expect((yield* readObjects(proxy, subset)).rows[0]?.value.count).toBe(1);
                expect(yield* replica.pending).toEqual([]);
            })
        )
    );
});

test("cached proxy never promotes an incomplete source snapshot to complete coverage", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const backend = makeOntologyBackend({
                    ir,
                    name: "incomplete",
                    sourceId: "incomplete",
                    supportsIdempotency: false,
                    execute: objectExecutor(() =>
                        Effect.succeed({
                            rows: [{ key: "one", value: { id: "one", count: 1 } }],
                            complete: false,
                        })
                    ),
                    applyAction: () => Effect.die("unused"),
                    executeFunction: () => Effect.void,
                });
                const replica = yield* makeReplica({
                    namespace: "partial",
                    ir,
                    backend,
                    tables: yield* Memory.make(),
                    execute: () => Effect.void,
                    startSync: false,
                });
                const proxy = yield* makeCachedProxy({ replica, backend });
                const snapshot = yield* readObjects(proxy, objectSubset("Item"));
                expect(snapshot.complete).toBe(false);
                expect(snapshot.rows).toHaveLength(1);
            })
        )
    );
});

test.each(["unknown", "rejected", "interrupted"] as const)(
    "opt-in polling refreshes after a %s outcome without proxy write recovery",
    async (outcome) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    let count = 0,
                        reads = 0,
                        writes = 0;
                    const refreshed = yield* Deferred.make<void>();
                    const backend: OntologyBackendService = {
                        ...quietBackend,
                        refresh: () => ({ pollIntervalMs: undefined }),
                        execute: (
                            ...[requestDocument, requestSettings]: Parameters<
                                import("@party-stack/ontology-backend").BackendQuery
                            >
                        ) => {
                            if (requestSettings?.coverage)
                                return coverageSelection(requestDocument, requestSettings).pipe(
                                    Effect.flatMap(() => {
                                        return Effect.gen(function* () {
                                            reads++;
                                            if (reads > 1) yield* Deferred.succeed(refreshed, undefined);
                                            return {
                                                rows: [{ key: "one", value: { id: "one", count } }],
                                                complete: true,
                                            };
                                        });
                                    }),
                                    Effect.map((snapshot) => objectResult(snapshot))
                                );
                            return quietBackend.execute(requestDocument, requestSettings);
                        },
                        applyAction: () =>
                            Effect.gen(function* () {
                                writes++;
                                if (outcome !== "rejected") count++;
                                if (outcome === "interrupted") return yield* Effect.interrupt;
                                return yield* new BackendError({
                                    operation: "applyAction",
                                    kind: outcome === "rejected" ? "ValidationFailed" : "Unavailable",
                                    message: "A write failed.",
                                    retryable: false,
                                    actionOutcome: outcome === "rejected" ? "not-committed" : "unknown",
                                });
                            }),
                    };
                    const replica = yield* makeReplica({
                        namespace: "proxy-outcome",
                        ir,
                        tables: yield* Memory.make(),
                        backend,
                        execute: () => Effect.void,
                        objectCacheGc: false,
                        demand: { idleRetentionMs: 60_000, refresh: { pollIntervalMs: 5_000 } },
                    });
                    const proxy = yield* makeCachedProxy({ replica, backend });
                    expect((yield* readObjects(proxy, objectSubset("Item"))).rows[0]?.value.count).toBe(0);
                    const action = proxy.applyAction({ id: "one", name: "save", parameters: {} });
                    if (outcome === "interrupted") {
                        const exit = yield* Fiber.await(yield* Effect.forkChild(action));
                        expect(exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
                    } else {
                        expect(yield* Effect.result(action)).toMatchObject({
                            _tag: "Failure",
                            failure: { actionOutcome: outcome === "rejected" ? "not-committed" : "unknown" },
                        });
                    }
                    // A failed call promises no read-after-write barrier or eager repair.
                    expect((yield* readObjects(proxy, objectSubset("Item"))).rows[0]?.value.count).toBe(0);
                    expect(reads).toBe(1);
                    yield* TestClock.adjust(4_999);
                    expect(reads).toBe(1);
                    yield* TestClock.adjust(1);
                    yield* Deferred.await(refreshed);
                    expect((yield* readObjects(proxy, objectSubset("Item"))).rows[0]?.value.count).toBe(
                        outcome === "rejected" ? 0 : 1
                    );
                    expect(reads).toBe(2);
                    expect(writes).toBe(1);
                    expect(yield* replica.pending).toEqual([]);
                })
            ).pipe(Effect.provide(TestClock.layer()))
        );
    }
);

const targetCases = [
    {
        name: "complete key targets",
        fields: { affected: [{ objectType: "Item", keys: ["one"] }] },
        changed: ["Item"],
        refresh: ["Item", "Item"],
    },
    {
        name: "whole-type targets",
        fields: { affected: [{ objectType: "Item" }] },
        changed: ["Item"],
        refresh: ["Item", "Item"],
    },
    {
        name: "missing targets",
        fields: {},
        changed: ["Item", "Other"],
        refresh: ["Item", "Item", "Other", "Other"],
    },
    {
        name: "incomplete targets",
        fields: { affected: [{ objectType: "Item", keys: ["one"] }], affectedComplete: false },
        changed: ["Item", "Other"],
        refresh: ["Item", "Item", "Other", "Other"],
    },
    { name: "explicitly empty targets", fields: { affected: [] }, changed: [], refresh: [] },
];
test.each(targetCases)(
    "cached proxy invalidation uses $name conservatively",
    async ({ fields, changed, refresh }) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const definition = {
                        ...ir,
                        objectTypes: [...ir.objectTypes, { ...ir.objectTypes[0]!, name: "Other" }],
                    };
                    const counts = new Map<string, number>();
                    const reads: string[] = [];
                    const backend: OntologyBackendService = {
                        ...quietBackend,
                        execute: (
                            ...[requestDocument, requestSettings]: Parameters<
                                import("@party-stack/ontology-backend").BackendQuery
                            >
                        ) => {
                            if (requestSettings?.coverage)
                                return coverageSelection(requestDocument, requestSettings).pipe(
                                    Effect.flatMap((request) => {
                                        return Effect.flatMap(
                                            compileObjectSubset(definition, request),
                                            (subset) =>
                                                Effect.sync(() => {
                                                    reads.push(subset.objectType);
                                                    return {
                                                        complete: true,
                                                        rows: evaluateQuery(
                                                            ["one", "two"].map((id) => ({
                                                                key: id,
                                                                value: {
                                                                    id,
                                                                    count:
                                                                        id === "one"
                                                                            ? (counts.get(
                                                                                  subset.objectType
                                                                              ) ?? 0)
                                                                            : 0,
                                                                },
                                                            })),
                                                            subset.query
                                                        ),
                                                    };
                                                })
                                        );
                                    }),
                                    Effect.map((snapshot) => objectResult(snapshot))
                                );
                            return quietBackend.execute(requestDocument, requestSettings);
                        },
                        applyAction: (request) =>
                            Effect.sync(() => {
                                for (const type of changed) counts.set(type, 1);
                                return { operationId: request.id, outcome: "committed" as const, ...fields };
                            }),
                    };
                    const replica = yield* makeReplica({
                        namespace: "proxy-targets",
                        ir: definition,
                        backend,
                        tables: yield* Memory.make(),
                        execute: () => Effect.void,
                        startSync: false,
                        demand: { idleRetentionMs: 60_000, refresh: { pollIntervalMs: 5_000 } },
                    });
                    const proxy = yield* makeCachedProxy({ replica, backend });
                    const subsets = ["Item", "Other"].flatMap((objectType) =>
                        ["one", "two"].map((id) => objectSubset(objectType, { where: eq(field("id"), id) }))
                    );
                    for (const subset of subsets) yield* readObjects(proxy, subset);
                    reads.length = 0;
                    yield* proxy.applyAction({ id: "one", name: "save", parameters: {} });
                    for (const subset of subsets) {
                        const row = (yield* readObjects(proxy, subset)).rows[0]!;
                        expect(row.value.count).toBe(
                            row.key === "one" && changed.includes(subset.from.source.objectType) ? 1 : 0
                        );
                    }
                    expect(reads).toEqual(refresh);
                    expect(yield* replica.pending).toEqual([]);
                })
            )
        );
    }
);

test("cache invalidation failures preserve the receipt, block stale reads and repair without resubmission", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                let count = 0,
                    writes = 0,
                    failures = 2;
                const backend: OntologyBackendService = {
                    ...quietBackend,
                    execute: (
                        ...[requestDocument, requestSettings]: Parameters<
                            import("@party-stack/ontology-backend").BackendQuery
                        >
                    ) => {
                        if (requestSettings?.coverage)
                            return coverageSelection(requestDocument, requestSettings).pipe(
                                Effect.flatMap(() => {
                                    return Effect.succeed({
                                        rows: [{ key: "one", value: { id: "one", count } }],
                                        complete: true,
                                    });
                                }),
                                Effect.map((snapshot) => objectResult(snapshot))
                            );
                        return quietBackend.execute(requestDocument, requestSettings);
                    },
                    applyAction: (request) =>
                        Effect.sync(() => {
                            writes++;
                            count++;
                            return {
                                operationId: request.id,
                                outcome: "committed" as const,
                                affected: [{ objectType: "Item", keys: ["one"] }],
                            };
                        }),
                };
                const replica = yield* makeReplica({
                    namespace: "proxy-repair",
                    ir,
                    backend,
                    tables: yield* Memory.make(),
                    execute: () => Effect.void,
                    startSync: false,
                    demand: { idleRetentionMs: 60_000, refresh: { pollIntervalMs: 5_000 } },
                });
                const cache: typeof replica = {
                    ...replica,
                    invalidate: (types) =>
                        Effect.suspend(() =>
                            failures-- > 0
                                ? Effect.fail(
                                      new BackendError({
                                          operation: "storage",
                                          kind: "Unavailable",
                                          retryable: true,
                                          message: "Cache storage unavailable.",
                                      })
                                  )
                                : replica.invalidate(types)
                        ),
                };
                const proxy = yield* makeCachedProxy({ replica: cache, backend });
                yield* readObjects(proxy, objectSubset("Item"));
                expect(yield* proxy.applyAction({ id: "one", name: "save", parameters: {} })).toMatchObject({
                    outcome: "committed",
                });
                expect(yield* Effect.result(readObjects(proxy, objectSubset("Item")))).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "Unavailable" },
                });
                const reopened = yield* makeCachedProxy({ replica: cache, backend });
                expect((yield* readObjects(reopened, objectSubset("Item"))).rows[0]?.value.count).toBe(1);
                expect(writes).toBe(1);
                expect(yield* replica.pending).toEqual([]);
            })
        )
    );
});

test.each([0, 60000])(
    "a proxy live query sees peer edits after cache installation (demand TTL %i)",
    async (idleRetentionMs) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const backend = yield* ownedFixture({
                        namespace: "writer",
                        ir,
                        tables: yield* Memory.make(),
                    });
                    const replica = yield* makeReplica({
                        namespace: "reader",
                        ir,
                        backend,
                        tables: yield* Memory.make(),
                        demand: { idleRetentionMs },
                        execute: () => Effect.void,
                    });
                    const proxy = yield* makeCachedProxy({ replica, backend });
                    const lifetime = yield* Scope.fork(yield* Effect.scope);
                    const pull = yield* Scope.provide(
                        Stream.toPull(materializeQuery(liveQuery(proxy, ir, objectDocument(subsetFor("a"))))),
                        lifetime
                    );
                    const active = () =>
                        replica.status.pipe(
                            Effect.map((status) =>
                                status.demands
                                    .filter((demand) => demand.references > 0)
                                    .map((demand) => demand.query)
                            )
                        );
                    expect(yield* pull).toEqual([{ rows: [] }]);
                    expect(yield* active()).toEqual([{ where: eq(field("id"), "a") }]);
                    for (const count of [1, 2, 3]) {
                        const row = { id: "a", count };
                        yield* backend.storage.transaction((tx) => tx.put("Item", row));
                        expect(yield* pull).toEqual([{ rows: [{ value: row }] }]);
                    }
                    yield* backend.storage.transaction((tx) => tx.delete("Item", "a"));
                    expect(yield* pull).toEqual([{ rows: [] }]);
                    expect((yield* replica.status).demands.map((d) => d.references)).toEqual([1]);
                    yield* Scope.close(lifetime, Exit.void);
                    expect(yield* active()).toEqual([]);
                })
            ).pipe(Effect.timeout("3 seconds"))
        );
    }
);

test("version checks cover the cache commit even when the upstream token already advanced", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                let token: string | undefined = "v1";
                let count = 1;
                const backend = {
                    ...quietBackend,
                    check: () => ({ intervalMs: 5000, version: Effect.sync(() => token) }),
                    execute: (
                        ...[requestDocument, requestSettings]: Parameters<
                            import("@party-stack/ontology-backend").BackendQuery
                        >
                    ) => {
                        if (requestSettings?.coverage)
                            return coverageSelection(requestDocument, requestSettings).pipe(
                                Effect.flatMap(() => {
                                    return Effect.sync(() => ({
                                        complete: true,
                                        rows: [{ key: "a", value: { id: "a", count } }],
                                    }));
                                }),
                                Effect.map((snapshot) => objectResult(snapshot))
                            );
                        return quietBackend.execute(requestDocument, requestSettings);
                    },
                };
                const replica = yield* makeReplica({
                    namespace: "checked",
                    ir,
                    backend,
                    tables: yield* Memory.make(),
                    execute: () => Effect.void,
                    startSync: false,
                });
                const proxy = yield* makeCachedProxy({ replica, backend });
                const subset = subsetFor("a");
                const version = proxy.check!(objectDocument(subset))!.version;
                yield* readObjects(proxy, subset);
                const first = yield* version;
                // A poller notices a change while the cache is still installing it.
                token = "v2";
                const early = yield* version;
                expect(early).not.toEqual(first);
                count++;
                yield* replica.invalidate(["Item"]);
                expect((yield* readObjects(proxy, subset)).rows[0]!.value.count).toBe(count);
                const installed = yield* version;
                expect(installed).not.toEqual(early);
                expect(yield* version).toEqual(installed);
                token = undefined;
                expect(yield* version).toBeUndefined();
            })
        )
    );
});

test("a cold read through stacked cache replicas completes with one upstream request slot", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                let reads = 0;
                const origin = makeOntologyBackend({
                    ir,
                    name: "single-slot",
                    sourceId: "single-slot",
                    maxConcurrentRequests: 1,
                    supportsIdempotency: false,
                    execute: objectExecutor(() =>
                        Effect.sync(() => {
                            reads++;
                            return { rows: [{ key: "a", value: { id: "a", count: 1 } }], complete: true };
                        })
                    ),
                    applyAction: () => Effect.die("unexpected write"),
                    executeFunction: () => Effect.void,
                });
                const layer = Effect.fnUntraced(function* (
                    namespace: string,
                    backend: OntologyBackendService
                ) {
                    const replica = yield* makeReplica({
                        namespace,
                        ir,
                        backend,
                        tables: yield* Memory.make(),
                        startSync: false,
                        objectCacheGc: false,
                        execute: () => Effect.void,
                    });
                    return yield* makeCachedProxy({ replica, backend });
                });
                const parent = yield* layer("parent", origin);
                const child = yield* layer("child", parent);
                const result = yield* readObjects(child, subsetFor("a")).pipe(Effect.timeout(1500));
                expect(result.rows).toEqual([{ key: "a", value: { id: "a", count: 1 } }]);
                expect(reads).toBe(1);
            })
        )
    );
});
