import { readObjects, BackendError } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { makeReplicaHost } from "@party-stack/ontology-host";
import { replicaResolver, makeOntologyServer } from "@party-stack/ontology-server";
import { Type } from "@party-stack/ontology-spec";
import { queryBuilder } from "@party-stack/ontology-spec/query";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { INTERNET, makeNetworkLinks, MemoryRuntime, Runtime, Platform } from "@party-stack/runtime";
import { Effect, Exit, Layer, Scope } from "effect";
import { expect, test } from "vite-plus/test";
import { createOntologyServerClient } from "./client.js";
import { observe } from "./live/observe.test-support.js";
import { createOntologyReplica } from "./live/OntologyReplica.js";
import { systemQuery } from "./live/pins.js";
import { localClient } from "./local.js";
import type { OntologyDefinition } from "@party-stack/ontology-spec";
import type { NetworkLink } from "@party-stack/runtime";

const ir = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Item",
            displayName: "Item",
            pluralDisplayName: "Items",
            primaryKey: "id",
            properties: [{ name: "id", displayName: "ID", type: Type.string({}) }],
        },
    ],
};

const makeBackend = Effect.fnUntraced(function* () {
    const backend = yield* ownedFixture({
        namespace: "local-sdk",
        ir,
        tables: yield* Memory.make(),
        mutators: {},
    });
    yield* backend.storage.transaction((tx) => tx.put("Item", { id: "one" }));
    return backend;
});

test("localClient lazily opens a server and an SDK memory view over a hosted parent", async () => {
    let opened = 0;
    let closed = 0;
    const server = Effect.gen(function* () {
        yield* Effect.acquireRelease(
            Effect.sync(() => opened++),
            () => Effect.sync(() => closed++)
        );
        const platform = yield* Layer.build(Platform.layer(MemoryRuntime.layer));
        const localReplicas = yield* makeReplicaHost({
            resolve: {
                "workspaces/demo": {
                    definition: { kind: "static", ir },
                    backend: yield* makeBackend(),
                },
            },
        }).pipe(Effect.provideContext(platform));
        return yield* makeOntologyServer({
            enableRealtime: true,
            resolve: replicaResolver(localReplicas, { dangerouslyAllowInternalAccess: true }),
        });
    });
    const transport = localClient(server);
    expect(opened).toBe(0);
    const client = await createOntologyServerClient(transport);
    try {
        const live = await createOntologyReplica({ client, ontology: "workspaces/demo" });
        try {
            expect(
                await live.query(queryBuilder<OntologyDefinition>().from({ item: "Item" }), {
                    readFrom: "replica",
                })
            ).toMatchObject([{ id: "one" }]);
            expect(live.diagnostics?.parent).toBeDefined();
            expect({ opened, closed }).toEqual({ opened: 1, closed: 0 });
        } finally {
            await live.cleanup();
        }
        expect(closed).toBe(0);
    } finally {
        await Promise.all([client.cleanup(), client.cleanup()]);
    }
    expect({ opened, closed }).toEqual({ opened: 1, closed: 1 });
});

test("closing a local client leaves a borrowed server usable", async () => {
    const owner = Effect.runSync(Scope.make());
    let closed = false;
    try {
        const server = await Effect.runPromise(
            Scope.provide(
                Effect.gen(function* () {
                    yield* Effect.addFinalizer(() => Effect.sync(() => (closed = true)));
                    return yield* makeOntologyServer({
                        enableRealtime: true,
                        routes: {
                            items: {
                                kind: "owned",
                                backend: yield* makeBackend(),
                                dangerouslyAllowInternalAccess: true,
                            },
                        },
                    });
                }),
                owner
            )
        );
        const first = await createOntologyServerClient(localClient(server, { ontology: "items" }));
        await first.cleanup();
        expect(closed).toBe(false);
        const second = await createOntologyServerClient(localClient(server, { ontology: "items" }));
        try {
            const rows = await Effect.runPromise(
                Effect.scoped(
                    Effect.gen(function* () {
                        const selected = yield* second.ontology();
                        return (yield* readObjects(selected.backend, objectSubset("Item"))).rows;
                    })
                )
            );
            expect(rows).toEqual([{ key: "one", value: { id: "one" } }]);
        } finally {
            await second.cleanup();
        }
    } finally {
        await Effect.runPromise(Scope.close(owner, Exit.void));
    }
    expect(closed).toBe(true);
});

test("a failed local server factory releases its partial acquisition immediately", async () => {
    let closed = false;
    const failure = new BackendError({
        operation: "local.startup",
        kind: "Unavailable",
        retryable: true,
        message: "Storage unavailable",
    });
    const server = Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Effect.sync(() => (closed = true)));
        return yield* failure;
    });
    await expect(createOntologyServerClient(localClient(server))).rejects.toBe(failure);
    expect(closed).toBe(true);
});

test("a view over a server on the same device syncs while the device's internet link is down", async () => {
    const server = Effect.gen(function* () {
        const platform = yield* Layer.build(Platform.layer(MemoryRuntime.layer));
        return yield* makeOntologyServer({
            enableRealtime: true,
            routes: {
                // An owned route, like Connect's accounts: views load it through its backend.
                "workspaces/demo": {
                    kind: "owned",
                    backend: yield* makeBackend(),
                    dangerouslyAllowInternalAccess: true,
                },
            },
        }).pipe(Effect.provideContext(platform));
    });
    // The view's runtime reports the internet as down, as a stale platform monitor would.
    const offline = Platform.layer(
        Layer.effect(
            Runtime,
            Effect.gen(function* () {
                const memory = yield* MemoryRuntime.make();
                const networkLinks = yield* makeNetworkLinks([
                    { kind: "wifi", available: false, networks: [INTERNET] },
                ]);
                return { ...memory, networkLinks };
            })
        )
    );
    const client = await createOntologyServerClient(localClient(server));
    try {
        const live = await createOntologyReplica({ client, ontology: "workspaces/demo", platform: offline });
        try {
            expect(
                await live.query(queryBuilder<OntologyDefinition>().from({ item: "Item" }), {
                    readFrom: "replica",
                })
            ).toMatchObject([{ id: "one" }]);
        } finally {
            await live.cleanup();
        }
    } finally {
        await client.cleanup();
    }
});

test("a view reads its serving replica's status from the server's system ontology, as it changes", async () => {
    // The server's runtime: its internet link, which the test turns off.
    const wifi = (available: boolean): NetworkLink => ({ kind: "wifi", available, networks: [INTERNET] });
    let setLinks!: (networkLinks: readonly NetworkLink[]) => Effect.Effect<void>;
    const server = Effect.gen(function* () {
        const platform = yield* Layer.build(
            Platform.layer(
                Layer.effect(
                    Runtime,
                    Effect.gen(function* () {
                        const memory = yield* MemoryRuntime.make();
                        const networkLinks = yield* makeNetworkLinks([wifi(true)]);
                        setLinks = networkLinks.set;
                        return { ...memory, networkLinks };
                    })
                )
            )
        );
        const localReplicas = yield* makeReplicaHost({
            resolve: {
                "workspaces/demo": {
                    definition: { kind: "static", ir },
                    // Model a network source with the in-memory fixture.
                    backend: { ...(yield* makeBackend()), networks: [INTERNET] },
                },
            },
        }).pipe(Effect.provideContext(platform));
        return yield* makeOntologyServer({
            enableRealtime: true,
            resolve: replicaResolver(localReplicas, { dangerouslyAllowInternalAccess: true }),
        });
    });
    const client = await createOntologyServerClient(localClient(server));
    try {
        const live = await createOntologyReplica({ client, ontology: "workspaces/demo" });
        try {
            const status = await observe(live.system.liveQuery(systemQuery.from({ replica: "Replica" })));
            const replicaRow = async (reachable: boolean) => {
                for (let attempt = 0; attempt < 200; attempt++) {
                    const rows = status();
                    if (rows[0]?.reachable === reachable) return rows;
                    await new Promise((resolve) => setTimeout(resolve, 10));
                }
                throw new Error(`The Replica row never reported reachable: ${reachable}.`);
            };
            expect(await replicaRow(true)).toMatchObject([{ id: "replica", reachable: true }]);
            // Usage of the replica the view syncs through is a function there, measured
            // when called: the server's replica holds the one item this view has loaded.
            await live.query(queryBuilder<OntologyDefinition>().from({ item: "Item" }), {
                readFrom: "replica",
            });
            const usage = await live.system.functions.replicaUsage();
            expect(usage.cache.objects.bytes).toBeGreaterThan(0);
            expect(usage.cache.objects.byObjectType).toEqual([
                { objectType: "Item", bytes: usage.cache.objects.bytes },
            ]);
            expect(usage).toEqual(await live.system.functions.replicaUsage());
            await Effect.runPromise(setLinks([wifi(false)]));
            expect(await replicaRow(false)).toMatchObject([{ id: "replica", reachable: false }]);
        } finally {
            await live.cleanup();
        }
    } finally {
        await client.cleanup();
    }
});
