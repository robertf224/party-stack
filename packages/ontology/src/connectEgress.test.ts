import { it } from "@effect/vitest";
import { makeConnectManager } from "@party-stack/connect";
import { connectEgress } from "@party-stack/connect/server";
import { connectSchema } from "@party-stack/connect/spec";
import { BackendError, makeOntologyBackend } from "@party-stack/ontology-backend";
import { adapterProvider, egressProvider } from "@party-stack/ontology-host";
import { makeHost } from "@party-stack/ontology-host";
import { schema as s } from "@party-stack/ontology-spec";
import { SourcedEgressReference } from "@party-stack/ontology-spec/effect";
import { compileQuery, queryBuilder } from "@party-stack/ontology-spec/query";
import {
    user as currentUser,
    eq,
    field,
    literal,
    selectField,
    sub,
} from "@party-stack/ontology-spec/query/ir";
import { MemoryBlobBytesStore, MemoryRuntime, Runtime, Platform } from "@party-stack/runtime";
import { makeTestRuntime } from "@party-stack/runtime/testing";
import { Clock, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { Temporal } from "temporal-polyfill";
import { expect } from "vite-plus/test";
import {
    adapter,
    build,
    cachedProxy,
    compose,
    implementation,
    projected,
    provide,
    proxy,
    egress,
} from "./module.js";

const source = { objectType: "ExternalSessionConnection", property: "egress" } as const;
const instance = { id: "workspace", service: "directory", instanceUrl: "https://directory.example" };

const inventory = s.ontology({
    ...connectSchema,
    id: "inventory",
    user: s.string(),
    objectTypes: {
        ...connectSchema.objectTypes,
        ExternalSessionConnection: s.objectType({
            primaryKey: "id",
            properties: {
                ...connectSchema.objectTypes.ExternalSessionConnection.fields,
                owner: s.string(),
                egress: s.egressReference("saved"),
            },
        }),
    },
    policy: {
        objects: {
            select: [
                sub("mine", {
                    from: { source: { objectType: source.objectType }, binding: "c" },
                    select: ["id", "egress"].map((p) => selectField(p, field("c", p))),
                    where: eq(field("c", "owner"), currentUser()),
                }),
            ],
        },
    },
});
const app = s.ontology({
    id: "app",
    user: s.string(),
    functions: { lookup: s.functionSignature({ parameters: {}, returnType: s.string() }) },
    policy: { objects: { select: [] }, functions: [{ function: "lookup", check: literal(true) }] },
});
const rows = queryBuilder<typeof inventory.Type>()
    .from({ c: "ExternalSessionConnection" })
    .select(({ c }) => ({ id: c.id, egress: c.egress }));
const imports = { connect: inventory };
const handlers = implementation({
    ontology: app,
    imports,
    functions: {
        lookup: async (_, { ontology, env }) => {
            const connect = await ontology.open(env.connect);
            const inventory =
                "mirror" in env ? await ontology.open(env.mirror as typeof env.connect) : connect;
            const [account] = await inventory.query(rows);
            if (!account) return "no access";
            const directory = await connect.egress.open(account.egress).catch((error: unknown) => {
                if ("mirror" in env) return undefined;
                throw error;
            });
            if (!directory) return "projection denied";
            return (await directory.fetch("/api/me")).text();
        },
    },
});
// An adapter can import Connect just like an application. The row grants
// access, and each call rechecks its owner before obtaining the credential.
const driver = adapter({ ontology: app, imports }, ({ ontology, env, open }) =>
    Effect.succeed(
        makeOntologyBackend({
            name: "directory",
            ir: ontology,
            sourceId: "directory",
            scan: () => Effect.succeed({ rows: [], complete: true }),
            action: () => undefined,
            executeFunction: () =>
                Effect.scoped(
                    Effect.gen(function* () {
                        const connect = yield* open(env.connect);
                        const query = compileQuery(rows, { ir: connect.ir });
                        const [account] = Schema.decodeUnknownSync(
                            Schema.Array(Schema.Struct({ egress: SourcedEgressReference }))
                        )(query.unwrap(yield* connect.backend.query(query.document)));
                        if (!account) return "no access";
                        const api = yield* connect.egress!.open(account.egress);
                        const response = yield* api.fetch("/api/me");
                        return yield* Effect.promise(() => response.text());
                    })
                ),
        })
    )
);
const application = implementation({
    ontology: app,
    imports,
    functions: { lookup: { javascript: "lookup" } },
});
const direct = provide(adapter(inventory, "inventory"), {
    saved: egress("directory", { pathPrefix: "/api", webSocket: true }),
});
const through = provide(proxy(inventory), { upstream: direct });
const cache = provide(cachedProxy(inventory), { upstream: through });
const combined = provide(compose({ ontology: { ...inventory, policy: undefined }, imports: { inventory } }), {
    inventory: cache,
});

const current = {
    id: "same-id",
    title: "Directory",
    owner: "alice",
    userId: "service-account",
    status: "active",
    serviceInstance: instance.id,
    egress: { egress: "saved" },
} as const;
class Socket extends EventTarget {
    readyState = 1;
    bufferedAmount = 0;
    send(data: unknown) {
        this.dispatchEvent(new MessageEvent("message", { data }));
    }
    close() {
        this.readyState = 3;
    }
}
const fixture = Effect.fnUntraced(function* (tenant: string, sent: string[], socket?: Socket) {
    const runtime = yield* makeTestRuntime({
        owner: tenant,
        namespace: "connect",
        blobBytes: new MemoryBlobBytesStore(),
        encryptionKeyring: Effect.promise(async () => {
            const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
                "encrypt",
                "decrypt",
            ]);
            return { active: Effect.succeed({ id: "key", key }), get: () => Effect.succeed(key) };
        }),
    });
    const manager = yield* makeConnectManager({
        ir: { ...inventory, policy: undefined, context: undefined },
        services: [
            {
                connector: {
                    service: instance.service,
                    acquire: ({ credential }) =>
                        Effect.succeed({
                            createWebSocket: (url: string | URL) =>
                                Effect.gen(function* () {
                                    if (!socket) return yield* Effect.die("unexpected WebSocket");
                                    sent.push(String(url), yield* credential);
                                    return socket as unknown as WebSocket;
                                }),
                            fetch: Effect.fnUntraced(function* (request: Request) {
                                expect(request.url).toBe(instance.instanceUrl + "/api/me");
                                expect(request.redirect).toBe("manual");
                                expect(request.headers.has("authorization")).toBe(false);
                                sent.push(yield* credential);
                                return new Response("profile-" + tenant);
                            }),
                        }),
                },
                instances: [instance],
            },
        ],
        startMaintenance: false,
    }).pipe(Effect.provideService(Runtime, runtime));
    const record = { ...current, sessionId: "session-" + tenant };
    yield* manager.store.put(source.objectType, record);
    return { ...manager, record };
});

for (const kind of ["function", "adapter"] as const)
    for (const [name, connect] of [
        ["direct", direct],
        ["composed cached proxy", combined],
    ] as const)
        it.live(
            "an imported " +
                name +
                " from " +
                kind +
                " uses the authorized tenant's current Connect credential",
            () =>
                Effect.gen(function* () {
                    const sent: string[] = [];
                    const a = yield* fixture("a", sent);
                    const b = yield* fixture("b", sent);
                    const resolve = ({ deployment }: { deployment: string }) =>
                        deployment === "a" || deployment === "projected-a"
                            ? Effect.succeed(a)
                            : deployment === "b"
                              ? Effect.succeed(b)
                              : Effect.fail(
                                    new BackendError({
                                        operation: "scope",
                                        kind: "NotFound",
                                        message: "Unavailable",
                                        retryable: false,
                                    })
                                );
                    const host = yield* makeHost({
                        providers: [
                            adapterProvider("inventory", {
                                version: "1",
                                open: ({ deployment }) =>
                                    Effect.map(resolve({ deployment: deployment.name }), (m) => m.backend),
                            }),
                            egressProvider(
                                "directory",
                                connectEgress({ version: "1", source, instance, resolve })
                            ),
                        ],

                        loadJavaScript: (artifact) =>
                            Effect.succeed(
                                artifact.kind === "adapter" ? { default: driver.adapter } : handlers.functions
                            ),
                    });
                    const graph =
                        kind === "adapter"
                            ? build(
                                  provide(adapter({ ontology: app, imports }, { javascript: "directory" }), {
                                      connect,
                                  })
                              )
                            : build(provide(application, { connect }));
                    for (const name of ["a", "b"]) yield* host.deploy(name, graph);
                    expect(sent).toEqual([]);
                    expect(JSON.stringify(graph)).not.toContain("session-a");
                    const read = Effect.fnUntraced(function* (name: string, user: string) {
                        const bound = yield* host.bind(name, app);
                        const view = yield* bound.get({ user });
                        return yield* view.backend.executeFunction("lookup", {});
                    });
                    // Bind a metadata-only view alongside a complete one. Access to
                    // the complete sibling must not widen the projected view.
                    const fields = { objectTypes: { ExternalSessionConnection: ["id"] } } as const;
                    const other = implementation({
                        ontology: app,
                        imports: { connect: projected(inventory, fields), mirror: inventory },
                        functions: application.functions,
                    });
                    yield* host.deploy(
                        "projected-a",
                        build(provide(other, { connect: projected(connect, fields), mirror: connect }))
                    );
                    expect(yield* read("projected-a", "alice")).toBe("projection denied");
                    expect(sent).toEqual([]);
                    expect(yield* read("a", "guest")).toBe("no access");
                    expect(yield* read("a", "alice")).toBe("profile-a");
                    expect(yield* read("b", "alice")).toBe("profile-b");
                    yield* a.store.put(source.objectType, { ...a.record, sessionId: "rotated" });
                    expect(yield* read("a", "alice")).toBe("profile-a");
                    yield* a.store.put("ServiceInstance", {
                        ...instance,
                        title: "Changed",
                        instanceUrl: "https://other.example",
                    });
                    expect(yield* Effect.isFailure(read("a", "alice"))).toBe(true);
                    yield* a.store.put("ServiceInstance", { ...instance, title: "Directory" });
                    yield* a.store.put(source.objectType, { ...a.record, status: "inactive" });
                    expect(yield* Effect.isFailure(read("a", "alice"))).toBe(true);
                    const transferred = { ...a.record, owner: "guest" };
                    yield* a.store.put(source.objectType, transferred);
                    expect(yield* read("a", "alice")).toBe("no access");
                    expect(sent).toEqual(["session-a", "session-b", "rotated"]);
                    expect(yield* read("a", "guest")).toBe("profile-a");
                    expect(sent).toEqual(["session-a", "session-b", "rotated", "session-a"]);
                }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
        );

for (const change of [
    "disconnect",
    "rotate",
    "rotate during handshake",
    "renew before authentication",
    "expire",
])
    it.effect("a socket checks the current Connect credential before dispatch on " + change, () =>
        Effect.gen(function* () {
            const sent: string[] = [];
            const peer = new Socket();
            const tenant = yield* fixture("live", sent, peer);
            if (change === "expire")
                yield* tenant.store.put(source.objectType, {
                    ...tenant.record,
                    expiresAt: Temporal.Instant.fromEpochMilliseconds(
                        (yield* Clock.currentTimeMillis) + 1000
                    ),
                });
            const ref = { objectType: source.objectType, id: tenant.record.id };
            const lease = yield* tenant.connections.acquire(ref);
            const rotate = tenant.store
                .put(source.objectType, { ...tenant.record, sessionId: "new" })
                .pipe(Effect.orDie);
            // The store has committed the new session. Its watch hasn't delivered it yet.
            const delayed = {
                ...lease,
                authentication: { ...lease.authentication },
                egress: {
                    ...lease.egress,
                    createWebSocket: (address: string | URL) =>
                        Effect.gen(function* () {
                            if (change === "renew before authentication") yield* rotate;
                            const socket = yield* lease.egress.createWebSocket(address);
                            if (change === "rotate during handshake") yield* rotate;
                            return socket;
                        }),
                },
            };
            const host = yield* makeHost({
                providers: [
                    adapterProvider("inventory", {
                        version: "1",
                        open: () => Effect.succeed(tenant.backend),
                    }),
                    egressProvider(
                        "directory",
                        connectEgress({
                            version: "1",
                            source,
                            instance,
                            resolve: () =>
                                Effect.succeed({
                                    store: tenant.store,
                                    connections: { acquire: () => Effect.succeed(delayed) },
                                }),
                        })
                    ),
                ],
            });
            yield* host.deploy("live", build(combined));
            const view = yield* (yield* host.bind("live", inventory)).get({ user: "alice" });
            const handle = { egress: "saved", source: { ...source, primaryKey: current.id } };
            const remote = yield* view.egress!.open(handle);
            expect(yield* Effect.isFailure(remote.webSocket("//other.example/"))).toBe(true);
            expect(yield* Effect.isFailure(remote.webSocket("/api-private"))).toBe(true);
            expect(sent).toEqual([]);
            const connect = remote.webSocket("/api/changes");
            if (change === "rotate during handshake") {
                expect((yield* Effect.flip(connect)).kind).toBe("Unauthenticated");
                expect(peer.readyState).toBe(3);
                return;
            }
            const channel = yield* connect;
            expect(sent).toEqual([
                "wss://directory.example/api/changes",
                change === "renew before authentication" ? "new" : "session-live",
            ]);
            yield* channel.send("hello");
            expect(yield* channel.receive()).toBe("hello");
            if (change === "rotate") yield* rotate;
            else if (change === "expire") yield* TestClock.adjust(1000);
            else yield* tenant.store.put(source.objectType, { ...tenant.record, status: "inactive" });
            expect((yield* Effect.flip(channel.send("discard"))).kind).toBe("Unauthenticated");
            expect(peer.readyState).toBe(3);
        }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
    );
