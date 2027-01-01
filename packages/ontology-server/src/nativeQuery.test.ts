import * as BrowserWorker from "@effect/platform-browser/BrowserWorker";
import * as BrowserWorkerRunner from "@effect/platform-browser/BrowserWorkerRunner";
import {
    queryData,
    BackendError,
    makeOntologyBackend,
    type LiveQueryBatch,
    type MaintainQuery,
} from "@party-stack/ontology-backend";
import { liveQuery, queryMaterializer } from "@party-stack/ontology-backend/query";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { Type, type OntologyIR, type QueryDocument } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Deferred, Effect, Queue, Stream } from "effect";
import { FetchHttpClient } from "effect/http";
import { RpcTest } from "effect/rpc";
import { expect, test, vi } from "vite-plus/test";
import { makeReplica } from "../../ontology-replica/lib/service.js";
import {
    makeOntologyProtocolClient,
    ontologyRpcHandlers,
    OntologyRpcs,
    type OntologyEndpoint,
} from "./rpc.js";
import { makeOntologyHttpClient, makeOntologyHttpHandler } from "./rpcHttp.js";
import { makeOntologyWorkerClient, serveOntologyWorker } from "./rpcWorker.js";

const ir: OntologyIR = {
    objectTypes: [
        {
            name: "Task",
            displayName: "Task",
            pluralDisplayName: "Tasks",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "effort", displayName: "Effort", type: Type.integer({}) },
            ],
        },
    ],
    types: [],
    linkTypes: [],
    functions: [],
    actionTypes: [],
};
const from = { source: { objectType: "Task" }, binding: "task" };
const document: QueryDocument = {
    inputs: [{ name: "tag", displayName: "Tag", type: Type.unknown({}) }],
    select: [
        q.selectField("tag", q.input("tag")),
        q.sub("items", {
            from,
            orderBy: [{ expression: q.field("task", "id"), direction: "asc" }],
            select: [q.selectField("effort", q.field("task", "effort"))],
        }),
        q.sub("totals", {
            from,
            groupBy: { binding: "group", keys: [] },
            select: [q.selectField("sum", q.sum(q.field("task", "effort")))],
        }),
    ],
};
const inputs = { tag: { version: 9007199254740993n, tokens: new Set(["one", "two"]) } };
const budget = { maxOverfetchFactor: 2, maxUnboundedRows: 100 };
const provider = (maintain: MaintainQuery) =>
    makeOntologyBackend({
        ir,
        name: "views",
        sourceId: "views",
        action: () => undefined,
        executeFunction: () => Effect.die("unexpected function"),
        readLimits: budget,
        execute: () => Effect.die("unexpected finite read"),
        liveQuery: maintain,
    });

test.each(["http", "worker"])(
    "%s delivers atomic native result changes without fetching or retaining objects",
    async (transport) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const queue = yield* Queue.unbounded<LiveQueryBatch>();
                    const closed = yield* Deferred.make<void>();
                    const maintain = vi.fn<MaintainQuery>(() =>
                        Stream.fromQueue(queue).pipe(Stream.ensuring(Deferred.succeed(closed, undefined)))
                    );
                    const backend = provider(maintain);
                    const reads = vi.spyOn(backend, "execute");
                    const server = { ir, enableRealtime: true, backend, authorize: () => Effect.void };
                    const verify = Effect.fnUntraced(function* (client: OntologyEndpoint) {
                        expect(client.backend.speculative).toBeUndefined();
                        expect(client.backend.changes).toBeUndefined();
                        expect(client.backend.watch).toBeUndefined();
                        expect(client.backend.liveQuery?.acknowledge?.committed).toBeUndefined();
                        const child = yield* makeReplica({
                            backend: client.backend,
                            namespace: "results",
                            readLimits: { maxOverfetchFactor: 1, maxUnboundedRows: 3 },
                            ir,
                            tables: yield* Memory.make(),
                            live: false,
                        });
                        const oracle = yield* ownedFixture({
                            namespace: "reference",
                            ir,
                            tables: yield* Memory.make(),
                            mutators: {},
                        });
                        const put = (id: string, effort: number) =>
                            oracle.storage.transaction((tx) => tx.put("Task", { id, effort }));
                        const state = queryMaterializer();
                        yield* Effect.scoped(
                            Effect.gen(function* () {
                                const next = yield* Stream.toPull(
                                    child.liveQuery(document, { readFrom: "committed", inputs })
                                );
                                const publish = Effect.fnUntraced(function* (batch: LiveQueryBatch) {
                                    yield* Queue.offer(queue, batch);
                                    const [received] = yield* next;
                                    expect(received).toEqual(batch);
                                    expect(state.update(received).data).toEqual(
                                        yield* queryData(oracle, document, { inputs })
                                    );
                                });
                                yield* put("a", 5);
                                yield* put("b", 2);
                                yield* publish({
                                    reset: true,
                                    revision: 1,
                                    completeness: "complete",
                                    roots: {
                                        items: {
                                            kind: "rows",
                                            removed: [],
                                            rows: [
                                                { key: "a", after: null, value: { effort: 5 } },
                                                { key: "b", after: "a", value: { effort: 2 } },
                                            ],
                                        },
                                        totals: { kind: "value", value: [{ sum: 7 }] },
                                        tag: { kind: "value", value: inputs.tag },
                                    },
                                });
                                yield* put("b", 4);
                                yield* publish({
                                    reset: false,
                                    revision: 2,
                                    completeness: "complete",
                                    roots: {
                                        items: {
                                            kind: "rows",
                                            removed: [],
                                            rows: [{ key: "b", after: "a", value: { effort: 4 } }],
                                        },
                                        totals: { kind: "value", value: [{ sum: 9 }] },
                                    },
                                });
                                yield* oracle.storage.transaction((tx) => tx.delete("Task", "a"));
                                yield* publish({
                                    reset: false,
                                    revision: 3,
                                    completeness: "complete",
                                    roots: {
                                        items: { kind: "rows", removed: ["a"], rows: [] },
                                        totals: { kind: "value", value: [{ sum: 4 }] },
                                    },
                                });
                                expect(yield* child.get("Task", "b")).toBeUndefined();
                                expect((yield* child.status.get).demands).toEqual([]);
                                expect(maintain).toHaveBeenCalledTimes(1);
                                expect(maintain).toHaveBeenCalledWith(document, {
                                    inputs,
                                    readLimits: budget,
                                });
                                expect(reads).not.toHaveBeenCalled();
                            })
                        );
                        yield* Deferred.await(closed);
                    });
                    if (transport === "http") {
                        const handle = yield* makeOntologyHttpHandler(server);
                        yield* makeOntologyHttpClient({ url: "https://ontology.test/rpc" }).pipe(
                            Effect.flatMap((client) => client.ontology()),
                            Effect.flatMap(verify),
                            Effect.provide(FetchHttpClient.layer),
                            Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
                                handle(new Request(input, init))
                            )
                        );
                    } else {
                        const channel = new MessageChannel();
                        yield* Effect.addFinalizer(() =>
                            Effect.sync(() => {
                                channel.port1.close();
                                channel.port2.close();
                            })
                        );
                        yield* serveOntologyWorker(server).pipe(
                            Effect.provide(BrowserWorkerRunner.layerMessagePort(channel.port1))
                        );
                        yield* makeOntologyWorkerClient().pipe(
                            Effect.flatMap((client) => client.ontology()),
                            Effect.flatMap(verify),
                            Effect.provide(BrowserWorker.layer(() => channel.port2))
                        );
                    }
                })
            ).pipe(Effect.timeout("5 seconds"))
        );
    }
);

test.each(["Query", "Watch"])(
    "denying %s prevents live results before acquiring provider resources",
    async (denied) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const maintain = vi.fn<MaintainQuery>(() => Stream.die("unexpected native view"));
                    const raw = yield* RpcTest.makeClient(OntologyRpcs).pipe(
                        Effect.provide(
                            ontologyRpcHandlers({
                                ir,
                                enableRealtime: true,
                                backend: provider(maintain),
                                authorize: ({ operation }) =>
                                    operation === denied
                                        ? Effect.fail(
                                              new BackendError({
                                                  operation,
                                                  kind: "Forbidden",
                                                  retryable: false,
                                                  message: "Access denied.",
                                              })
                                          )
                                        : Effect.void,
                            })
                        )
                    );
                    const { backend } = yield* makeOntologyProtocolClient(raw);
                    const result = yield* liveQuery(backend, ir, document, { inputs }).pipe(
                        Stream.runHead,
                        Effect.result
                    );
                    expect(result).toMatchObject({ _tag: "Failure", failure: { kind: "Forbidden" } });
                    expect(maintain).not.toHaveBeenCalled();
                })
            )
        );
    }
);

test("HTTP sends only aggregate answers to shared readers even with a one-row client budget", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const backend = yield* ownedFixture({
                    namespace: "remote",
                    ir,
                    tables: yield* Memory.make(),
                    mutators: {},
                });
                const summary: QueryDocument = {
                    select: [
                        q.sub("totals", {
                            from,
                            groupBy: { binding: "group", keys: [] },
                            select: [q.selectField("sum", q.sum(q.field("task", "effort")))],
                        }),
                    ],
                };
                const key = (i: number) => "input-only-" + i;
                yield* backend.storage.transaction((tx) =>
                    tx.append(
                        "Task",
                        Array.from({ length: 10 }, (_, i) => ({ id: key(i), effort: 1 }))
                    )
                );
                const requested: string[] = [];
                const handle = yield* makeOntologyHttpHandler({
                    ir,
                    backend,
                    enableRealtime: true,
                    authorize: (req) =>
                        Effect.sync(() => {
                            requested.push(req.operation);
                        }),
                });
                const decoder = new TextDecoder();
                let wire = "";
                const fetch: typeof globalThis.fetch = async (input, init) => {
                    const response = await handle(new Request(input, init));
                    return new Response(
                        response.body?.pipeThrough(
                            new TransformStream<Uint8Array, Uint8Array>({
                                transform(bytes, stream) {
                                    wire += decoder.decode(bytes, { stream: true });
                                    stream.enqueue(bytes);
                                },
                            })
                        ),
                        response
                    );
                };
                yield* makeOntologyHttpClient({ url: "https://ontology.test/rpc" }).pipe(
                    Effect.flatMap((client) => client.ontology()),
                    Effect.flatMap(
                        Effect.fnUntraced(function* (client) {
                            const child = yield* makeReplica({
                                backend: client.backend,
                                namespace: "summary",
                                readLimits: { maxOverfetchFactor: 1, maxUnboundedRows: 1 },
                                ir,
                                tables: yield* Memory.make(),
                                live: false,
                            });
                            const listen = Effect.gen(function* () {
                                const material = queryMaterializer();
                                const next = yield* Stream.toPull(
                                    child.liveQuery(summary, { checkpoint: true })
                                );
                                return (sum: number) =>
                                    Effect.gen(function* () {
                                        const [batch] = yield* next;
                                        expect(material.update(batch).data).toEqual({ totals: [{ sum }] });
                                    });
                            });
                            const left = yield* listen;
                            yield* left(10);
                            const right = yield* listen;
                            yield* right(10);
                            yield* backend.storage.transaction((tx) =>
                                tx.put("Task", { id: key(0), effort: 4 })
                            );
                            yield* left(13);
                            yield* right(13);
                            yield* backend.storage.transaction((tx) => tx.delete("Task", key(1)));
                            yield* left(12);
                            yield* right(12);
                            expect(
                                requested.filter((s) => s === "Query" || s === "Watch" || s === "LiveQuery")
                            ).toEqual(["Query", "Watch"]);
                            expect(wire).toContain("totals");
                            expect(wire).not.toContain("input-only-");
                            expect((yield* child.status.get).demands).toEqual([]);
                            expect(yield* child.get("Task", key(0))).toBeUndefined();
                        })
                    ),
                    Effect.provide(FetchHttpClient.layer),
                    Effect.provideService(FetchHttpClient.Fetch, fetch)
                );
            })
        ).pipe(Effect.timeout("5 seconds"))
    );
});
