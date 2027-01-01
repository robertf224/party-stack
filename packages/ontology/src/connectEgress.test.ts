import { it } from "@effect/vitest";
import { connectModule } from "@party-stack/connect/server";
import { objectExecutor, queryData, makeOntologyBackend } from "@party-stack/ontology-backend";
import { makeHost, type BoundOntology } from "@party-stack/ontology-host";
import { loadTrustedJavaScript } from "@party-stack/ontology-host/node";
import { egressAuthority, schema as s } from "@party-stack/ontology-spec";
import { SourcedEgressReference } from "@party-stack/ontology-spec/effect";
import { compileQuery, queryBuilder } from "@party-stack/ontology-spec/query";
import { eq, user, literal } from "@party-stack/ontology-spec/query/ir";
import { MemoryRuntime, Platform, type PlatformEgress } from "@party-stack/runtime";
import { Effect, Schema, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";
import {
    adapter,
    build,
    fromProperty,
    cachedProxy,
    compose,
    implementation,
    projected,
    provide,
    proxy,
} from "./module.js";

const origin = "https://directory.example";
const { connections } = provide(connectModule, {
    manage: eq(user(), literal("admin")),
    use: literal(true),
    egress: {
        saved: {
            objectType: "ApiKeyConnection",
            serviceInstance: "org",
            pathPrefix: "/api",
            webSocket: true,
        },
    },
    serviceUser: "issuer",
    instances: [
        {
            id: "org",
            service: "directory",
            title: "Directory",
            instanceUrl: origin,
            apiKey: { identity: { path: "/identity", expiresAt: "expires" } },
        },
    ],
});
const inventory = connections.ontology;
const fields = { objectTypes: { ApiKeyConnection: ["id", "access"] } } as const;
const metadata = { objectTypes: { ApiKeyConnection: ["id"] } } as const;
const contract = projected(inventory, fields);
const app = s.ontology({
    id: "app",
    user: s.optional(s.string()),
    functions: { lookup: s.functionSignature({ parameters: {}, returnType: s.string() }) },
    policy: { objects: { select: [] }, functions: [{ function: "lookup", check: literal(true) }] },
});
const rows = queryBuilder<typeof inventory.Type>()
    .from({ c: "ApiKeyConnection" })
    .select(({ c }) => ({ id: c.id, access: c.access }));
const savedAccounts = Schema.decodeUnknownSync(
    Schema.Array(
        Schema.Struct({
            id: Schema.String,
            access: Schema.optional(Schema.Struct({ saved: Schema.optional(SourcedEgressReference) })),
        })
    )
);
const imports = { connect: contract };
const handlers = implementation(app, {
    imports,
    functions: {
        lookup: async (_, { ontology, env }) => {
            const connect = await ontology.open(env.connect);
            const visible = "mirror" in env ? await ontology.open(env.mirror as typeof env.connect) : connect;
            const [account] = await visible.query(rows);
            if (!account?.access?.saved) return "no access";
            const directory = await connect.egress.open(account.access.saved).catch((error: unknown) => {
                if ("mirror" in env) return undefined;
                throw error;
            });
            if (!directory) return "projection denied";
            return (await directory.fetch("/api/me")).text();
        },
    },
});
const driver = adapter({ ontology: app, imports }, ({ definition: ontology, env, open }) =>
    Effect.succeed(
        makeOntologyBackend({
            name: "directory",
            ir: ontology,
            sourceId: "directory",
            execute: objectExecutor(() => Effect.succeed({ rows: [], complete: true })),
            action: () => undefined,
            executeFunction: () =>
                Effect.scoped(
                    Effect.gen(function* () {
                        const connect = yield* open(env.connect);
                        const [account] = savedAccounts(yield* connect.query(rows));
                        if (!account?.access?.saved) return "no access";
                        const api = yield* connect.egress.open(account.access.saved);
                        const result = yield* api.fetch("/api/me");
                        return yield* Effect.promise(() => result.text());
                    })
                ),
        })
    )
);
const application = implementation(app, { imports, functions: { lookup: { javascript: "lookup" } } });
const direct = projected(connections, fields);
const through = provide(proxy(contract), { upstream: direct });
const cache = provide(cachedProxy(contract), { upstream: through });
const combined = compose({ ontology: { ...contract, policy: undefined }, imports: { inventory: cache } });
const installer = { credential: Symbol() };
const hostWith = (network: PlatformEgress) =>
    makeHost({
        installation: {
            authenticate: (credential: symbol) =>
                Effect.succeed(credential === installer.credential ? "issuer" : undefined),
            authorize: () => Effect.succeed(true),
        },
        loadJavaScript: (item) =>
            item.source === "lookup"
                ? Effect.succeed(handlers.functions)
                : item.source === "directory"
                  ? Effect.succeed({ default: driver.adapter })
                  : loadTrustedJavaScript(item),
    }).pipe(Effect.updateService(Platform, (p) => ({ ...p, egress: network })));
const enroll = Effect.fnUntraced(function* (alice: BoundOntology, admin: BoundOntology, token: string) {
    const apiKey = yield* alice.backend.encrypted!.encrypt!({
        actionType: "connectApiKey",
        parameter: "apiKey",
        value: token,
    });
    const receipt = yield* alice.backend.applyAction({
        id: crypto.randomUUID(),
        name: "connectApiKey",
        parameters: { serviceInstanceId: "org", apiKey },
    });
    const { connectionId } = receipt.result as { connectionId: string };
    const approval = (id: string, allow: string[]) =>
        admin.backend.applyAction({
            id,
            name: "setApiKeyAccess",
            parameters: { connection: connectionId, allow },
        });
    yield* approval(crypto.randomUUID(), ["saved"]);
    const query = compileQuery(rows, { ir: alice.ir });
    const result = savedAccounts(query.unwrap(yield* queryData(alice.backend, query.document)));
    const handle = result.find((row) => row.id === connectionId)?.access?.saved;
    if (!handle) throw new Error("Expected an approved account.");
    return {
        connectionId,
        handle,
        revoke: approval("revoke", []),
        disconnect: alice.backend.applyAction({
            name: "disconnectApiKey",
            id: "end",
            parameters: { connectionId },
        }),
    };
});
const allow = [egressAuthority(origin, { methods: ["GET", "POST"], webSocket: true })];
const run = <A, E>(task: Effect.Effect<A, E, Platform | import("effect").Scope.Scope>) =>
    task.pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)));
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
                " signs with the authorized tenant's current Connect credential",
            () =>
                run(
                    Effect.gen(function* () {
                        const sent: string[] = [];
                        const host = yield* hostWith({
                            version: "1",
                            allow,
                            fetch: (request) =>
                                Effect.sync(() => {
                                    const token = request.headers.get("authorization")!.slice(7);
                                    if (request.url === origin + "/identity")
                                        return Response.json({ sub: "same-id" });
                                    expect(request.url).toBe(origin + "/api/me");
                                    sent.push(token);
                                    return new Response("profile-" + token);
                                }),
                            createWebSocket: () => Effect.die("Unexpected WebSocket"),
                        });
                        const launch = Effect.fnUntraced(function* (name: string, restricted = false) {
                            const lookup = restricted
                                ? provide(
                                      implementation(app, {
                                          imports: {
                                              connect: projected(contract, metadata),
                                              mirror: contract,
                                          },
                                          functions: application.functions,
                                      }),
                                      { connect: projected(connect, metadata), mirror: connect }
                                  )
                                : kind === "adapter"
                                  ? provide(
                                        adapter({ ontology: app, imports }, { javascript: "directory" }),
                                        { connect }
                                    )
                                  : provide(application, { connect });
                            const assembly = compose({ id: "installed", imports: { connections, lookup } });
                            const graph = build(assembly);
                            expect(JSON.stringify(graph)).not.toContain("session-a");
                            yield* host.deploy(name, graph, installer);
                            const binding = yield* host.bind(name, assembly.ontology);
                            const alice = yield* binding.get({ user: "alice" });
                            const admin = yield* binding.get({ user: "admin" });
                            const login = (key: string) => enroll(alice, admin, key);
                            const account = yield* login("session-" + name);
                            const read = Effect.fnUntraced(function* (user = "alice") {
                                const view = yield* binding.get({ user });
                                return yield* view.backend.executeFunction("lookup", {});
                            });
                            return { account, read, login };
                        });
                        const a = yield* launch("a");
                        const b = yield* launch("b");
                        expect(a.account.connectionId).toBe(b.account.connectionId);
                        expect(a.account.handle.grant).not.toBe(b.account.handle.grant);
                        const limited = yield* launch("limited", true);
                        expect(yield* limited.read()).toBe("projection denied");
                        expect(yield* a.read("guest")).toBe("no access");
                        expect(sent).toEqual([]);
                        expect(yield* a.read()).toBe("profile-session-a");
                        expect(yield* b.read()).toBe("profile-session-b");
                        const renewed = yield* a.login("rotated");
                        expect(renewed.handle.grant).not.toBe(a.account.handle.grant);
                        expect(yield* a.read()).toBe("profile-rotated");
                        yield* renewed.disconnect;
                        expect(
                            yield* Effect.match(a.read(), {
                                onSuccess: (x) => x,
                                onFailure: () => "no access",
                            })
                        ).toBe("no access");
                        expect(sent).toEqual(["session-a", "session-b", "rotated"]);
                    })
                )
        );
it.live("an installer can select one nested grant from a Connect account", () =>
    run(
        Effect.gen(function* () {
            const sent: string[] = [];
            const host = yield* hostWith({
                version: "1",
                allow,
                fetch: (req) =>
                    Effect.sync(() => {
                        if (req.url === origin + "/identity") return Response.json({ sub: "alice" });
                        expect(req.url).toBe(origin + "/api/me");
                        sent.push(req.headers.get("authorization")!);
                        return new Response("ok");
                    }),
                createWebSocket: () => Effect.die("Unexpected WebSocket"),
            });
            const consumer = implementation(app, {
                functions: {
                    lookup: {
                        imports: { api: s.egressReference() },
                        run: {
                            javascript: `export async function lookup(_, {env, ontology}){
                if (Object.keys(env).join(",") !== "api") throw new Error("unexpected grant");
                const remote = await ontology.egress.open(env.api);
                return (await remote.fetch("/api/me")).text();
            }`,
                        },
                    },
                },
            });
            const source = { objectType: "ApiKeyConnection", primaryKey: "one" } as const;
            // @ts-expect-error The account exposes one grant inside its access record.
            const record = fromProperty(connections, { ...source, path: ["access"] });
            // @ts-expect-error The connection issuer did not declare this slot.
            const missing = fromProperty(connections, { ...source, path: ["access", "unknown"] });
            // @ts-expect-error No code can use an ordinary string property as an HTTP handle.
            const scalar = fromProperty(connections, { ...source, path: ["id"] });
            for (const api of [record, missing, scalar])
                expect(() => build(provide(consumer, { api }))).toThrow(/egress property/);
            const install = Effect.fnUntraced(function* (primaryKey: string) {
                const api = fromProperty(connections, {
                    objectType: "ApiKeyConnection",
                    primaryKey,
                    path: ["access", "saved"],
                });
                const assembly = compose({
                    id: "installed",
                    imports: { connections, lookup: provide(consumer, { api }) },
                });
                yield* host.deploy("directory", build(assembly), installer);
                return yield* host.bind("directory", assembly.ontology);
            });
            const before = yield* install("unset");
            const { connectionId } = yield* enroll(
                yield* before.get({ user: "alice" }),
                yield* before.get({ user: "admin" }),
                "token"
            );
            const binding = yield* install(connectionId);
            const read = Effect.fnUntraced(function* (user: string) {
                const view = yield* binding.get({ user });
                return yield* view.backend.executeFunction("lookup", {});
            });
            expect(yield* read("alice")).toBe("ok");
            expect(yield* Effect.isFailure(read("bob"))).toBe(true);
            const admin = yield* binding.get({ user: "admin" });
            yield* admin.backend.applyAction({
                id: "revoke",
                name: "setApiKeyAccess",
                parameters: { connection: connectionId, allow: [] },
            });
            expect(yield* Effect.isFailure(read("alice"))).toBe(true);
            expect(sent).toEqual(["Bearer token"]);
        })
    )
);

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
for (const change of [
    "disconnect",
    "rotate",
    "revoke",
    "rotate during handshake",
    "rotate before authentication",
    "expire",
    "buffered",
    "idle",
] as const)
    it.effect("a socket checks the current Connect credential on " + change, () =>
        run(
            Effect.gen(function* () {
                const opened: unknown[] = [];
                const peer = new Socket();
                let changeDuringHandshake: Effect.Effect<unknown, unknown> = Effect.void;
                const host = yield* hostWith({
                    version: "1",
                    allow,
                    fetch: (request) =>
                        Effect.sync(() => {
                            expect(request.url).toBe(origin + "/identity");
                            return Response.json({
                                sub: "same-id",
                                ...(change === "expire" && { expires: "1970-01-01T00:00:01Z" }),
                            });
                        }),
                    createWebSocket: (url, handshake) =>
                        Effect.gen(function* () {
                            opened.push([url, handshake.headers?.authorization]);
                            yield* changeDuringHandshake;
                            return peer as unknown as WebSocket;
                        }),
                });
                yield* host.deploy("live", build(connections), installer);
                const binding = yield* host.bind("live", inventory);
                const alice = yield* binding.get({ user: "alice" }),
                    admin = yield* binding.get({ user: "admin" });
                const { handle, disconnect, revoke } = yield* enroll(alice, admin, "first");
                const remote = yield* alice.egress!.open(handle);
                expect(yield* Effect.isFailure(remote.webSocket("//other.example/"))).toBe(true);
                expect(yield* Effect.isFailure(remote.webSocket("/api-private"))).toBe(true);
                expect(opened).toEqual([]);
                const rotate = enroll(alice, admin, "new");
                if (change === "rotate during handshake") changeDuringHandshake = rotate;
                const connect = remote.webSocket("/api/changes");
                if (change === "rotate before authentication") {
                    const renewed = yield* rotate;
                    expect(yield* Effect.isFailure(connect)).toBe(true);
                    expect(opened).toEqual([]);
                    const fresh = yield* alice.egress!.open(renewed.handle);
                    yield* fresh.webSocket("/api/changes");
                    expect(opened).toEqual([["wss://directory.example/api/changes", "Bearer new"]]);
                    return;
                }
                if (change === "rotate during handshake") {
                    expect((yield* Effect.flip(connect)).kind).toBe("NotFound");
                    expect(peer.readyState).toBe(3);
                    return;
                }
                const channel = yield* connect;
                expect(opened).toEqual([["wss://directory.example/api/changes", "Bearer first"]]);
                yield* channel.send("hello");
                expect(yield* channel.receive()).toBe("hello");
                if (change === "buffered" || change === "idle") {
                    if (change === "buffered") peer.send("queued");
                    const pending =
                        change === "idle" ? yield* channel.receive().pipe(Effect.forkChild) : undefined;
                    if (change === "idle") yield* Effect.yieldNow;
                    yield* revoke;
                    if (change === "idle") peer.send("never visible");
                    expect(yield* Effect.isFailure(pending ? Fiber.join(pending) : channel.receive())).toBe(
                        true
                    );
                } else {
                    if (change === "rotate") yield* rotate;
                    else if (change === "expire") yield* TestClock.adjust(1000);
                    else if (change === "revoke") yield* revoke;
                    else yield* disconnect;
                    expect(yield* Effect.isFailure(channel.send("discard"))).toBe(true);
                }
                expect(peer.readyState).toBe(3);
            })
        )
    );
