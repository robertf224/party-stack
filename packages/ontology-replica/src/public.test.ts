import { objectExecutor, makeOntologyBackend } from "@party-stack/ontology-backend";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { Type, Expression, ObjectEdit, type OntologyIR } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { makeNetworkConnectivity, MemoryRuntime, RuntimePartition } from "@party-stack/runtime";
import { Effect, Exit, Scope, Layer, Stream } from "effect";
import { expect, test } from "vitest";
import { makeReplica } from "./service.js";
import { Replica, ReplicaUpstream } from "./index.js";
import type { CompiledSubset } from "@party-stack/ontology-backend/subset";

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Item",
            displayName: "Item",
            pluralDisplayName: "Items",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "Id", type: Type.string({}) },
                { name: "count", displayName: "Count", type: Type.integer({}) },
            ],
        },
    ],
    actionTypes: [
        {
            name: "create",
            displayName: "Create",
            parameters: [
                {
                    name: "id",
                    displayName: "Id",
                    type: Type.optional({ type: Type.string({}) }),
                    defaultValue: Expression.uuid({}),
                },
                { name: "count", displayName: "Count", type: Type.integer({}) },
            ],
            program: {
                kind: "atomic",
                edits: [
                    ObjectEdit.createObject({
                        objectType: "Item",
                        values: [
                            { property: ["id"], value: q.input("id") },
                            { property: ["count"], value: q.input("count") },
                        ],
                    }),
                ],
            },
        },
    ],
};
test("logical demand waits for its snapshot, releases its scope and rejects unsupported plans without broadening", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const calls: CompiledSubset[] = [];
                const replica = yield* makeReplica({
                    namespace: "public-demand",
                    ir,
                    tables: yield* Memory.make(),
                    live: false,
                    backend: makeOntologyBackend({
                        ir,
                        name: "fixture",
                        sourceId: "fixture",
                        supportsIdempotency: false,
                        applyAction: () => Effect.die("A read cannot submit actions"),
                        executeFunction: () => Effect.void,
                        refresh: () => ({ pollIntervalMs: false }),
                        execute: objectExecutor((request) =>
                            Effect.flatMap(compileObjectSubset(ir, request), (subset) =>
                                Effect.sync(() => {
                                    calls.push(subset);
                                    return {
                                        complete: true,
                                        rows: evaluateQuery(
                                            [1, 2, 3].map((count) => ({
                                                key: String(count),
                                                value: { id: String(count), count },
                                            })),
                                            subset.query
                                        ),
                                    };
                                })
                            )
                        ),
                    }),
                });
                const consumer = yield* Scope.make();
                yield* Scope.provide(
                    replica.demand.acquire({
                        from: { source: { objectType: "Item" }, binding: "item" },
                        where: q.gte(q.field("item", "count"), q.literal(2)),
                        orderBy: [{ expression: q.field("item", "count"), direction: "desc" }],
                        page: { limit: 1 },
                    }),
                    consumer
                );
                expect(calls).toHaveLength(1);
                expect((yield* replica.get("Item", "3"))?.count).toBe(3);
                expect((yield* replica.status.get).demands).toHaveLength(1);
                yield* Scope.close(consumer, Exit.void);
                expect((yield* replica.status.get).demands).toEqual([]);
                const before = calls.length;
                const unsupported = yield* Effect.result(
                    replica.demand.acquire({
                        from: { source: { objectType: "Item" }, binding: "item" },
                        where: q.eq(q.add(q.field("item", "count"), q.literal(1)), q.literal(3)),
                    })
                );
                expect(unsupported).toMatchObject({ _tag: "Failure", failure: { kind: "NotImplemented" } });
                expect(calls).toHaveLength(before);
                const fullQuery = {
                    from: { source: { objectType: "Item" }, binding: "item" },
                    select: [q.selectField("id", q.field("item", "id"))],
                };
                expect(yield* Effect.result(replica.demand.acquire(fullQuery))).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "NotImplemented" },
                });
                expect(calls).toHaveLength(before);
                const malformed = yield* Effect.result(replica.demand.acquire({} as never));
                expect(malformed).toMatchObject({ _tag: "Failure", failure: { kind: "InvalidRequest" } });
            })
        )
    );
});

test.each([true, false])(
    "native replay freezes defaults offline and confirms without a replay hook (optimistic=%s)",
    async (optimistic) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const connectivity = yield* makeNetworkConnectivity(false);
                    const remote = new Map<string | number, Record<string, unknown>>();
                    let loads = 0,
                        submissions = 0;
                    const replica = yield* makeReplica({
                        namespace: "native-replay",
                        ir,
                        tables: yield* Memory.make(),
                        network: connectivity,
                        backend: makeOntologyBackend({
                            ir,
                            name: "fixture",
                            sourceId: "fixture",
                            supportsIdempotency: true,
                            executeFunction: () => Effect.void,
                            refresh: () => ({ pollIntervalMs: false }),
                            execute: objectExecutor((request) =>
                                Effect.flatMap(compileObjectSubset(ir, request), (subset) =>
                                    Effect.sync(() => {
                                        loads++;
                                        return {
                                            complete: true,
                                            rows: evaluateQuery(
                                                [...remote].map(([key, value]) => ({ key, value })),
                                                subset.query
                                            ),
                                        };
                                    })
                                )
                            ),
                            applyAction: (request) =>
                                Effect.sync(() => {
                                    submissions++;
                                    const id = request.parameters.id as string;
                                    remote.set(id, { id, count: request.parameters.count });
                                    return {
                                        operationId: request.id,
                                        outcome: "committed" as const,
                                        affected: [{ objectType: "Item", keys: [id] }],
                                    };
                                }),
                        }),
                    });
                    yield* replica.demand.acquire({
                        from: { source: { objectType: "Item" }, binding: "item" },
                    });
                    const entry = yield* replica.outbox.enqueue(
                        { id: "create-1", name: "create", parameters: { count: 7 } },
                        { optimistic }
                    );
                    const id = entry.invocation.parameters.id as string;
                    expect(id).toMatch(/^[0-9a-f-]{36}$/);
                    expect((yield* replica.get("Item", id))?.count).toBe(optimistic ? 7 : undefined);
                    expect(yield* replica.confirmed.get("Item", id)).toBeUndefined();
                    expect([loads, submissions]).toEqual([0, 0]);
                    yield* connectivity.set(true);
                    yield* replica.syncOnce;
                    expect(submissions).toBe(1);
                    expect(yield* replica.outbox.entries).toEqual([]);
                    expect((yield* replica.confirmed.get("Item", id))?.count).toBe(7);
                    expect((yield* replica.outbox.wait("create-1"))?.operationId).toBe("create-1");
                })
            )
        );
    }
);

test("the replica Layer acquires its platform resources from one Runtime bundle", async () => {
    const app = Replica.layer({ definition: { kind: "static", ir }, live: false }).pipe(
        Layer.provide(
            Layer.succeed(ReplicaUpstream)({
                backend: makeOntologyBackend({
                    ir,
                    name: "fixture",
                    sourceId: "fixture",
                    supportsIdempotency: true,
                    executeFunction: () => Effect.void,
                    applyAction: () => Effect.die("Unexpected action"),
                    refresh: () => ({ pollIntervalMs: false }),
                    execute: objectExecutor(() =>
                        Effect.succeed({
                            complete: true,
                            rows: [{ key: "one", value: { id: "one", count: 1 } }],
                        })
                    ),
                }),
            })
        ),
        Layer.provide(MemoryRuntime.layer),
        Layer.provide(Layer.succeed(RuntimePartition)({ owner: "test", namespace: "layer" }))
    );
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const replica = yield* Replica;
                yield* replica.demand.acquire({ from: { source: { objectType: "Item" }, binding: "item" } });
                expect((yield* replica.get("Item", "one"))?.count).toBe(1);
                expect(yield* replica.network.online).toBe(true);
                expect((yield* replica.status.get).sourceId).toBe(replica.sourceId);
                expect(yield* Stream.runHead(replica.status.changes)).toMatchObject({
                    _tag: "Some",
                    value: { sourceId: replica.sourceId },
                });
            })
        ).pipe(Effect.provide(app))
    );
});

test("native parameter resolution acquires narrow demand for a cold object lookup", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const definition: OntologyIR = {
                    ...ir,
                    actionTypes: [
                        {
                            name: "resolve",
                            displayName: "Resolve",

                            parameters: [
                                {
                                    name: "item",
                                    displayName: "Item",
                                    type: Type.objectReference({ objectType: "Item" }),
                                },
                                {
                                    name: "count",
                                    displayName: "Count",
                                    type: Type.integer({}),
                                    defaultValue: Expression.getAt({
                                        source: Expression.lookup({
                                            reference: Expression.inputReference({ name: "item" }),
                                        }),
                                        path: ["count"],
                                    }),
                                },
                            ],
                        },
                    ],
                };
                const loads: CompiledSubset[] = [];
                const replica = yield* makeReplica({
                    ir: definition,
                    namespace: "resolve-cold",
                    tables: yield* Memory.make(),
                    live: false,
                    backend: makeOntologyBackend({
                        ir,
                        name: "fixture",
                        executeFunction: () => Effect.die("No function"),
                        sourceId: "fixture",
                        supportsIdempotency: false,
                        applyAction: () => Effect.die("Resolving defaults cannot submit"),
                        execute: objectExecutor((request) =>
                            Effect.flatMap(compileObjectSubset(ir, request), (subset) =>
                                Effect.sync(() => {
                                    loads.push(subset);
                                    return {
                                        complete: true,
                                        rows: evaluateQuery(
                                            [
                                                { key: "one", value: { id: "one", count: 7 } },
                                                { key: "two", value: { id: "two", count: 99 } },
                                            ],
                                            subset.query
                                        ),
                                    };
                                })
                            )
                        ),
                    }),
                });
                expect(yield* replica.get("Item", "one")).toBeUndefined();
                expect(yield* replica.actions.resolveParameters("resolve", { item: "one" })).toEqual({
                    item: "one",
                    count: 7,
                });
                expect(loads).toHaveLength(1);
                expect(loads[0]?.query?.where).toMatchObject({
                    kind: "eq",
                    value: { right: { kind: "literal", value: { value: "one" } } },
                });
                expect(yield* replica.get("Item", "two")).toBeUndefined();
            })
        )
    );
});
