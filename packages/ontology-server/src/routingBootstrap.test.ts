import {
    objectResult,
    coverageSelection,
    queryData,
    readObjects,
    BackendError,
} from "@party-stack/ontology-backend";
import { makeMetadataBackend } from "@party-stack/ontology-backend/meta";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { makeReplicaHost } from "@party-stack/ontology-host";
import { Type } from "@party-stack/ontology-spec";
import { replicaOwner } from "@party-stack/ontology-spec/utils";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { replicaResolver, makeOntologyServer } from "./routing.js";
import { makeOntologyLocalClient } from "./rpcLocal.js";
import type { OntologyServerClient } from "./rpc.js";
import type { OntologyBackendService } from "@party-stack/ontology-backend";

const property = (name: string) => ({ name, displayName: name, type: Type.string({}) });
const ir = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    user: Type.string({}),
    objectTypes: [
        {
            name: "Note",
            displayName: "Note",
            pluralDisplayName: "Notes",
            primaryKey: "id",
            properties: [property("id")],
        },
    ],
};
const context = { user: "alice" };

test("managed routes reopen retained data without a Describe preflight", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const platform = yield* Platform;
                // Keep the memory driver alive between owners to model durable storage.
                yield* platform.acquire({ owner: "replica-registry", namespace: "default" });
                yield* platform.acquire({ owner: replicaOwner(context), namespace: "notes" });
                const backend = yield* ownedFixture({
                    ir,
                    tables: yield* Memory.make(),
                    namespace: "bootstrap-upstream",
                    mutators: {},
                });
                yield* backend.storage.transaction((tx) => tx.put("Note", { id: "retained" }));
                const upstreamServer = yield* makeOntologyServer({
                    enableRealtime: true,
                    kind: "owned",
                    ir,
                    backend,
                    context,
                    dangerouslyAllowInternalAccess: true,
                });
                const transport = yield* makeOntologyLocalClient(upstreamServer);
                let offline = false;
                let descriptions = 0;
                const upstream: OntologyServerClient = {
                    ontology: (name, options) =>
                        Effect.suspend(() => {
                            if (!options?.description) {
                                // Reading the definition from the `meta` resource is not a Describe.
                                if (!options?.resource) descriptions++;
                                if (offline)
                                    return Effect.fail(
                                        new BackendError({
                                            operation: "describe",
                                            kind: "Unavailable",
                                            retryable: true,
                                            message: "Offline",
                                        })
                                    );
                            }
                            return transport.ontology(name, options);
                        }),
                };
                const open = makeReplicaHost({
                    resolve: {
                        notes: {
                            upstream: { client: upstream },
                            context,
                            live: false,
                        },
                    },
                }).pipe(
                    Effect.flatMap((host) =>
                        makeOntologyServer({
                            enableRealtime: true,
                            resolve: replicaResolver(host, { dangerouslyAllowInternalAccess: true }),
                        })
                    )
                );
                yield* Effect.scoped(
                    Effect.gen(function* () {
                        const server = yield* open;
                        const bound = yield* server.bind("notes");
                        yield* bound.options.replica!.demand.acquire(objectSubset("Note"));
                        expect(yield* bound.options.replica!.readSubset(objectSubset("Note"))).toHaveLength(
                            1
                        );
                    })
                );
                expect(descriptions).toBe(1);
                offline = true;
                yield* Effect.scoped(
                    Effect.gen(function* () {
                        const server = yield* open;
                        const bound = yield* server.bind("notes");
                        expect(yield* bound.options.replica!.readSubset(objectSubset("Note"))).toEqual([
                            { key: "retained", value: { id: "retained" } },
                        ]);
                    })
                );
                expect(descriptions).toBe(1);
                const other = yield* makeReplicaHost({
                    resolve: {
                        notes: {
                            upstream: { client: upstream },
                            context: { user: "bob" },
                            live: false,
                        },
                    },
                }).pipe(
                    Effect.flatMap((host) =>
                        makeOntologyServer({
                            enableRealtime: true,
                            resolve: replicaResolver(host, { dangerouslyAllowInternalAccess: true }),
                        })
                    )
                );
                expect(yield* Effect.result(other.bind("notes"))).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "Unavailable" },
                });
                expect(descriptions).toBe(2);
            }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
        )
    );
});

test("a context written in any key order reopens its retained bootstrap offline", async () => {
    // Stored contexts come back with their keys in order; the app may write them in any order.
    const accountIr = {
        ...ir,
        user: Type.string({}),
        context: { type: Type.struct({ fields: [property("tenant")] }) },
    };
    const account = { user: "alice", tenant: "acme" };
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const platform = yield* Platform;
                yield* platform.acquire({ owner: "replica-registry", namespace: "default" });
                yield* platform.acquire({ owner: replicaOwner(account), namespace: "notes" });
                const backend = yield* ownedFixture({
                    ir: accountIr,
                    tables: yield* Memory.make(),
                    namespace: "bootstrap-upstream",
                    mutators: {},
                });
                yield* backend.storage.transaction((tx) => tx.put("Note", { id: "retained" }));
                const transport = yield* makeOntologyLocalClient(
                    yield* makeOntologyServer({
                        enableRealtime: true,
                        kind: "owned",
                        ir: accountIr,
                        backend,
                        context: account,
                        dangerouslyAllowInternalAccess: true,
                    })
                );
                let offline = false;
                const upstream: OntologyServerClient = {
                    ontology: (name, options) =>
                        offline && !options?.description
                            ? Effect.fail(
                                  new BackendError({
                                      operation: "describe",
                                      kind: "Unavailable",
                                      retryable: true,
                                      message: "Offline",
                                  })
                              )
                            : transport.ontology(name, options),
                };
                const open = makeReplicaHost({
                    resolve: {
                        notes: {
                            upstream: { client: upstream },
                            context: account,
                            live: false,
                        },
                    },
                }).pipe(
                    Effect.flatMap((host) =>
                        makeOntologyServer({
                            enableRealtime: true,
                            resolve: replicaResolver(host, { dangerouslyAllowInternalAccess: true }),
                        })
                    )
                );
                yield* Effect.scoped(
                    Effect.gen(function* () {
                        const bound = yield* (yield* open).bind("notes");
                        yield* bound.options.replica!.demand.acquire(objectSubset("Note"));
                    })
                );
                offline = true;
                yield* Effect.scoped(
                    Effect.gen(function* () {
                        const bound = yield* (yield* open).bind("notes");
                        expect(yield* bound.options.replica!.readSubset(objectSubset("Note"))).toEqual([
                            { key: "retained", value: { id: "retained" } },
                        ]);
                    })
                );
            }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
        )
    );
});

test("a dynamic route reopens its account's partition from cached metadata", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const platform = yield* Platform;
                // Keep the memory driver alive between owners to model durable storage.
                yield* platform.acquire({ owner: "replica-registry", namespace: "default" });
                yield* platform.acquire({ owner: replicaOwner(context), namespace: "notes" });
                const backend = yield* ownedFixture({
                    ir,
                    tables: yield* Memory.make(),
                    namespace: "native-bootstrap",
                    mutators: {},
                });
                const metadata = makeMetadataBackend(ir);
                let reads = 0;
                const meta: OntologyBackendService = {
                    ...metadata,
                    execute: (requestDocument, requestSettings) => {
                        if (requestSettings?.coverage)
                            return coverageSelection(requestDocument, requestSettings).pipe(
                                Effect.flatMap((subset) => {
                                    return Effect.suspend(() => (reads++, readObjects(metadata, subset)));
                                }),
                                Effect.map((snapshot) => objectResult(snapshot))
                            );
                        return (() => {
                            const document = requestDocument;
                            const settings = requestSettings;
                            return Effect.suspend(() => (reads++, queryData(metadata, document, settings)));
                        })().pipe(Effect.map((data) => ({ data })));
                    },
                };
                let selected = context;
                const open = makeReplicaHost({
                    resolve: {
                        notes: () =>
                            Effect.succeed({
                                definition: { kind: "dynamic" as const, meta },
                                backend,
                                context: selected,
                                live: false,
                            }),
                    },
                }).pipe(
                    Effect.flatMap((host) =>
                        makeOntologyServer({
                            enableRealtime: true,
                            resolve: replicaResolver(host, { dangerouslyAllowInternalAccess: true }),
                        })
                    )
                );
                const acquire = Effect.scoped(
                    Effect.gen(function* () {
                        const server = yield* open;
                        return (yield* server.bind("notes")).options.ir;
                    })
                );
                expect((yield* acquire)?.objectTypes.map((type) => type.name)).toEqual(["Note"]);
                const first = reads;
                expect(first).toBeGreaterThan(0);
                // The same account reopens without reading the metadata backend.
                yield* acquire;
                expect(reads).toBe(first);
                // Another account reads its definition into its own partition.
                selected = { user: "bob" };
                yield* acquire;
                expect(reads).toBeGreaterThan(first);
            }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
        )
    );
});
