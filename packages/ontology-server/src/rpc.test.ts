import {
    objectResult,
    coverageSelection,
    objectExecutor,
    readObjects,
    queryData,
    makeQueryCheck,
    makeOntologyBackend,
    supportsActionRetry,
    BackendError,
    liveQueryHandler,
} from "@party-stack/ontology-backend";
import { trackActions } from "@party-stack/ontology-backend/protocol";
import { objectDocument, liveQuery, materializeQuery } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { replicaSessions } from "@party-stack/ontology-replica/infrastructure";
import { Type, type OntologyIR } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import { ontologyDefinitionSignature } from "@party-stack/ontology-storage";
import { eq, field } from "@party-stack/ontology-storage";
import {
    byteSource,
    collectByteBlob,
    digestBytes,
    type ByteInput,
} from "@party-stack/ontology-storage/blobs";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Deferred, Effect, Exit, Fiber, Schedule, Scope, Stream } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { RpcTest } from "effect/rpc";
import { Temporal } from "temporal-polyfill";
import { expect, test, vi } from "vite-plus/test";
import { replicaController } from "../../ontology-replica/lib/internal.js";
import { makeReplica } from "../../ontology-replica/lib/service.js";
import { makeOntologyServer, ontologyServerDispatch, selectOntology } from "./routing.js";
import { makeOntologyProtocolClient, ontologyRpcHandlers, OntologyRpcs } from "./rpc.js";
import { makeOntologyHttpBackend, makeOntologyHttpClient, makeOntologyHttpHandler } from "./rpcHttp.js";
import type { OntologyEndpoint } from "./rpc.js";

const speculativeSource = (connection: OntologyEndpoint) => {
    if (!connection.backend.speculative) throw new Error("Expected speculative replication.");
    return connection.backend.speculative;
};
const selectedView = () => ({ generation: 1, query: objectDocument(objectSubset("Counter")) });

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
    actionTypes: [{ name: "increment", displayName: "Increment", parameters: [] }],
};
const setup = Effect.fnUntraced(function* () {
    return yield* ownedFixture({
        namespace: "rpc",
        ir,
        tables: yield* Memory.make(),
        mutators: {
            increment: (tx) =>
                Effect.gen(function* () {
                    const previous = yield* tx.get("Counter", "one");
                    yield* tx.put("Counter", { id: "one", count: Number(previous?.count ?? 0) + 1 });
                }),
        },
    });
});

const openParent = Effect.fnUntraced(function* (backend: Effect.Success<ReturnType<typeof setup>>) {
    const parent = yield* makeReplica({
        namespace: "rpc-parent",
        ir,
        tables: yield* Memory.make(),
        backend,
        mutators: {
            increment: (tx) =>
                Effect.gen(function* () {
                    const row = yield* tx.get("Counter", "one");
                    yield* tx.put("Counter", { id: "one", count: Number(row?.count ?? 0) + 1 });
                }),
        },
    });
    yield* parent.demand.acquire({ from: { source: { objectType: "Counter" }, binding: "row" } });
    return {
        parent,
        source: { ...backend, sourceId: parent.sourceId, ...replicaSessions(parent) },
    };
});

test.each(["owned", "proxy", "cached-proxy", "replica"] as const)(
    "%s servers install finite Query execution without a custom handler",
    async (kind) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const owned = yield* setup();
                    yield* owned.applyAction({ id: "seed", name: "increment", parameters: {} });
                    const queries = vi.spyOn(owned, "execute");
                    const cache = yield* makeReplica({
                        namespace: "query-cache",
                        ir,
                        tables: yield* Memory.make(),
                        backend: owned,

                        live: false,
                        cache: { objects: false },
                    });
                    const role =
                        kind === "owned"
                            ? { kind, backend: owned }
                            : kind === "proxy"
                              ? { kind, backend: owned, ir }
                              : kind === "cached-proxy"
                                ? { kind, backend: owned, cache }
                                : { kind, backend: owned, replica: cache };
                    const { handleRequest } = yield* makeOntologyServer({
                        enableRealtime: true,
                        ...role,
                        dangerouslyAllowInternalAccess: true as const,
                    }).pipe(
                        Effect.flatMap((server) => makeOntologyHttpHandler(server)),
                        Effect.map((handleRequest) => ({ handleRequest }))
                    );
                    yield* Effect.gen(function* () {
                        const connection = yield* makeOntologyHttpClient({
                            url: "https://ontology.test/rpc",
                        }).pipe(Effect.flatMap((server) => server.ontology()));
                        const result = yield* connection.operations.query({
                            select: [
                                q.sub("counters", {
                                    from: { source: { objectType: "Counter" }, binding: "c" },
                                    where: q.eq(q.field("c", "id"), q.literal("one")),
                                    select: [
                                        q.selectField("id", q.field("c", "id")),
                                        q.selectField(
                                            "doubled",
                                            q.add(q.field("c", "count"), q.field("c", "count"))
                                        ),
                                    ],
                                }),
                            ],
                        });
                        expect(result).toEqual({ counters: [{ id: "one", doubled: 2 }] });
                        expect(queries.mock.calls.filter(([, settings]) => !settings?.coverage)).toHaveLength(
                            kind === "cached-proxy" ? 0 : 1
                        );
                    }).pipe(
                        Effect.provide(FetchHttpClient.layer),
                        Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
                            handleRequest(new Request(input, init))
                        )
                    );
                })
            )
        );
    }
);

test("automatic finite queries reject incomplete source subsets", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* setup();
                const { handleRequest } = yield* makeOntologyServer({
                    enableRealtime: true,
                    kind: "proxy",
                    ir,
                    dangerouslyAllowInternalAccess: true,
                    backend: makeOntologyBackend({
                        ...owned,
                        ir,

                        execute: objectExecutor(() => Effect.succeed({ rows: [], complete: false })),
                    }),
                }).pipe(
                    Effect.flatMap((server) => makeOntologyHttpHandler(server)),
                    Effect.map((handleRequest) => ({ handleRequest }))
                );
                yield* Effect.gen(function* () {
                    const connection = yield* makeOntologyHttpClient({
                        url: "https://ontology.test/rpc",
                    }).pipe(Effect.flatMap((server) => server.ontology()));
                    const result = yield* Effect.result(
                        connection.operations.query({
                            select: [
                                q.sub("counters", {
                                    from: { source: { objectType: "Counter" }, binding: "c" },
                                    select: [q.selectField("id", q.field("c", "id"))],
                                }),
                            ],
                        })
                    );
                    expect(result).toMatchObject({ _tag: "Failure", failure: { kind: "InvalidResponse" } });
                }).pipe(
                    Effect.provide(FetchHttpClient.layer),
                    Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
                        handleRequest(new Request(input, init))
                    )
                );
            })
        )
    );
});

test("RPC preserves scoped journals and mixed per-action retry guarantees", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const definition = {
                    ...ir,
                    actionTypes: [
                        ...ir.actionTypes,
                        { name: "export", displayName: "Export", parameters: [] },
                    ],
                };
                const backend = makeOntologyBackend({
                    name: "scoped",
                    sourceId: "scoped",
                    ir: definition,
                    execute: objectExecutor(() =>
                        Effect.succeed({ rows: [], complete: true, cursor: "start" })
                    ),
                    executeFunction: () => Effect.void,
                    action: (name) => ({
                        supportsIdempotency: name === "increment",
                        apply: ({ id }) => Effect.succeed({ operationId: id, outcome: "committed" }),
                    }),
                    changes: {
                        mode: "journal",
                        objectTypes: ["Counter"],
                        pull: () => Effect.succeed({ cursor: "start", hasMore: false, commits: [] }),
                    },
                });
                const client = yield* RpcTest.makeClient(OntologyRpcs).pipe(
                    Effect.provide(
                        ontologyRpcHandlers({
                            backend,
                            ir: definition,
                            enableRealtime: true,
                            authorize: () => Effect.void,
                        })
                    )
                );
                const remote = yield* makeOntologyProtocolClient(client);
                expect(remote.description.changes).toEqual({
                    mode: "journal",
                    objectTypes: ["Counter"],
                    watch: false,
                });
                expect(remote.backend.changes?.watch).toBeUndefined();
                expect(remote.backend.changes?.objectTypes).toEqual(["Counter"]);
                expect((yield* remote.backend.changes!.pull({})).cursor).toBe("start");
                expect(remote.backend.supportsIdempotency).toBe(false);
                expect(supportsActionRetry(remote.backend, "increment")).toBe(true);
                expect(supportsActionRetry(remote.backend, "export")).toBe(false);
            })
        )
    );
});
test("pin inventories share ordinary ontology RPCs and require parent administrative access", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* setup();
                const replica = yield* makeReplica({
                    ir,
                    backend: owned,
                    tables: yield* Memory.make(),
                    namespace: "pin-rpc",
                });
                let allowed = true;
                const client = yield* RpcTest.makeClient(OntologyRpcs).pipe(
                    Effect.provide(
                        ontologyRpcHandlers({
                            backend: owned,
                            replica,
                            ir,
                            enableRealtime: true,
                            authorize: (request) =>
                                (request.operation === "System" && !allowed) ||
                                request.operation === "ControlOutbox"
                                    ? Effect.fail(
                                          new BackendError({
                                              operation: "system",
                                              kind: "Forbidden",
                                              retryable: false,
                                              message: "Denied",
                                          })
                                      )
                                    : Effect.void,
                        })
                    )
                );
                const remote = yield* makeOntologyProtocolClient(client);
                const pins = yield* remote.systemBackend!;
                const query = {
                    select: [
                        q.sub("counters", {
                            from: { source: { objectType: "Counter" }, binding: "counter" },
                            select: [q.selectField("id", q.field("counter", "id"))],
                        }),
                    ],
                };
                yield* pins.applyAction({
                    id: "pin-request",
                    name: "updatePins",
                    parameters: {
                        change: { set: [{ name: "counters", query }] },
                    },
                });
                expect((yield* readObjects(pins, objectSubset("Pin"))).rows).toHaveLength(1);
                expect(yield* replica.demand.pins.list).toMatchObject([{ name: "counters" }]);
                // The same resource serves the replica's status as its one `Replica` row.
                const status = yield* readObjects(pins, objectSubset("Replica")).pipe(
                    Effect.map((snapshot) => snapshot.rows),
                    Effect.repeat({
                        until: (rows) => rows.length > 0,
                        schedule: Schedule.spaced("10 millis"),
                        times: 100,
                    })
                );
                expect(status).toMatchObject([
                    {
                        key: "replica",
                        value: { id: "replica", reachable: true },
                    },
                ]);
                const deniedControl = yield* Effect.result(
                    pins.applyAction({
                        id: "remove",
                        name: "removePendingAction",
                        parameters: { id: "unowned" },
                    })
                );
                expect(deniedControl).toMatchObject({ _tag: "Failure", failure: { kind: "Forbidden" } });
                // The existing convenience client now uses the same authorized
                // system action, even when it has no speculative session.
                expect(yield* Effect.result(remote.operations.outbox.remove("unowned"))).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "Forbidden" },
                });
                allowed = false;
                const denied = yield* Effect.result(readObjects(pins, objectSubset("Pin")));
                expect(yield* Effect.result(readObjects(pins, objectSubset("PendingAction")))).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "Forbidden" },
                });
                expect(denied).toMatchObject({ _tag: "Failure", failure: { kind: "Forbidden" } });
                // Ordinary application reads are unaffected by the administrative denial.
                expect((yield* readObjects(remote.backend, objectSubset("Counter"))).complete).toBe(true);
            })
        )
    );
});

test("system roots in a mixed query require inspection access before subscribing or replacing a view", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { source: backend } = yield* openParent(yield* setup());
                let allowed = false;
                const rpc = yield* RpcTest.makeClient(OntologyRpcs).pipe(
                    Effect.provide(
                        ontologyRpcHandlers({
                            enableRealtime: true,
                            backend,
                            authorize: (request) =>
                                request.operation === "System" && !allowed
                                    ? Effect.fail(
                                          new BackendError({
                                              operation: "system",
                                              kind: "Forbidden",
                                              retryable: false,
                                              message: "Denied",
                                          })
                                      )
                                    : Effect.void,
                        })
                    )
                );
                const remote = yield* makeOntologyProtocolClient(rpc);
                const parent = speculativeSource(remote);
                const session = yield* parent.openClient();
                const view = {
                    generation: 1,
                    query: objectDocument([
                        objectSubset("Counter"),
                        {
                            from: {
                                source: { ontology: "system", objectType: "PendingAction" },
                                binding: "p",
                            },
                        },
                    ]),
                };
                const blocked = { _tag: "Failure", failure: { kind: "Forbidden" } };
                expect(yield* Effect.result(parent.read(session, view))).toMatchObject(blocked);
                expect(yield* Effect.result(parent.updateView!(session, view))).toMatchObject(blocked);
                expect(
                    yield* Effect.result(
                        Stream.runHead(
                            (yield* remote.backend.liveQuery!(view.query, {
                                delivery: { client: { session, generation: view.generation } },
                            })).frames
                        )
                    )
                ).toMatchObject(blocked);
                allowed = true;
                const unsupported = objectDocument({
                    from: { source: { ontology: "system", objectType: "Pin" }, binding: "pin" },
                });
                expect(
                    yield* Effect.result(parent.read(session, { ...view, query: unsupported }))
                ).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "InvalidRequest" },
                });
                expect((yield* parent.read(session, view)).state.view?.generation).toBe(1);
            })
        )
    );
});

test("domain RPC carries selected state, resumable ordered actions and acknowledgments", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* setup();
                const { parent, source: parentSource } = yield* openParent(owned);
                const operations: string[] = [];
                const client = yield* RpcTest.makeClient(OntologyRpcs).pipe(
                    Effect.provide(
                        ontologyRpcHandlers({
                            enableRealtime: true,
                            backend: parentSource,
                            authorize: (request) =>
                                Effect.sync(() => {
                                    operations.push(request.operation);
                                }),
                        })
                    )
                );
                const source = yield* makeOntologyProtocolClient(client);
                const session = yield* speculativeSource(source).openClient();
                const view = {
                    generation: 1,
                    query: trackActions(
                        objectDocument(objectSubset("Counter", { where: eq(field("id"), "one") })),
                        ["one"]
                    ),
                };
                const request = {
                    session,
                    sequence: 1,
                    invocation: { id: "one", name: "increment", parameters: {} },
                    optimistic: true,
                    view,
                };
                yield* speculativeSource(source).submit(request);
                yield* parent.outbox.wait("one");
                const delivered = yield* speculativeSource(source).read(session, view);
                yield* speculativeSource(source).submit(request);
                expect((yield* speculativeSource(source).read(session, view)).state.objects).toEqual(
                    delivered.state.objects
                );
                expect(delivered.state.objects[0]?.base[0]?.value.count).toBe(1);
                expect(delivered.state.completed[0]?.receipt?.outcome).toBe("committed");
                yield* speculativeSource(source).acknowledge(
                    session,
                    delivered.state.revision,
                    delivered.client.deliveredThrough,
                    view.generation
                );
                expect(
                    (yield* speculativeSource(source).read(session, view)).state.completed[0]?.receipt
                        ?.operationId
                ).toBe("one");
                yield* speculativeSource(source).submit(request);
                expect((yield* readObjects(owned, objectSubset("Counter"))).rows[0]?.value.count).toBe(1);
                const resumed = yield* speculativeSource(source).openClient(session.client);
                expect(resumed.acceptedThrough).toBe(1);
                expect(resumed.connectionId).not.toBe(session.connectionId);
                expect((yield* Effect.result(speculativeSource(source).read(session, view)))._tag).toBe(
                    "Failure"
                );
                expect(operations).toContain("Read");
                expect(operations).toContain("Acknowledge");
            })
        )
    );
});

test("speculative delivery checks its client session before acquiring upstream demand", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* setup();
                const loads = vi.spyOn(owned, "execute");
                const parent = yield* makeReplica({
                    namespace: "delivery-admission",
                    ir,
                    tables: yield* Memory.make(),
                    backend: owned,
                    live: false,
                });
                const source = replicaSessions(parent);
                const session = yield* source.speculative.openClient();
                const result = yield* Effect.result(
                    Effect.scoped(
                        source.liveQuery(objectDocument(objectSubset("Counter")), {
                            delivery: {
                                client: { generation: 1, session: { ...session, connectionId: "stale" } },
                            },
                        })
                    )
                );
                expect(result).toMatchObject({ _tag: "Failure", failure: { kind: "SessionReplaced" } });
                expect(loads).not.toHaveBeenCalled();
            })
        )
    );
});

test.each(["native", "journal", "object"])("live grouped results over RPC with %s wakeups", async (mode) => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* setup();
                const registrations: string[] = [];
                const authorized: string[] = [];
                const register = (mode: string) =>
                    owned.changes!.watch!.pipe(
                        Effect.tap(() =>
                            Effect.sync(() => {
                                registrations.push(mode);
                            })
                        )
                    );
                yield* owned.applyAction({ id: "seed", name: "increment", parameters: {} });
                const client = yield* RpcTest.makeClient(OntologyRpcs).pipe(
                    Effect.provide(
                        ontologyRpcHandlers({
                            enableRealtime: true,
                            backend: {
                                ...owned,
                                // Each fixture exposes only its real delivery path.
                                // A native result should win even when a journal is available.
                                liveQuery:
                                    mode === "native"
                                        ? liveQueryHandler((document, settings) => {
                                              const result = owned.liveQuery!(document, settings);
                                              if (result) registrations.push("native");
                                              return result;
                                          })
                                        : undefined,

                                changes:
                                    mode === "object"
                                        ? undefined
                                        : {
                                              ...owned.changes!,
                                              watch: register("journal"),
                                          },
                                watch:
                                    mode === "object"
                                        ? (doc) =>
                                              doc.select.some(
                                                  (item) => item.kind === "sub" && item.value.query.groupBy
                                              )
                                                  ? undefined
                                                  : register("object")
                                        : undefined,
                            },
                            ir,
                            authorize: (request) =>
                                Effect.sync(() => {
                                    if (request.operation !== "Describe") authorized.push(request.operation);
                                }),
                        })
                    )
                );
                const remote = yield* makeOntologyProtocolClient(client);
                const document = {
                    select: [
                        q.sub("totals", {
                            from: { source: { objectType: "Counter" }, binding: "c" },
                            groupBy: { binding: "group", keys: [] },
                            select: [q.selectField("sum", q.sum(q.field("c", "count")))],
                        }),
                    ],
                };
                const reads = vi.spyOn(remote.backend, "execute");
                const pull = yield* Stream.toPull(materializeQuery(liveQuery(remote.backend, ir, document)));
                expect(yield* pull).toEqual([{ totals: [{ sum: 1 }] }]);
                yield* owned.applyAction({ id: "update", name: "increment", parameters: {} });
                expect(yield* pull).toEqual([{ totals: [{ sum: 2 }] }]);
                expect(authorized).toEqual(["Query", "Watch"]);
                expect(registrations).toEqual([mode]);
                expect(reads).not.toHaveBeenCalled();
            })
        )
    );
});

test.each(["incremental", "snapshot"] as const)(
    "%s state delivery owns demand and releases it when the selection leaves",
    async (deliveryStrategy) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const owned = yield* setup();
                    yield* owned.applyAction({ id: "seed", name: "increment", parameters: {} });
                    const parent = yield* makeReplica({
                        namespace: "delivery-parent",
                        ir,
                        tables: yield* Memory.make(),
                        backend: owned,
                    });
                    const client = yield* RpcTest.makeClient(OntologyRpcs).pipe(
                        Effect.provide(
                            ontologyRpcHandlers({
                                enableRealtime: true,
                                replica: parent,
                                deliveryStrategy,
                                dangerouslyAllowInternalAccess: true,
                                ir,
                                authorize: () => Effect.void,
                            })
                        )
                    );
                    const connection = yield* makeOntologyProtocolClient(client);
                    const child = yield* makeReplica({
                        namespace: "delivery-child",
                        ir,
                        tables: yield* Memory.make(),
                        backend: connection.backend,
                    });
                    const consumer = yield* Scope.make();
                    yield* Effect.addFinalizer(() => Scope.close(consumer, Exit.void));
                    yield* Scope.provide(child.demand.acquire(objectSubset("Counter")), consumer);
                    expect((yield* child.get("Counter", "one"))?.count).toBe(1);
                    expect((yield* parent.status.get).demands.some((d) => d.references > 0)).toBe(true);
                    yield* owned.applyAction({ id: "update", name: "increment", parameters: {} });
                    yield* Effect.promise(() =>
                        vi.waitFor(async () =>
                            expect((await Effect.runPromise(child.get("Counter", "one")))?.count).toBe(2)
                        )
                    );
                    yield* Scope.close(consumer, Exit.void);
                    // Released after the delivery handoff window (5 s), not at once.
                    yield* Effect.promise(() =>
                        vi.waitFor(
                            async () =>
                                expect(
                                    (await Effect.runPromise(parent.status.get)).demands.filter(
                                        (d) => d.references > 0
                                    )
                                ).toHaveLength(0),
                            { timeout: 8_000 }
                        )
                    );
                })
            )
        );
    },
    15_000
);

test.each(["Unavailable", "Forbidden"] as const)(
    "Retained LiveQuery RPC exposes %s after a snapshot without transport retries",
    async (kind) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const owned = yield* setup();
                    const { source } = yield* openParent(owned);
                    let attempts = 0,
                        ready = 0;
                    const client = yield* RpcTest.makeClient(OntologyRpcs).pipe(
                        Effect.provide(
                            ontologyRpcHandlers({
                                enableRealtime: true,
                                backend: {
                                    ...source,
                                    liveQuery: liveQueryHandler(source.liveQuery, {
                                        acknowledge: source.liveQuery?.acknowledge ?? {},
                                        open: (...args) =>
                                            Effect.gen(function* () {
                                                attempts++;
                                                const subscription = yield* source.liveQuery(...args);
                                                return {
                                                    ...subscription,
                                                    frames: Stream.concat(
                                                        subscription.frames.pipe(Stream.take(1)),
                                                        Stream.fail(
                                                            new BackendError({
                                                                operation: "LiveQuery",
                                                                kind,
                                                                retryable: kind === "Unavailable",
                                                                message: "Disconnected.",
                                                            })
                                                        )
                                                    ),
                                                };
                                            }),
                                    }),
                                },
                                authorize: () => Effect.void,
                            })
                        )
                    );
                    const connection = yield* makeOntologyProtocolClient(client);
                    const parent = speculativeSource(connection);
                    const selected = yield* connection.backend.liveQuery!(selectedView().query, {
                        delivery: { client: { session: yield* parent.openClient(), generation: 1 } },
                    });
                    const result = yield* Effect.result(
                        Stream.runForEach(selected.frames, () =>
                            Effect.sync(() => {
                                ready++;
                            })
                        )
                    );
                    expect(ready).toBe(1);
                    expect(result).toMatchObject({ _tag: "Failure", failure: { kind } });
                    expect(attempts).toBe(1);
                })
            )
        );
    }
);

test("native HTTP advertises and transports read-only parameter resolution with portable values", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* setup();
                const { handleRequest } = yield* makeOntologyServer({
                    enableRealtime: true,
                    kind: "owned",
                    backend: {
                        ...owned,
                        resolveActionParameters: (name, parameters) =>
                            Effect.succeed({
                                ...parameters,
                                name,
                                at: Temporal.Instant.from("2026-10-26T00:00:00Z"),
                            }),
                    },
                    dangerouslyAllowInternalAccess: true as const,
                }).pipe(
                    Effect.flatMap((server) => makeOntologyHttpHandler(server)),
                    Effect.map((handleRequest) => ({ handleRequest }))
                );
                yield* Effect.gen(function* () {
                    const backend = yield* makeOntologyHttpBackend({ url: "https://ontology.test/rpc" });
                    expect(backend.resolveActionParameters).toBeDefined();
                    const result = yield* backend.resolveActionParameters!("increment", { count: 4 });
                    expect(result).toMatchObject({ name: "increment", count: 4 });
                    expect(String(result.at)).toBe("2026-10-26T00:00:00Z");
                }).pipe(
                    Effect.provide(FetchHttpClient.layer),
                    Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
                        handleRequest(new Request(input, init))
                    )
                );
                expect(yield* owned.storage.read((tx) => tx.get("Counter", "one"))).toBeUndefined();
            })
        )
    );
});

test("RPC selected delivery releases upstream interest with the client scope", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* setup();
                const { source: parentSource } = yield* openParent(owned);
                let leases = 0;
                const liveQuery = liveQueryHandler(parentSource.liveQuery, {
                    acknowledge: parentSource.liveQuery?.acknowledge ?? {},
                    open: (...args) =>
                        Effect.gen(function* () {
                            yield* Effect.acquireRelease(
                                Effect.sync(() => leases++),
                                () =>
                                    Effect.sync(() => {
                                        leases--;
                                    })
                            );
                            return yield* parentSource.liveQuery(...args);
                        }),
                });
                const client = yield* RpcTest.makeClient(OntologyRpcs).pipe(
                    Effect.provide(
                        ontologyRpcHandlers({
                            enableRealtime: true,
                            backend: {
                                ...parentSource,
                                liveQuery,
                            },
                            authorize: () => Effect.void,
                        })
                    )
                );
                const remote = yield* makeOntologyProtocolClient(client);
                const session = yield* speculativeSource(remote).openClient();
                const consumer = yield* Scope.fork(yield* Effect.scope);
                const initial = yield* Deferred.make<void>();
                let messages = 0;
                yield* Scope.provide(
                    Effect.gen(function* () {
                        const selected = yield* remote.backend.liveQuery!(selectedView().query, {
                            delivery: { client: { session, generation: 1 } },
                        });
                        yield* Effect.forkScoped(
                            Stream.runForEach(selected.frames, (frame) =>
                                Effect.gen(function* () {
                                    if (!frame.end) return;
                                    messages++;
                                    yield* selected.acknowledge({
                                        streamId: frame.streamId,
                                        sequence: frame.sequence,
                                    });
                                    yield* Deferred.succeed(initial, undefined);
                                })
                            )
                        );
                    }),
                    consumer
                );
                yield* Deferred.await(initial);
                expect(leases).toBe(1);
                yield* owned.applyAction({ id: "other", name: "increment", parameters: {} });
                yield* Effect.promise(() => vi.waitFor(() => expect(messages).toBeGreaterThan(1)));
                yield* Scope.close(consumer, Exit.void);
                yield* Effect.promise(() => vi.waitFor(() => expect(leases).toBe(0)));
                expect(
                    (yield* speculativeSource(remote).read(session, selectedView())).state.objects[0]?.base[0]
                        ?.value.count
                ).toBe(1);
            })
        )
    );
});

test("HTTP RPC preserves values/authentication and reacquires interrupted streaming leases", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* setup();
                const { parent, source: parentSource } = yield* openParent(owned);
                let leases = 0;
                let acquisitions = 0;
                const special = {
                    large: 12345678901234567890n,
                    date: new Date("2026-10-20T00:00:00Z"),
                    day: Temporal.PlainDate.from("2026-10-20"),
                    nested: { tags: new Set(["one"]) },
                };
                const handler = yield* makeOntologyHttpHandler({
                    enableRealtime: true,
                    backend: {
                        ...parentSource,
                        speculative: {
                            ...parentSource.speculative,
                            read: (...args) =>
                                parentSource.speculative.read(...args).pipe(
                                    Effect.map((result) => ({
                                        ...result,
                                        state: {
                                            ...result.state,
                                            objects: result.state.objects.map((objects) => ({
                                                ...objects,
                                                base: objects.base.map((row) => ({
                                                    ...row,
                                                    value: { ...row.value, special },
                                                })),
                                            })),
                                        },
                                    }))
                                ),
                        },
                        liveQuery: liveQueryHandler(parentSource.liveQuery, {
                            acknowledge: parentSource.liveQuery?.acknowledge ?? {},
                            open: (...args) =>
                                Effect.gen(function* () {
                                    yield* Effect.acquireRelease(
                                        Effect.sync(() => {
                                            acquisitions++;
                                            leases++;
                                        }),
                                        () =>
                                            Effect.sync(() => {
                                                leases--;
                                            })
                                    );
                                    return yield* parentSource.liveQuery(...args);
                                }),
                        }),
                    },
                    authorize: (_request, headers) =>
                        headers.authorization === "Bearer test"
                            ? Effect.void
                            : Effect.fail(
                                  new BackendError({
                                      operation: "authorize",
                                      kind: "ValidationFailed",
                                      message: "Missing credentials.",
                                      retryable: false,
                                  })
                              ),
                });
                const program = Effect.gen(function* () {
                    const http = yield* HttpClient.HttpClient;
                    const remote = yield* makeOntologyHttpClient({
                        url: "https://ontology.test/rpc",
                    })
                        .pipe(Effect.flatMap((server) => server.ontology()))
                        .pipe(
                            Effect.provideService(
                                HttpClient.HttpClient,
                                HttpClient.mapRequest(
                                    http,
                                    HttpClientRequest.setHeader("authorization", "Bearer test")
                                )
                            )
                        );
                    const session = yield* speculativeSource(remote).openClient();
                    yield* speculativeSource(remote).submit({
                        session,
                        sequence: 1,
                        invocation: { id: "one", name: "increment", parameters: {} },
                        optimistic: true,
                    });
                    yield* parent.outbox.wait("one");
                    const state = yield* speculativeSource(remote).read(session);
                    expect(state.state.objects[0]?.base[0]?.value.special).toEqual(special);
                    const consumer = yield* Scope.fork(yield* Effect.scope);
                    const child = yield* makeReplica({
                        namespace: "http-demand-reconnect",
                        ir,
                        tables: yield* Memory.make(),
                        backend: remote.backend,
                        demand: { idleRetentionMs: 0 },
                    }).pipe(Scope.provide(consumer));
                    yield* Scope.provide(child.demand.acquire(objectSubset("Counter")), consumer);
                    yield* Effect.promise(() =>
                        vi.waitFor(
                            () => {
                                expect(acquisitions).toBe(2);
                                expect(leases).toBe(1);
                            },
                            { timeout: 3_000 }
                        )
                    );
                    expect((yield* child.get("Counter", "one"))?.count).toBe(1);
                    yield* Scope.close(consumer, Exit.void);
                    yield* Effect.promise(() => vi.waitFor(() => expect(leases).toBe(0)));
                    expect(
                        yield* Effect.result(
                            makeOntologyHttpClient({ url: "https://ontology.test/rpc" }).pipe(
                                Effect.flatMap((server) => server.ontology())
                            )
                        )
                    ).toMatchObject({
                        _tag: "Failure",
                        failure: { kind: "ValidationFailed", retryable: false },
                    });
                });
                let interruptDelivery = true;
                yield* program.pipe(
                    Effect.provide(FetchHttpClient.layer),
                    Effect.provideService(FetchHttpClient.Fetch, async (input, init) => {
                        const request = new Request(input, init);
                        const message = JSON.parse(await request.clone().text());
                        const response = await handler(request);
                        if (!interruptDelivery || message.tag !== "LiveQuery") return response;
                        interruptDelivery = false;
                        // Deliver readiness, then cut the body without a terminal RPC frame.
                        return new Response(
                            response.body!.pipeThrough(
                                new TransformStream({
                                    transform(chunk, controller) {
                                        controller.enqueue(chunk);
                                        controller.terminate();
                                    },
                                })
                            ),
                            { headers: response.headers }
                        );
                    })
                );
            })
        )
    );
});

test("RPC authorization runs before source operations, including selected streams", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* setup();
                const { source: parentSource } = yield* openParent(owned);
                const read = vi.fn(parentSource.speculative.read);
                const submit = vi.fn(parentSource.speculative.submit);
                const liveQuery = vi.spyOn(parentSource, "liveQuery");
                const client = yield* RpcTest.makeClient(OntologyRpcs).pipe(
                    Effect.provide(
                        ontologyRpcHandlers({
                            enableRealtime: true,
                            backend: {
                                ...parentSource,
                                speculative: { ...parentSource.speculative, read, submit },
                            },
                            authorize: (request) =>
                                request.operation === "Describe" || request.operation === "OpenClient"
                                    ? Effect.void
                                    : Effect.fail(
                                          new BackendError({
                                              operation: "authorize",
                                              kind: "ValidationFailed",
                                              message: "Not authorized.",
                                              retryable: false,
                                          })
                                      ),
                        })
                    )
                );
                const remote = yield* makeOntologyProtocolClient(client);
                const session = yield* speculativeSource(remote).openClient();
                expect(yield* Effect.result(speculativeSource(remote).read(session))).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "ValidationFailed" },
                });
                expect(
                    yield* Effect.result(
                        speculativeSource(remote).submit({
                            session,
                            sequence: 1,
                            invocation: { id: "one", name: "increment", parameters: {} },
                            optimistic: true,
                        })
                    )
                ).toMatchObject({ _tag: "Failure", failure: { kind: "ValidationFailed" } });
                expect(
                    yield* Effect.result(
                        Stream.runHead(
                            (yield* remote.backend.liveQuery!(selectedView().query, {
                                delivery: { client: { session, generation: 1 } },
                            })).frames
                        )
                    )
                ).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "ValidationFailed" },
                });
                expect(read).not.toHaveBeenCalled();
                expect(submit).not.toHaveBeenCalled();
                expect(liveQuery).not.toHaveBeenCalled();
            })
        )
    );
});

test("helper RPCs authorize independently, preserve values and bytes, and stream owner traces", async () => {
    const { createTraceCapture } = await import("@party-stack/runtime/tracing");
    const { Tracer } = await import("effect");
    const capture = createTraceCapture(500, undefined, false);
    const subscribed = Effect.runSync(Deferred.make<void>());
    const traces = {
        ...capture,
        subscribe: (listener: Parameters<typeof capture.subscribe>[0]) => {
            const unsubscribe = capture.subscribe(listener);
            Effect.runSync(Deferred.succeed(subscribed, undefined));
            return unsubscribe;
        },
    };
    const bytes = new Map<string, Blob>();
    const draft = vi.fn(
        (_parameters: Record<string, unknown>, _settings: { knownParameters?: readonly string[] }) =>
            Effect.succeed({ certain: false as const })
    );
    const operations: string[] = [];
    // Focus this fixture on the real HTTP helper boundary; replica transfer has its own conformance tests.
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* setup();
                const { source: parentSource } = yield* openParent(owned);
                const backend = {
                    ...owned,
                    executeFunction: (_name: string, parameters: Record<string, unknown>) =>
                        Effect.succeed(parameters),
                    validateAction: (
                        _name: string,
                        parameters: Record<string, unknown>,
                        settings?: { knownParameters?: readonly string[] }
                    ) =>
                        settings?.knownParameters
                            ? draft(parameters, settings)
                            : Effect.succeed({
                                  certain: true as const,
                                  value: { kind: "ok" as const, value: undefined },
                              }),
                    attachments: {
                        stage: (handle: { id: string }, input: ByteInput) =>
                            collectByteBlob(input).pipe(
                                Effect.map((blob) => {
                                    bytes.set(handle.id, blob);
                                    return { ...handle, type: blob.type };
                                }),
                                Effect.mapError(
                                    (cause) =>
                                        new BackendError({
                                            operation: "attachment.stage",
                                            kind: "Internal",
                                            message: "Failed upload",
                                            retryable: false,
                                            cause,
                                        })
                                )
                            ),
                        read: (handle: { id: string }) => Effect.succeed(bytes.get(handle.id)!),
                        metadata: (handle: { id: string }) =>
                            Effect.succeed({
                                size: bytes.get(handle.id)!.size,
                                type: bytes.get(handle.id)!.type,
                            }),
                    },
                };
                const replica = yield* makeReplica({
                    namespace: "inspect-owner",
                    ir,
                    tables: yield* Memory.make(),
                    backend: owned,

                    live: false,
                    cache: { objects: false },
                });
                const handler = yield* makeOntologyHttpHandler({
                    enableRealtime: true,
                    replica,
                    backend: {
                        ...backend,
                        sourceId: parentSource.sourceId,
                        speculative: parentSource.speculative,
                        liveQuery: parentSource.liveQuery,
                    },
                    traces,
                    authorize: (request) =>
                        Effect.sync(() => {
                            operations.push(request.operation);
                        }),
                });
                const client = yield* makeOntologyHttpClient({ url: "https://ontology.test/rpc" })
                    .pipe(Effect.flatMap((server) => server.ontology()))
                    .pipe(
                        Effect.provide(FetchHttpClient.layer),
                        Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
                            handler(new Request(input, init))
                        )
                    );
                expect(yield* Effect.result(client.operations.deleteLocalData)).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "NotImplemented" },
                });
                const date = Temporal.PlainDate.from("2026-10-20");
                expect(yield* client.operations.executeFunction("echo", { date })).toEqual({ date });
                expect(yield* client.operations.validate("action", {})).toEqual({
                    certain: true,
                    value: { kind: "ok", value: undefined },
                });
                expect(yield* client.operations.validate("action", {}, [])).toEqual({
                    certain: false,
                });
                expect(draft).toHaveBeenCalledWith({}, { knownParameters: [] });
                const { attachment } = yield* client.operations.attachments.create(
                    new Blob([new Uint8Array([0, 255, 127])], { type: "application/octet-stream" })
                );
                const received = yield* client.operations.attachments.blob(attachment);
                expect(new Uint8Array(yield* Effect.promise(() => received.arrayBuffer()))).toEqual(
                    new Uint8Array([0, 255, 127])
                );
                expect(yield* client.operations.attachments.metadata(attachment)).toMatchObject({
                    size: 3,
                    type: "application/octet-stream",
                });
                // The facade reads upload streams, including a source emitting a single large chunk.
                const data = new Uint8Array(150_000).map((_, index) => index % 251);
                const large = new Blob([data], { type: "application/octet-stream" });
                const materialize = vi.fn(() => Promise.reject(new Error("Whole upload read forbidden")));
                Object.defineProperty(large, "arrayBuffer", { value: materialize });
                Object.defineProperty(large, "stream", {
                    value: () =>
                        new ReadableStream({
                            start(controller) {
                                controller.enqueue(data);
                                controller.close();
                            },
                        }),
                });
                const big = yield* client.operations.attachments.create(large, { id: "large" });
                expect(materialize).not.toHaveBeenCalled();
                const downloaded = yield* client.operations.attachments.blob(big.attachment);
                expect(new Uint8Array(yield* Effect.promise(() => downloaded.arrayBuffer()))).toEqual(data);
                const empty = yield* client.operations.attachments.create(new Blob([]), { id: "empty" });
                expect((yield* client.operations.attachments.blob(empty.attachment)).size).toBe(0);
                expect(operations).not.toContain("ReplicaStatus");
                const stopMonitoring = client.operations.replicaMonitor.subscribe(() => undefined);
                yield* Effect.addFinalizer(() => Effect.sync(stopMonitoring));
                yield* Effect.promise(() =>
                    vi.waitFor(() =>
                        expect(client.operations.replicaMonitor.getSnapshot().status).toMatchObject({
                            sourceId: replica.sourceId,
                            mode: "adapter",
                            demands: [],
                            loadCount: 0,
                        })
                    )
                );
                // Inspecting the owner does not acquire demand or call the backend.
                expect((yield* replica.status.get).loadCount).toBe(0);
                const unsubscribe = client.operations.traces.subscribe(() => undefined);
                yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
                yield* Deferred.await(subscribed);
                yield* Effect.gen(function* () {
                    const span = yield* Effect.currentSpan;
                    span.event("replica.invalidation", 1_000_000n, {
                        diagnostic: true,
                        count: 3,
                        token: "secret",
                    });
                }).pipe(
                    Effect.withSpan("Replica.owner", { attributes: { activity: "subscription" } }),
                    Effect.provideService(Tracer.Tracer, traces.tracer)
                );
                yield* Effect.promise(() =>
                    vi.waitFor(() =>
                        expect(
                            client.operations.traces
                                .getSnapshot()
                                .some((trace) => trace.name === "Replica.owner")
                        ).toBe(true)
                    )
                );
                expect(
                    client.operations.traces.getSnapshot().find((trace) => trace.name === "Replica.owner")
                ).toMatchObject({
                    attributes: { activity: "subscription" },
                    eventCount: 1,
                    events: [{ name: "replica.invalidation", at: 1, attributes: { count: 3 } }],
                });
                yield* Effect.exit(
                    Effect.interrupt.pipe(
                        Effect.withSpan("stopped"),
                        Effect.provideService(Tracer.Tracer, traces.tracer)
                    )
                );
                yield* Effect.exit(
                    Effect.fail(new Error("Connection refused")).pipe(
                        Effect.withSpan("failed"),
                        Effect.provideService(Tracer.Tracer, traces.tracer)
                    )
                );
                yield* Effect.promise(() =>
                    vi.waitFor(() => {
                        expect(
                            client.operations.traces.getSnapshot().find((trace) => trace.name === "stopped")
                        ).toMatchObject({ outcome: "interrupted" });
                        expect(
                            client.operations.traces.getSnapshot().find((trace) => trace.name === "failed")
                        ).toMatchObject({
                            outcome: "failure",
                            error: { kind: "Error", message: "Connection refused" },
                        });
                    })
                );
                client.operations.traces.clear();
                expect(traces.getSnapshot()).toEqual([]);
                yield* Effect.promise(() =>
                    vi.waitFor(() => expect(client.operations.traces.getSnapshot()).toEqual([]))
                );
                expect(operations).toEqual(
                    expect.arrayContaining([
                        "ExecuteFunction",
                        "ValidateAction",
                        "CreateAttachment",
                        "ReadAttachment",
                        "AttachmentMetadata",
                        "Traces",
                        "ReplicaStatus",
                    ])
                );
            })
        )
    );
});

test("stateless backend calls use the same HTTP server without opening a replica session", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* setup();
                const { handleRequest } = yield* makeOntologyServer({
                    enableRealtime: true,
                    kind: "proxy",
                    backend: owned,
                    ir,
                    dangerouslyAllowInternalAccess: true as const,
                }).pipe(
                    Effect.flatMap((server) => makeOntologyHttpHandler(server)),
                    Effect.map((handleRequest) => ({ handleRequest }))
                );
                yield* Effect.gen(function* () {
                    const backend = yield* makeOntologyHttpBackend({ url: "https://ontology.test/rpc" });
                    const receipt = yield* backend.applyAction({
                        id: "stateless",
                        name: "increment",
                        parameters: {},
                    });
                    expect(receipt.outcome).toBe("committed");
                    const snapshot = yield* readObjects(backend, objectSubset("Counter"));
                    expect(snapshot.rows[0]?.value.count).toBe(1);
                    expect(yield* backend.validateAction!("increment", {})).toEqual({ certain: false });
                    const changes = yield* backend.changes!.pull({});
                    expect(changes.commits.flatMap((commit) => commit.changes)).toContainEqual({
                        kind: "put",
                        objectType: "Counter",
                        key: "one",
                        value: { id: "one", count: 1 },
                    });
                }).pipe(
                    Effect.provide(FetchHttpClient.layer),
                    Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
                        handleRequest(new Request(input, init))
                    )
                );
            })
        )
    );
});

test("authorization makes an owned server read-only and defects never escape as provider details", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* setup();
                const handleRequest = yield* makeOntologyHttpHandler({
                    enableRealtime: true,
                    backend: {
                        ...owned,
                        execute: (requestDocument, requestSettings) => {
                            if (requestSettings?.coverage)
                                return coverageSelection(requestDocument, requestSettings).pipe(
                                    Effect.flatMap(() => {
                                        return Effect.die(new Error("private-token"));
                                    }),
                                    Effect.map((snapshot) => objectResult(snapshot))
                                );
                            return owned.execute(requestDocument, requestSettings);
                        },
                    },
                    ir,
                    authorize: (request) =>
                        request.operation === "ApplyAction"
                            ? Effect.fail(
                                  new BackendError({
                                      operation: "authorize",
                                      kind: "Forbidden",
                                      message: "private policy",
                                      retryable: false,
                                      actionOutcome: "not-committed",
                                  })
                              )
                            : Effect.void,
                });
                yield* Effect.gen(function* () {
                    const backend = yield* makeOntologyHttpBackend({ url: "https://ontology.test/rpc" });
                    const denied = yield* Effect.result(
                        backend.applyAction({ id: "denied", name: "increment", parameters: {} })
                    );
                    expect(denied).toMatchObject({
                        _tag: "Failure",
                        failure: { kind: "Forbidden", actionOutcome: "not-committed" },
                    });
                    expect(JSON.stringify(denied)).not.toContain("private policy");
                    const defect = yield* Effect.result(readObjects(backend, objectSubset("Counter")));
                    expect(defect).toMatchObject({
                        _tag: "Failure",
                        failure: { kind: "Internal", actionOutcome: "unknown" },
                    });
                    expect(JSON.stringify(defect)).not.toContain("private-token");
                }).pipe(
                    Effect.provide(FetchHttpClient.layer),
                    Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
                        handleRequest(new Request(input, init))
                    )
                );
                expect((yield* readObjects(owned, objectSubset("Counter"))).rows).toEqual([]);
            })
        )
    );
});

test.each(["owned", "replica"] as const)(
    "%s child uses one delivery and submission path when a journal is also available",
    async (kind) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const owned = yield* setup();
                    yield* owned.applyAction({ id: "seed", name: "increment", parameters: {} });
                    const started = yield* Deferred.make<void>();
                    const release = yield* Deferred.make<void>();
                    const authority: typeof owned = {
                        ...owned,
                        applyAction: (request) =>
                            Effect.gen(function* () {
                                yield* Deferred.succeed(started, undefined);
                                yield* Deferred.await(release);
                                return yield* owned.applyAction(request);
                            }),
                    };
                    const role =
                        kind === "owned"
                            ? { kind, backend: authority }
                            : { kind, backend: authority, replica: (yield* openParent(authority)).parent };
                    const handleRequest = yield* makeOntologyServer({
                        ...role,
                        enableRealtime: true,
                        dangerouslyAllowInternalAccess: true as const,
                    }).pipe(Effect.flatMap((server) => makeOntologyHttpHandler(server)));
                    yield* Effect.scoped(
                        Effect.gen(function* () {
                            const { backend } = yield* makeOntologyHttpClient({
                                url: "https://ontology.test/rpc",
                            }).pipe(Effect.flatMap((server) => server.ontology()));
                            expect(!!backend.speculative).toBe(kind === "replica");
                            const query = vi.spyOn(backend, "execute");
                            const pull = vi.spyOn(backend.changes!, "pull");
                            const apply = vi.spyOn(backend, "applyAction");
                            let holdView = false;
                            const resumeView = yield* Deferred.make<void>();
                            const open = backend.liveQuery!;
                            const delivery = vi.spyOn(backend, "liveQuery").mockImplementation(
                                liveQueryHandler(open, {
                                    acknowledge: open?.acknowledge ?? {},
                                    open: (...args) =>
                                        open(...args).pipe(
                                            Effect.map((stream) => ({
                                                ...stream,
                                                frames: stream.frames.pipe(
                                                    Stream.tap(() =>
                                                        holdView && kind === "replica"
                                                            ? Deferred.await(resumeView)
                                                            : Effect.void
                                                    )
                                                ),
                                            }))
                                        ),
                                })
                            );
                            const submit = backend.speculative && vi.spyOn(backend.speculative, "submit");
                            const child = yield* makeReplica({
                                namespace: "child-" + kind,
                                ir,
                                backend,
                                tables: yield* Memory.make(),
                                mutators: {
                                    increment: (tx) =>
                                        Effect.gen(function* () {
                                            const previous = yield* tx.get("Counter", "one");
                                            yield* tx.put("Counter", {
                                                id: "one",
                                                count: Number(previous?.count ?? 0) + 1,
                                            });
                                        }),
                                },
                            });
                            const counters = objectSubset("Counter");
                            const document = objectDocument(counters);
                            yield* child.demand.acquire(counters);
                            expect(yield* child.query(document, { readFrom: "local" })).toEqual(
                                yield* child.query(document, { readFrom: "committed" })
                            );
                            expect(query).toHaveBeenCalledTimes(1);
                            const id = "from-child";
                            holdView = true;
                            const confirmed = yield* child.actions
                                .apply({ id, name: "increment", parameters: {} }, { optimistic: true })
                                .pipe(Effect.forkScoped);
                            yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
                            yield* Effect.addFinalizer(() => Deferred.succeed(resumeView, undefined));
                            yield* Deferred.await(started);
                            expect(yield* child.outbox.wait(id, { until: "accepted" })).toBeUndefined();
                            if (kind === "replica") {
                                // Submit has returned, but no parent frame can have arrived.
                                // The child still owns its prediction until the handoff.
                                const accepted = yield* child.outbox.get(id);
                                expect(accepted.parentAcceptance).toBeDefined();
                                expect(accepted.pending?.state).toBe("acknowledged");
                                expect(accepted.receipt).toBeUndefined();
                                expect(yield* child.outbox.entries).toMatchObject([{ forwarding: true }]);
                                expect(yield* child.confirmed.get("Counter", "one")).toEqual({
                                    id: "one",
                                    count: 1,
                                });
                                expect(yield* child.query(document, { readFrom: "local" })).toEqual({
                                    rows: [{ value: { id: "one", count: 2 } }],
                                });
                                yield* Deferred.succeed(resumeView, undefined);
                                // Wait for the action and inherited row to arrive together,
                                // independently of the response to Submit.
                                yield* child.outbox.entries.pipe(
                                    Effect.repeat({
                                        until: (entries) =>
                                            entries.some(
                                                (entry) => entry.invocation.id === id && !entry.forwarding
                                            ),
                                        schedule: Schedule.spaced("5 millis"),
                                    })
                                );
                            }
                            const pending = yield* child.outbox.get(id);
                            expect(!!pending.parentAcceptance).toBe(kind === "replica");
                            expect(pending.receipt).toBeUndefined();
                            expect(yield* child.outbox.entries).toHaveLength(1);
                            expect(yield* child.confirmed.get("Counter", "one")).toEqual({
                                id: "one",
                                count: 1,
                            });
                            expect(yield* child.query(document, { readFrom: "local" })).toEqual({
                                rows: [{ value: { id: "one", count: 2 } }],
                            });
                            yield* Deferred.succeed(release, undefined);
                            expect((yield* Fiber.join(confirmed)).outcome).toBe("committed");
                            expect(yield* child.outbox.entries).toHaveLength(0);
                            expect(yield* child.confirmed.get("Counter", "one")).toEqual({
                                id: "one",
                                count: 2,
                            });
                            const current = yield* child.query(document, { readFrom: "local" });
                            expect(current).toEqual(yield* child.query(document, { readFrom: "committed" }));
                            expect(
                                (yield* readObjects(owned, counters)).rows.map((row) => row.value)
                            ).toEqual([{ id: "one", count: 2 }]);
                            expect(pull).not.toHaveBeenCalled();
                            expect(delivery).toHaveBeenCalled();
                            for (const [, settings] of delivery.mock.calls)
                                expect(!!settings.delivery.client).toBe(kind === "replica");
                            if (kind === "replica") {
                                expect(submit).toHaveBeenCalledTimes(1);
                                expect(apply).not.toHaveBeenCalled();
                            } else {
                                expect(apply).toHaveBeenCalledTimes(1);
                            }
                        })
                    ).pipe(
                        Effect.provide(FetchHttpClient.layer),
                        Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
                            handleRequest(new Request(input, init))
                        )
                    );
                })
            )
        );
    }
);

test("a replica server keeps its committed facet separate from speculative publication", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* setup();
                const replica = yield* makeReplica({
                    namespace: "composed-server",
                    ir,
                    backend: owned,
                    tables: yield* Memory.make(),
                    live: false,
                    network: { online: Effect.succeed(false), changes: Stream.never },
                    mutators: { increment: (tx) => tx.put("Counter", { id: "one", count: 1 }) },
                });
                yield* replicaController(replica).enqueue({ id: "local", name: "increment", parameters: {} });
                const { handleRequest } = yield* makeOntologyServer({
                    enableRealtime: true,
                    kind: "replica",
                    replica,
                    backend: owned,
                    dangerouslyAllowInternalAccess: true,
                }).pipe(
                    Effect.flatMap((server) => makeOntologyHttpHandler(server)),
                    Effect.map((handleRequest) => ({ handleRequest }))
                );
                yield* Effect.gen(function* () {
                    const connection = yield* makeOntologyHttpClient({
                        url: "https://ontology.test/rpc",
                    }).pipe(Effect.flatMap((server) => server.ontology()));
                    expect(connection.backend.changes).toBeDefined();
                    expect((yield* readObjects(connection.backend, objectSubset("Counter"))).rows).toEqual(
                        []
                    );
                    const source = speculativeSource(connection);
                    const session = yield* source.openClient();
                    const selected = yield* source.read(session, {
                        generation: 1,
                        query: objectDocument(objectSubset("Counter")),
                    });
                    expect(selected.state.objects[0]?.base).toEqual([]);
                    expect(selected.state.objects[0]?.overrides[0]).toMatchObject({
                        key: "one",
                        value: { deleted: false, value: { id: "one", count: 1 } },
                    });
                }).pipe(
                    Effect.provide(FetchHttpClient.layer),
                    Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
                        handleRequest(new Request(input, init))
                    )
                );
                expect(yield* replicaController(replica).pending).toHaveLength(1);
                expect((yield* readObjects(owned, objectSubset("Counter"))).rows).toEqual([]);
            })
        )
    );
});

test("a failing error-disclosure policy cannot leak its defect over RPC", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* setup();
                const handleRequest = yield* makeOntologyHttpHandler({
                    enableRealtime: true,
                    backend: owned,
                    errors: () => {
                        throw new Error("private-policy-detail");
                    },
                    authorize: (request) =>
                        request.operation === "ApplyAction"
                            ? Effect.fail(
                                  new BackendError({
                                      operation: "authorize",
                                      kind: "Forbidden",
                                      message: "secret",
                                      retryable: false,
                                  })
                              )
                            : Effect.void,
                });
                yield* Effect.gen(function* () {
                    const backend = yield* makeOntologyHttpBackend({ url: "https://ontology.test/rpc" });
                    const result = yield* Effect.result(
                        backend.applyAction({ id: "policy-defect", name: "increment", parameters: {} })
                    );
                    expect(result).toMatchObject({
                        _tag: "Failure",
                        failure: { kind: "Internal", actionOutcome: "unknown" },
                    });
                    expect(JSON.stringify(result)).not.toMatch(/secret|private-policy-detail/);
                }).pipe(
                    Effect.provide(FetchHttpClient.layer),
                    Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
                        handleRequest(new Request(input, init))
                    )
                );
            })
        )
    );
});

test("only replica servers advertise speculative state; owned and proxy roles expose the committed adapter", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* setup();
                const replica = yield* makeReplica({
                    namespace: "roles",
                    ir,
                    tables: yield* Memory.make(),
                    backend: owned,
                    live: false,
                });
                // Upstream can itself be a replica. Proxies must never forward its raw sessions.
                const upstream = {
                    ...owned,
                    sourceId: replica.sourceId,
                    ...replicaSessions(replica),
                };
                const roles: readonly import("./composition.js").OntologyBindingOptions[] = [
                    { kind: "owned", backend: owned, dangerouslyAllowInternalAccess: true },
                    { kind: "proxy", backend: upstream, dangerouslyAllowInternalAccess: true, ir },
                    {
                        kind: "cached-proxy",
                        backend: upstream,
                        cache: replica,
                        dangerouslyAllowInternalAccess: true,
                        ir,
                    },
                    { kind: "replica", backend: owned, replica, dangerouslyAllowInternalAccess: true },
                ];
                for (const options of roles) {
                    const { handleRequest } = yield* makeOntologyServer({
                        ...options,
                        enableRealtime: true,
                    }).pipe(
                        Effect.flatMap((server) => makeOntologyHttpHandler(server)),
                        Effect.map((handleRequest) => ({ handleRequest }))
                    );
                    yield* Effect.gen(function* () {
                        const connection = yield* makeOntologyHttpClient({
                            url: "https://ontology.test/rpc",
                        }).pipe(Effect.flatMap((server) => server.ontology()));
                        expect(Boolean(connection.backend.speculative)).toBe(options.kind === "replica");
                        expect(Boolean(connection.description.speculative)).toBe(options.kind === "replica");
                        expect(connection.definitionHash).toBe(
                            yield* digestBytes({
                                type: "application/json",
                                stream: Stream.make(
                                    new TextEncoder().encode(ontologyDefinitionSignature(ir))
                                ),
                            })
                        );
                        expect(connection.backend.changes).toBeDefined();
                        expect(
                            (yield* readObjects(connection.backend, objectSubset("Counter"))).complete
                        ).toBe(true);
                    }).pipe(
                        Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
                            handleRequest(new Request(input, init))
                        )
                    );
                }
            })
        ).pipe(Effect.provide(FetchHttpClient.layer))
    );
});

test.each(["absent", "read-only", "read-write"] as const)(
    "HTTP preserves %s attachment capabilities",
    async (mode) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const owned = yield* setup();
                    const { handleRequest } = yield* makeOntologyServer({
                        enableRealtime: true,
                        kind: "proxy",
                        ir,
                        dangerouslyAllowInternalAccess: true,
                        backend: {
                            ...owned,
                            attachments:
                                mode === "absent"
                                    ? undefined
                                    : {
                                          stage:
                                              mode === "read-write"
                                                  ? (value) => Effect.succeed(value)
                                                  : undefined,
                                          read: () => Effect.succeed(new Blob(["test"])),
                                          metadata: () => Effect.succeed({ size: 4 }),
                                      },
                        },
                    }).pipe(
                        Effect.flatMap((server) => makeOntologyHttpHandler(server)),
                        Effect.map((handleRequest) => ({ handleRequest }))
                    );
                    yield* Effect.gen(function* () {
                        const connection = yield* makeOntologyHttpClient({
                            url: "https://ontology.test/rpc",
                        }).pipe(Effect.flatMap((server) => server.ontology()));
                        expect(Boolean(connection.backend.attachments)).toBe(mode !== "absent");
                        expect(Boolean(connection.backend.attachments?.stage)).toBe(mode === "read-write");
                        expect(connection.backend.encrypted).toBeUndefined();
                        if (connection.backend.attachments) {
                            const blob = yield* collectByteBlob(
                                yield* connection.backend.attachments.read({ id: "file" })
                            );
                            expect(yield* Effect.promise(() => blob.text())).toBe("test");
                        }
                    }).pipe(
                        Effect.provide(FetchHttpClient.layer),
                        Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
                            handleRequest(new Request(input, init))
                        )
                    );
                })
            )
        );
    }
);

test("HTTP Watch runs version checks on the server and observes a write during the first read", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* setup();
                yield* owned.applyAction({ id: "one", name: "increment", parameters: {} });
                const calls: string[] = [];
                let token = "private-initial";
                const check = yield* makeQueryCheck({
                    intervalMs: 100,
                    version: Effect.sync(() => {
                        calls.push("check");
                        return token;
                    }),
                });
                const handler = yield* makeOntologyHttpHandler({
                    enableRealtime: true,
                    ir,
                    backend: {
                        ...owned,
                        changes: undefined,
                        liveQuery: undefined,
                        watch: undefined,
                        check: () => check,
                        execute: (requestDocument, requestSettings) => {
                            if (requestSettings?.coverage)
                                return owned.execute(requestDocument, requestSettings);
                            return (() => {
                                const document = requestDocument;
                                const options = requestSettings;
                                return queryData(owned, document, options).pipe(
                                    Effect.tap(() =>
                                        Effect.gen(function* () {
                                            calls.push("query");
                                            if (token === "private-initial") {
                                                yield* owned.applyAction({
                                                    id: "two",
                                                    name: "increment",
                                                    parameters: {},
                                                });
                                                token = "private-next";
                                            }
                                        })
                                    )
                                );
                            })().pipe(Effect.map((data) => ({ data })));
                        },
                    },
                    authorize: () => Effect.void,
                });
                yield* Effect.gen(function* () {
                    const remote = yield* makeOntologyHttpClient({ url: "https://ontology.test/rpc" }).pipe(
                        Effect.flatMap((server) => server.ontology())
                    );
                    expect(remote.description.watch).toBe(true);
                    expect(remote.backend.check).toBeUndefined();
                    expect(remote.backend.changes).toBeUndefined();
                    expect(JSON.stringify(remote.description)).not.toContain("private-");
                    const doc = {
                        select: [
                            q.sub("totals", {
                                from: { source: { objectType: "Counter" }, binding: "c" },
                                groupBy: { binding: "group", keys: [] },
                                select: [q.selectField("sum", q.sum(q.field("c", "count")))],
                            }),
                        ],
                    };
                    const result = yield* materializeQuery(liveQuery(remote.backend, ir, doc)).pipe(
                        Stream.take(2),
                        Stream.runCollect,
                        Effect.timeout("4 seconds")
                    );
                    expect(result).toEqual([{ totals: [{ sum: 1 }] }, { totals: [{ sum: 2 }] }]);
                    expect(calls[0]).toBe("check");
                    expect(calls.filter((v) => v === "query")).toHaveLength(2);
                }).pipe(
                    Effect.provide(FetchHttpClient.layer),
                    Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
                        handler(new Request(input, init))
                    )
                );
            })
        )
    );
});

test("committed RPC subset watching preserves provider hints and releases its scope", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* setup();
                let watchers = 0;
                const events: unknown[] = [];
                const client = yield* RpcTest.makeClient(OntologyRpcs).pipe(
                    Effect.provide(
                        ontologyRpcHandlers({
                            enableRealtime: true,
                            backend: {
                                ...owned,
                                watch: () =>
                                    Effect.acquireRelease(
                                        Effect.sync(() => {
                                            watchers++;
                                            return Stream.concat(Stream.make(undefined), Stream.never);
                                        }),
                                        () =>
                                            Effect.sync(() => {
                                                watchers--;
                                            })
                                    ),
                                refresh: () => ({ pollIntervalMs: false }),
                            },
                            ir,
                            authorize: () => Effect.void,
                        })
                    )
                );
                const connection = yield* makeOntologyProtocolClient(client);
                expect(connection.description.speculative).toBeUndefined();
                expect(connection.backend.watch).toBeDefined();
                const subscription = yield* Scope.make();
                yield* Scope.provide(
                    Stream.runForEach(
                        Stream.unwrap(connection.backend.watch!(objectDocument(objectSubset("Counter")))!),
                        (event) =>
                            Effect.sync(() => {
                                events.push(event);
                            })
                    ).pipe(Effect.forkScoped),
                    subscription
                );
                yield* Effect.promise(() => vi.waitFor(() => expect(watchers).toBe(1)));
                yield* Effect.promise(() => vi.waitFor(() => expect(events).toEqual([undefined])));
                yield* Scope.close(subscription, Exit.void);
                expect(watchers).toBe(0);
            })
        )
    );
});

test.each(["watchSubset", "changes"] as const)(
    "RPC %s exposes failed watch attempts to replica supervision",
    async (hook) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const owned = yield* setup();
                    const failure = new BackendError({
                        operation: "test.watch",
                        kind: "RateLimited",
                        retryable: true,
                        retryAfterMs: 30_000,
                        message: "Try later.",
                    });
                    const client = yield* RpcTest.makeClient(OntologyRpcs).pipe(
                        Effect.provide(
                            ontologyRpcHandlers({
                                enableRealtime: true,
                                backend: {
                                    ...owned,
                                    watch: () => Effect.succeed(Stream.fail(failure)),
                                    changes: {
                                        ...owned.changes!,
                                        watch: Effect.succeed(Stream.fail(failure)),
                                    },
                                },
                                ir,
                                errors: "forward",
                                authorize: () => Effect.void,
                            })
                        )
                    );
                    const connection = yield* makeOntologyProtocolClient(client);
                    const stream =
                        hook === "changes"
                            ? connection.backend.changes!.watch!
                            : connection.backend.watch!(objectDocument(objectSubset("Counter")))!;
                    const result = yield* Effect.result(
                        Stream.runDrain(Stream.unwrap(stream)).pipe(Effect.timeout(200))
                    );
                    expect(result).toMatchObject({
                        _tag: "Failure",
                        failure: { kind: "RateLimited", retryable: true, retryAfterMs: 30_000 },
                    });
                })
            )
        );
    }
);

test.each([
    "InvalidRequest",
    "InvalidResponse",
    "InvalidConfiguration",
    "ValidationFailed",
    "HistoryExpired",
] as const)("RPC preserves %s in the typed failure channel", async (kind) => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* setup();
                const client = yield* RpcTest.makeClient(OntologyRpcs).pipe(
                    Effect.provide(
                        ontologyRpcHandlers({
                            enableRealtime: true,
                            backend: {
                                ...owned,
                                execute: (requestDocument, requestSettings) => {
                                    if (requestSettings?.coverage)
                                        return coverageSelection(requestDocument, requestSettings).pipe(
                                            Effect.flatMap(() => {
                                                return Effect.fail(
                                                    new BackendError({
                                                        operation: "loadSubset",
                                                        kind,
                                                        message: "private detail",
                                                        retryable: false,
                                                    })
                                                );
                                            }),
                                            Effect.map((snapshot) => objectResult(snapshot))
                                        );
                                    return owned.execute(requestDocument, requestSettings);
                                },
                            },
                            authorize: () => Effect.void,
                        })
                    )
                );
                const result = yield* Effect.result(
                    client.Query({ document: objectDocument(objectSubset("Counter")), coverage: true })
                );
                expect(result).toMatchObject({
                    _tag: "Failure",
                    failure: { _tag: "BackendError", kind, retryable: false },
                });
                expect(result._tag === "Failure" && result.failure instanceof BackendError).toBe(true);
                expect(JSON.stringify(result)).not.toContain("private detail");
            })
        )
    );
});

test.each(
    (["owned", "cached-proxy", "replica"] as const).flatMap((kind) =>
        (["snapshot", "incremental"] as const).map((deliveryStrategy) => ({ kind, deliveryStrategy }))
    )
)(
    "$kind HTTP $deliveryStrategy delivery preserves external edits and action settlement",
    async ({ kind, deliveryStrategy }) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const owned = yield* setup();
                    yield* owned.applyAction({ id: "seed", name: "increment", parameters: {} });
                    const execute = Effect.fnUntraced(function* (
                        tx: import("@party-stack/ontology-backend/owned").OwnedTransaction
                    ) {
                        const old = yield* tx.get("Counter", "one");
                        yield* tx.put("Counter", { id: "one", count: Number(old?.count ?? 0) + 1 });
                    });
                    const parent = yield* makeReplica({
                        namespace: `http-${kind}`,
                        ir,
                        mutators: { increment: execute },
                        backend: owned,
                        tables: yield* Memory.make(),
                        live: false,
                    });
                    const common = {
                        enableRealtime: true,
                        ir,
                        deliveryStrategy,
                        dangerouslyAllowInternalAccess: true as const,
                    };
                    const { handleRequest } = yield* makeOntologyServer(
                        kind === "owned"
                            ? { ...common, kind, backend: owned }
                            : kind === "cached-proxy"
                              ? { ...common, kind, backend: owned, cache: parent }
                              : { ...common, kind, backend: owned, replica: parent }
                    ).pipe(
                        Effect.flatMap((server) => makeOntologyHttpHandler(server)),
                        Effect.map((handleRequest) => ({ handleRequest }))
                    );
                    const wait = (condition: Effect.Effect<boolean, BackendError>) =>
                        Effect.gen(function* () {
                            while (!(yield* condition)) yield* Effect.sleep(2);
                        }).pipe(Effect.timeout("3 seconds"));
                    yield* Effect.gen(function* () {
                        const connection = yield* makeOntologyHttpClient({
                            url: "https://ontology.test/rpc",
                        }).pipe(Effect.flatMap((server) => server.ontology()));
                        if (kind === "replica") {
                            // Its ordinary committed facet must use the endpoint's advertised identity too.
                            yield* Effect.scoped(
                                Effect.gen(function* () {
                                    const subscription = yield* connection.backend.liveQuery!(
                                        objectDocument(objectSubset("Counter")),
                                        { delivery: {} }
                                    );
                                    const pull = yield* Stream.toPull(subscription.frames);
                                    for (;;) {
                                        const frames = yield* pull;
                                        const end = frames.find((frame) => frame.end);
                                        if (end) {
                                            expect(end.metadata?.sourceId).toBe(connection.backend.sourceId);
                                            yield* subscription.acknowledge(end);
                                            break;
                                        }
                                    }
                                })
                            );
                        }
                        const child = yield* makeReplica({
                            namespace: "http-child",
                            ir,
                            mutators: { increment: execute },
                            tables: yield* Memory.make(),
                            backend: connection.backend,
                        });
                        // The projected query is the only consumer. No explicit demand, action
                        // interests, generation, manual child sync or knowledge of delivery mode.
                        const pullResult = yield* Stream.toPull(
                            child.liveQuery({
                                select: [
                                    q.sub("counters", {
                                        from: { source: { objectType: "Counter" }, binding: "row" },
                                        select: [q.selectField("count", q.field("row", "count"))],
                                    }),
                                ],
                            })
                        );
                        const expectCount = (count: number) =>
                            pullResult.pipe(
                                Effect.timeout("3 seconds"),
                                Effect.map(([batch]) => {
                                    expect(batch.reset).toBe(count === 1);
                                    expect(batch.roots).toEqual({
                                        counters: {
                                            kind: "rows",
                                            removed: [],
                                            rows: [{ key: "one", after: null, value: { count } }],
                                        },
                                    });
                                })
                            );
                        yield* expectCount(1);
                        expect((yield* child.get("Counter", "one"))?.count).toBe(1);
                        yield* owned.applyAction({ id: "external", name: "increment", parameters: {} });
                        if (kind !== "owned") yield* parent.syncOnce;
                        yield* expectCount(2);
                        expect((yield* child.get("Counter", "one"))?.count).toBe(2);
                        yield* replicaController(child).enqueue({
                            id: "http-write",
                            name: "increment",
                            parameters: {},
                        });
                        if (kind === "replica") {
                            yield* wait(
                                replicaController(parent).pending.pipe(
                                    Effect.map((entries) =>
                                        entries.some((entry) => entry.invocation.id === "http-write")
                                    )
                                )
                            );
                            yield* parent.syncOnce;
                        }
                        yield* wait(
                            child.outbox
                                .get("http-write")
                                .pipe(Effect.map((status) => status.receipt?.outcome === "committed"))
                        );
                        yield* expectCount(3);
                        expect((yield* child.get("Counter", "one"))?.count).toBe(3);
                        expect(Boolean(connection.backend.speculative)).toBe(kind === "replica");
                        expect(child.upstreamKind).toBe(
                            connection.description.speculative ? "speculative" : "committed"
                        );
                        expect(connection.backend.liveQuery?.acknowledge?.committed).toBeDefined();
                        if (deliveryStrategy === "snapshot")
                            expect(connection.backend.changes).toBeUndefined();
                        if (connection.backend.speculative)
                            expect(connection.backend.liveQuery?.acknowledge?.speculative).toBeDefined();
                    }).pipe(
                        Effect.provide(FetchHttpClient.layer),
                        Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
                            handleRequest(new Request(input, init))
                        )
                    );
                })
            )
        );
    }
);

test("snapshot endpoints deliver successive full replacements on one subscription without a journal", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const backend = yield* setup();
                const client = yield* RpcTest.makeClient(OntologyRpcs).pipe(
                    Effect.provide(
                        ontologyRpcHandlers({
                            enableRealtime: true,
                            backend,
                            ir,
                            deliveryStrategy: "snapshot",
                            authorize: () => Effect.void,
                        })
                    )
                );
                expect(yield* client.Describe()).toMatchObject({
                    delivery: true,
                    watch: true,
                });
                const pull = yield* Stream.toPull(
                    client.LiveQuery({ kind: "retained", document: objectDocument(objectSubset("Counter")) })
                );
                const [first] = yield* pull;
                if (!("streamId" in first)) throw new Error("Expected a delivery frame");
                expect(first).toMatchObject({ kind: "snapshot", sequence: 1, end: true, changes: [] });
                yield* client.AckDelivery({
                    kind: "committed",
                    position: { streamId: first.streamId, sequence: first.sequence },
                });
                yield* backend.applyAction({ id: "update", name: "increment", parameters: {} });
                const [second] = yield* pull;
                expect(second).toMatchObject({
                    kind: "snapshot",
                    streamId: first.streamId,
                    sequence: 2,
                    changes: [{ kind: "put", record: { key: "one" } }],
                });
                const journal = yield* Effect.result(client.PullChanges({}));
                expect(journal).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "NotImplemented" },
                });
                expect(
                    yield* Stream.runCollect(
                        client.Watch(objectDocument(objectSubset("Counter"))).pipe(Stream.take(1))
                    )
                ).toEqual(["reset"]);
            })
        )
    );
});

test("explicit incremental configuration rejects a source without native delivery", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const backend = yield* setup();
                const client = yield* RpcTest.makeClient(OntologyRpcs).pipe(
                    Effect.provide(
                        ontologyRpcHandlers({
                            enableRealtime: true,
                            backend: {
                                ...backend,
                                liveQuery: undefined,
                            },
                            ir,
                            deliveryStrategy: "incremental",
                            authorize: () => Effect.void,
                        })
                    )
                );
                expect(yield* Effect.result(client.Describe())).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "NotImplemented", retryable: false },
                });
            })
        )
    );
});

test("RPC forwards the exact range to the authorized attachment reader on every consumption", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* setup();
                const calls: unknown[] = [];
                const client = yield* RpcTest.makeClient(OntologyRpcs).pipe(
                    Effect.provide(
                        ontologyRpcHandlers({
                            enableRealtime: true,
                            ir,
                            authorize: () => Effect.void,
                            backend: {
                                ...owned,
                                attachments: {
                                    read: (attachment, range) => {
                                        calls.push({ attachment, range });
                                        return Effect.succeed({
                                            ...byteSource(new Blob([range ? "cd" : "abcdef"])),
                                            totalSize: 6,
                                        });
                                    },
                                    metadata: () => Effect.die("unexpected metadata lookup"),
                                },
                            },
                        })
                    )
                );
                const connection = yield* makeOntologyProtocolClient(client);
                const attachment = {
                    id: "file",
                    source: { objectType: "Counter", primaryKey: "one", property: "photo" },
                };
                const range = { offset: 2, length: 2 };
                const slice = yield* connection.backend.attachments!.read(attachment, range);
                expect(slice).toMatchObject({ size: 2, totalSize: 6 });
                for (let i = 0; i < 2; i++) {
                    const blob = yield* collectByteBlob(slice);
                    expect(yield* Effect.promise(() => blob.text())).toBe("cd");
                }
                expect(calls).toEqual([
                    { attachment, range },
                    { attachment, range },
                ]);
            })
        )
    );
});

test("a scoped attachment source cancels its unconsumed RPC download without closing the connection", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* setup();
                let active = 0;
                const client = yield* RpcTest.makeClient(OntologyRpcs).pipe(
                    Effect.provide(
                        ontologyRpcHandlers({
                            enableRealtime: true,
                            backend: {
                                ...owned,
                                attachments: {
                                    read: () =>
                                        Effect.acquireRelease(
                                            Effect.sync(() => {
                                                active++;
                                                return { type: "text/plain", stream: Stream.never };
                                            }),
                                            () =>
                                                Effect.sync(() => {
                                                    active--;
                                                })
                                        ),
                                    metadata: () => Effect.succeed({ type: "text/plain", size: 0 }),
                                },
                            },
                            ir,
                            authorize: () => Effect.void,
                        })
                    )
                );
                const connection = yield* makeOntologyProtocolClient(client);
                const first = yield* Scope.fork(yield* Effect.scope);
                yield* Scope.provide(connection.operations.attachments.open({ id: "file" }), first);
                expect(active).toBe(1);
                yield* Scope.close(first, Exit.void);
                yield* Effect.promise(() => vi.waitFor(() => expect(active).toBe(0)));
                const second = yield* Scope.fork(yield* Effect.scope);
                yield* Scope.provide(connection.operations.attachments.open({ id: "file" }), second);
                expect(active).toBe(1);
                yield* Scope.close(second, Exit.void);
                yield* Effect.promise(() => vi.waitFor(() => expect(active).toBe(0)));
                expect((yield* readObjects(connection.backend, objectSubset("Counter"))).rows).toEqual([]);
            })
        )
    );
});

test.each([undefined, false, true])(
    "client synchronization is explicit opt-in: %s",
    async (enableRealtime) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const owned = yield* setup();
                    const watched = vi.fn(() => Effect.succeed(Stream.never));
                    const backend = { ...owned, watch: watched };
                    const selected = vi.spyOn(backend, "liveQuery");
                    const server = yield* makeOntologyServer({
                        enableRealtime,
                        routes: {
                            default: { kind: "owned", backend, dangerouslyAllowInternalAccess: true },
                            finite: {
                                kind: "owned",
                                backend,
                                dangerouslyAllowInternalAccess: true,
                                enableRealtime: false,
                            },
                            live: {
                                kind: "owned",
                                backend,
                                dangerouslyAllowInternalAccess: true,
                                enableRealtime: true,
                            },
                        },
                    });
                    const rpc = yield* RpcTest.makeClient(OntologyRpcs).pipe(
                        Effect.provide(ontologyServerDispatch(server))
                    );
                    for (const [name, enabled] of [
                        ["default", enableRealtime === true],
                        ["finite", false],
                        ["live", true],
                    ] as const) {
                        const route = selectOntology(rpc, name);
                        const description = yield* route.Describe();
                        expect(description.watch).toBe(enabled);
                        expect(description.delivery).toBe(enabled);
                        expect(Boolean(description.changes)).toBe(enabled);
                        yield* route.ApplyAction({ id: `action-${name}`, name: "increment", parameters: {} });
                        expect(
                            yield* route.Query({
                                document: objectDocument(objectSubset("Counter")),
                                coverage: true,
                            })
                        ).toMatchObject({
                            data: { rows: [expect.anything()] },
                            coverage: { complete: true },
                        });
                        if (!enabled) {
                            const denied = [
                                Stream.runDrain(route.Watch(objectDocument(objectSubset("Counter")))),
                                Stream.runDrain(route.WatchChanges()),
                                route.PullChanges({}),
                                Stream.runDrain(
                                    route.LiveQuery({
                                        kind: "retained",
                                        document: objectDocument(objectSubset("Counter")),
                                    })
                                ),
                                Stream.runDrain(
                                    route.LiveQuery({
                                        kind: "result",
                                        document: objectDocument(objectSubset("Counter")),
                                    })
                                ),
                                route.OpenClient({}),
                            ];
                            for (const request of denied)
                                expect(yield* Effect.result(request)).toMatchObject({
                                    _tag: "Failure",
                                    failure: { kind: "NotImplemented" },
                                });
                        }
                    }
                    expect(watched).not.toHaveBeenCalled();
                    expect(selected).not.toHaveBeenCalled();
                })
            )
        );
    }
);

test("server errors follow each route's policy boundary automatically", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* setup();
                const backend = {
                    ...owned,
                    applyAction: () =>
                        Effect.fail(
                            new BackendError({
                                operation: "applyAction",
                                kind: "InvalidRequest",
                                message: "private provider detail",
                                retryable: false,
                                actionOutcome: "not-committed",
                                cause: new Error("private cause"),
                            })
                        ),
                };
                const policy = {
                    objects: {
                        select: [
                            q.sub("counters", {
                                from: { source: { objectType: "Counter" }, binding: "row" },
                                select: [q.selectField("id", q.field("row", "id"))],
                            }),
                        ],
                    },
                    actions: [{ actionType: "increment", check: q.literal(true) }],
                };
                const server = yield* makeOntologyServer({
                    routes: {
                        private: { kind: "proxy", backend, ir, dangerouslyAllowInternalAccess: true },
                        public: { kind: "proxy", backend, ir: { ...ir, policy }, context: {} },
                    },
                });
                const rpc = yield* RpcTest.makeClient(OntologyRpcs).pipe(
                    Effect.provide(ontologyServerDispatch(server))
                );
                for (const name of ["private", "public"]) {
                    const result = yield* Effect.result(
                        selectOntology(rpc, name).ApplyAction({ id: name, name: "increment", parameters: {} })
                    );
                    expect(result._tag).toBe("Failure");
                    if (result._tag !== "Failure") throw new Error("Expected failure");
                    expect(result.failure.message === "private provider detail").toBe(name === "private");
                    expect(result.failure.cause).toEqual(
                        name === "private" ? new Error("private cause") : undefined
                    );
                    expect(result.failure).toMatchObject({ actionOutcome: "not-committed" });
                }
            })
        )
    );
});
