import { CurrentUser } from "@party-stack/ontology-backend/policy";
import { liveQuery, materializeQuery, objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeHost, type HostOptions, type BoundOntology } from "@party-stack/ontology-host";
import {
    type EgressReference,
    compose,
    owned,
    implementation,
    schema as s,
} from "@party-stack/ontology-spec";
import { deleteObject } from "@party-stack/ontology-spec/program";
import { eq, field, selectField, sub, literal, user } from "@party-stack/ontology-spec/query/ir";
import { build, encodeGraph, decodeGraph } from "@party-stack/ontology-storage/module";
import { workflowOntology } from "@party-stack/ontology-subscriptions";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Clock, Deferred, Effect, Option, Stream } from "effect";
import { TestClock } from "effect/testing";
import { Temporal } from "temporal-polyfill";
import { expect, test } from "vite-plus/test";
import { connectError } from "../core/errors.js";
import { connectModule } from "./index.js";

const service = { id: "crm", title: "CRM", service: "test", instanceUrl: "https://crm.example.test" };
const oauth = {
    id: "personal",
    title: "Member",
    serviceInstance: service.id,
    clientId: "public",
    flow: "authorization-code" as const,
    redirectUrl: "https://app.example.test/auth",
    refreshBeforeMs: 1000,
};
const robot = {
    id: "sync",
    title: "Service",
    serviceInstance: service.id,
    clientId: "robot",
    flow: "client-credentials" as const,
    refreshBeforeMs: 1000,
};
const options = {
    instances: [service],
    applications: [oauth, robot],
    manage: eq(user(), literal("admin")),
    use: literal(true),
};
const caller = { user: "admin" };
const install = { credential: Symbol() };
const testHost = (options: Omit<HostOptions, "installation">) =>
    makeHost({
        ...options,
        installation: {
            authenticate: (credential: symbol) =>
                Effect.succeed(credential === install.credential ? caller.user : undefined),
            authorize: () => Effect.succeed(true),
        },
    });
const tick = Temporal.Instant.fromEpochMilliseconds;
const start = Effect.fnUntraced(function* (
    lostReply = false,
    beforeRefresh: Effect.Effect<void> = Effect.void
) {
    const { connections, providers } = connectModule(options);
    const graph = decodeGraph(encodeGraph(build(connections)));
    const requests: unknown[] = [];
    const token = (grant: string) =>
        Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            requests.push({ user: yield* CurrentUser, grant });
            if (grant === "refresh") yield* beforeRefresh;
            if (lostReply && grant === "refresh") return yield* connectError("Provider", "Lost reply.", true);
            return {
                userId: "shared-provider-account",
                accessToken: "sensitive-access",
                accessTokenExpiresAt: tick(now + 10_000),
                ...(grant !== "client" && { refreshToken: "sensitive-rotation" }),
            };
        });
    const loggedOut: string[] = [];
    const bindings = yield* providers({
        services: [
            {
                service: service.service,
                apiKey: () => Effect.succeed({ userId: "remote-account", expiresAt: tick(300_000) }),
                externalSession: () => Effect.succeed({ userId: "remote-account" }),
                disconnectExternalSession: ({ sessionId }) =>
                    Effect.sync(() => {
                        loggedOut.push(sessionId);
                    }),
                acquire: () => Effect.die("unexpected egress"),
            },
        ],
        oauth: () =>
            Effect.succeed({
                clientCredentials: token("client"),
                refresh: (value) =>
                    value === "sensitive-rotation" ? token("refresh") : Effect.die("Invalid renewal."),
                authorizationUrl: ({ state }) => Effect.succeed("https://auth.example.test/?state=" + state),
                exchange: () => token("exchange"),
            }),
    });
    const host = yield* testHost(bindings);
    const plan = yield* host.plan("crm", graph, install);
    yield* host.deploy("crm", graph, install);
    const binding = yield* host.bind("crm", connections.ontology);
    const admin = (yield* binding.get(caller)).backend;
    const session = Effect.fnUntraced(function* (id: string) {
        return (yield* binding.get({ user: id })).backend;
    });
    return { host, plan, graph, binding, admin, requests, session, loggedOut };
});

// Advancing virtual time makes a renewal eligible. The encrypted store
// can still be awaiting native I/O. Observe the outcome the user sees.
const renewal = Effect.fnUntraced(function* (admin: BoundOntology) {
    const activity = yield* admin.openExport(workflowOntology);
    const document = objectDocument(objectSubset("WorkflowRun"), [
        "status",
        "action",
        "attempts",
        "requestedBy",
    ]);
    const frame = yield* materializeQuery(liveQuery(activity.backend, activity.ir, document)).pipe(
        Stream.filter(({ rows }) =>
            (rows as { status: string }[]).some((row) =>
                ["completed", "failed", "uncertain", "retrying"].includes(row.status)
            )
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow)
    );
    return frame.rows;
});

test("a serialized installation provisions public client registrations and renews through a workflow", () =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { admin, session, requests, binding } = yield* start();
                const alice = yield* session("alice");
                const connect = {
                    id: "activate",
                    name: "connectClientCredentials",
                    parameters: { applicationId: "sync" },
                };
                expect((yield* alice.query(objectSubset("OAuthApplication"))).rows.map((r) => r.key)).toEqual(
                    ["personal"]
                );
                expect(yield* Effect.isFailure(alice.applyAction(connect))).toBe(true);
                yield* admin.applyAction(connect);
                expect(requests).toEqual([{ user: "admin", grant: "client" }]);
                expect((yield* alice.query(objectSubset("OAuthConnection"))).rows).toEqual([]);
                const list = admin.query(objectSubset("OAuthConnection"));
                const first = (yield* list).rows[0]!.value;
                expect(first).toMatchObject({ owner: "admin", renewAt: tick(9000) });
                expect(first).not.toHaveProperty("accessToken");
                yield* TestClock.adjust(8999);
                expect(requests).toHaveLength(1);
                yield* TestClock.adjust(1);
                expect(yield* renewal(yield* binding.get(caller))).toMatchObject([
                    { status: "completed", action: "renewConnection", requestedBy: "admin" },
                ]);
                expect(requests).toEqual([
                    { user: "admin", grant: "client" },
                    { user: "admin", grant: "client" },
                ]);
                const activity = yield* (yield* binding.get(caller)).openExport(workflowOntology);
                const log = yield* activity.backend.query(objectSubset("WorkflowRun"));
                expect(log.rows).toHaveLength(1);
                expect(JSON.stringify(log)).not.toContain("sensitive");
                expect((yield* list).rows[0]!.value.renewAt).toEqual(tick(18000));
            })
        ).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)), Effect.provide(TestClock.layer()))
    ));

const setup = Effect.fnUntraced(function* (
    lostReply = false,
    beforeRefresh: Effect.Effect<void> = Effect.void
) {
    const env = yield* start(lostReply, beforeRefresh);
    const alice = yield* env.session("alice");
    const bob = yield* env.session("bob");
    const begin = (id: string, redirectUrl = oauth.redirectUrl, connectionId?: string) => ({
        id,
        name: "beginAuthorization",
        parameters: { applicationId: oauth.id, redirectUrl, ...(connectionId && { connectionId }) },
    });
    const complete = (r: { result?: unknown }) => ({
        id: "complete",
        name: "completeAuthorization",
        parameters: {
            callbackUrl: oauth.redirectUrl + "?code=sample&state=" + (r.result as { id: string }).id,
        },
    });
    return { ...env, alice, bob, begin, complete };
});
const testHosted = (
    name: string,
    work: Effect.Effect<unknown, unknown, import("effect").Scope.Scope | Platform>
) =>
    test(name, () =>
        Effect.runPromise(
            Effect.scoped(work).pipe(
                Effect.provide(Platform.layer(MemoryRuntime.layer)),
                Effect.provide(TestClock.layer())
            )
        )
    );

testHosted(
    "OAuth grants are scoped to local owners even for an identical upstream identity",
    Effect.gen(function* () {
        const requested = yield* Deferred.make<void>();
        const reply = yield* Deferred.make<void>();
        const { admin, alice, bob, begin, complete, requests, binding } = yield* setup(
            false,
            Deferred.succeed(requested, undefined).pipe(Effect.andThen(Deferred.await(reply)))
        );
        expect(
            yield* Effect.isFailure(alice.applyAction(begin("foreign", "https://foreign.example.test")))
        ).toBe(true);
        const finish = complete(yield* alice.applyAction(begin("a")));
        expect(yield* Effect.isFailure(bob.applyAction(finish))).toBe(true);
        expect(requests).toEqual([]);
        const first = yield* alice.applyAction(finish);
        const second = yield* bob.applyAction(complete(yield* bob.applyAction(begin("b"))));
        const connectionId = (first.result as { connectionId: string }).connectionId;
        expect(second.result).not.toEqual(first.result);
        const list = objectSubset("OAuthConnection");
        expect((yield* bob.query(list)).rows.map((r) => r.value.owner)).toEqual(["bob"]);
        expect((yield* alice.query(list)).rows.map((r) => r.value.owner)).toEqual(["alice"]);
        expect((yield* admin.query(list)).rows).toHaveLength(2);
        expect(
            yield* Effect.isFailure(bob.applyAction(begin("foreign", oauth.redirectUrl, connectionId)))
        ).toBe(true);
        const forget = { id: "remove", name: "forgetConnection", parameters: { connectionId } };
        expect(yield* Effect.isFailure(bob.applyAction(forget))).toBe(true);
        expect((yield* admin.query(list)).rows).toHaveLength(2);
        yield* alice.applyAction(forget);
        expect((yield* alice.query(list)).rows).toHaveLength(0);
        yield* TestClock.adjust(9000);
        // Hold the network response past the alarm. The owner can still
        // serve reads while the provider is busy and has not rotated yet.
        yield* Deferred.await(requested);
        expect((yield* bob.query(list)).rows[0]?.value.renewAt).toEqual(tick(9000));
        yield* Deferred.succeed(reply, undefined);
        expect(yield* renewal(yield* binding.get(caller))).toMatchObject([
            { status: "completed", action: "renewConnection", requestedBy: "admin" },
        ]);
        expect((yield* admin.query(list)).rows.map((row) => row.value)).toMatchObject([
            { owner: "bob", renewAt: tick(18_000) },
        ]);
        expect(requests).toEqual([
            { user: "alice", grant: "exchange" },
            { user: "bob", grant: "exchange" },
            { user: "admin", grant: "refresh" },
        ]);
        const rows = (yield* bob.query(list)).rows;
        expect(rows[0]!.value.owner).toBe("bob");
        expect(rows[0]!.value.renewAt).toEqual(tick(18000));
        expect(JSON.stringify(rows)).not.toContain("sensitive");
    })
);
test("an install cannot carry a client secret even from an untyped caller", () => {
    const unsafe = { ...oauth, clientSecret: "bad" };
    expect(() => connectModule({ ...options, applications: [unsafe] })).toThrow(/public registration/);
});

const people = implementation({
    ontology: s.ontology({
        id: "people",
        user: s.optional(s.objectReference("Account")),
        objectTypes: { Account: s.objectType({ primaryKey: "id", properties: { id: s.string() } }) },
        actionTypes: (scope) => ({
            signup: s.actionType({
                parameters: { id: s.string() },
                program: (p) => [scope.createObject("Account", p)],
            }),
            closeAccount: s.actionType({
                parameters: { account: scope.objectReference("Account") },
                program: ({ account }) => [deleteObject(account)],
            }),
        }),
        policy: {
            objects: {
                select: [
                    sub("self", {
                        from: { source: { objectType: "Account" }, binding: "a" },
                        where: eq(field("a", "id"), user()),
                        select: [selectField("id", field("a", "id"))],
                    }),
                ],
            },
            actions: [
                { actionType: "signup", check: literal(true) },
                { actionType: "closeAccount", check: eq(user(), literal("admin")) },
            ],
        },
    }),
});
for (const remove of [true, false])
    testHosted(
        "a directory and Connect share an authority and check the installer on wake " +
            (remove ? "after removal" : "while active"),
        Effect.gen(function* () {
            const { connections, providers } = connectModule(options);
            const workspace = owned(compose({ id: "workspace", imports: { people, connections } }));
            let calls = 0;
            const host = yield* testHost(
                yield* providers({
                    oauth: () =>
                        Effect.succeed({
                            clientCredentials: Effect.sync(() => ({
                                userId: "crm",
                                accessToken: "token-" + ++calls,
                                accessTokenExpiresAt: tick(10000 * calls),
                            })),
                            authorizationUrl: () => Effect.die("unexpected"),
                            exchange: () => Effect.die("unexpected"),
                            refresh: () => Effect.die("unexpected"),
                        }),
                })
            );
            const { objects: _managed, ...bootstrap } = workspace;
            yield* host.deploy("workspace", build(bootstrap), install);
            const binding = yield* host.bind("workspace", workspace.ontology);
            const signup = yield* binding.get({});
            for (const id of ["admin", "alice"])
                yield* signup.backend.applyAction({ id, name: "signup", parameters: { id } });
            yield* host.deploy("workspace", build(workspace), install);
            const anonymous = yield* binding.get({});
            expect(
                yield* Effect.result(anonymous.backend.query(objectSubset("OAuthApplication")))
            ).toMatchObject({ _tag: "Failure", failure: { kind: "NotFound" } });
            const admin = yield* binding.get(caller);
            yield* admin.backend.applyAction({
                id: "install",
                name: "connectClientCredentials",
                parameters: { applicationId: robot.id },
            });
            expect(calls).toBe(1);
            if (remove) {
                yield* admin.backend.applyAction({
                    id: "remove",
                    name: "closeAccount",
                    parameters: { account: "admin" },
                });
                expect(yield* Effect.isFailure(binding.get(caller))).toBe(true);
            }
            yield* TestClock.adjust(10000);
            if (!remove) expect(yield* renewal(admin)).toMatchObject([{ status: "completed" }]);
            expect(calls).toBe(remove ? 1 : 2);
        })
    );

testHosted(
    "an unconfirmed rotation stops the workflow without replaying a single-use secret",
    Effect.gen(function* () {
        const { alice, begin, complete, requests, binding } = yield* setup(true);
        yield* alice.applyAction(complete(yield* alice.applyAction(begin("login"))));
        yield* TestClock.adjust(9000);
        const admin = yield* binding.get(caller);
        const activity = yield* admin.openExport(workflowOntology);
        const log = activity.backend.query(objectSubset("WorkflowRun"));
        expect(yield* renewal(admin)).toMatchObject([
            { status: "uncertain", attempts: 1, requestedBy: "admin", action: "renewConnection" },
        ]);
        yield* TestClock.adjust(2 * 60_000);
        expect(requests).toEqual([
            { user: "alice", grant: "exchange" },
            { user: "admin", grant: "refresh" },
        ]);
        expect(JSON.stringify(yield* log)).not.toContain("sensitive");
    })
);
testHosted(
    "keys and external sessions stay private, reject account takeover and use ordinary receipts on detach",
    Effect.gen(function* () {
        const { alice, bob, loggedOut } = yield* setup();
        const login = (apiKey: string) => ({
            id: "connect",
            name: "connectApiKey",
            parameters: { serviceInstanceId: service.id, apiKey },
        });
        const a = yield* alice.applyAction(login("sensitive-alice"));
        const b = yield* bob.applyAction(login("sensitive-bob"));
        expect(a.result).not.toEqual(b.result);
        const keys = alice.query(objectSubset("ApiKeyConnection"));
        const key = (yield* keys).rows[0]!.value;
        expect(key).toMatchObject({ owner: "alice", userId: "remote-account", status: "active" });
        expect(key).not.toHaveProperty("apiKey");
        expect(
            yield* Effect.isFailure(
                bob.applyAction({
                    id: "cross",
                    name: "forgetApiKey",
                    parameters: { connectionId: key.id },
                })
            )
        ).toBe(true);
        const attach = {
            id: "session",
            name: "attachExternalSession",
            parameters: { serviceInstanceId: service.id, sessionId: "sensitive-session" },
        };
        const session = yield* alice.applyAction(attach);
        expect(yield* Effect.isFailure(bob.applyAction(attach))).toBe(true);
        const list = yield* alice.query(objectSubset("ExternalSessionConnection"));
        expect(JSON.stringify({ list, session, key })).not.toContain("sensitive");
        const close = {
            id: "logout",
            name: "disconnectExternalSession",
            parameters: session.result as { connectionId: string },
        };
        yield* alice.applyAction(close);
        yield* alice.applyAction(close);
        expect(loggedOut).toEqual(["sensitive-session"]);
        yield* TestClock.adjust(600_000);
        yield* TestClock.adjust(0);
        expect((yield* keys).rows[0]!.value.status).toBe("needs-auth");
    })
);

testHosted(
    "the credential host rejects an unconfigured connector and invalid origins at binding time",
    Effect.gen(function* () {
        for (const target of [
            { ...service, service: "missing" },
            { ...service, instanceUrl: "http://crm.example.test" },
        ]) {
            const { providers } = connectModule({
                ...options,
                instances: [target],
                egress: {
                    crm: { objectType: "ApiKeyConnection", version: "one", serviceInstance: target.id },
                },
            });
            const result = yield* Effect.flip(
                providers({
                    services: [{ service: "test", acquire: () => Effect.die("must not run") }],
                })
            );
            expect(result).toMatchObject({ kind: "InvalidConfiguration" });
        }
    })
);
const crm = { serviceInstance: service.id, objectType: "ApiKeyConnection", version: "1" } as const;
test("a slot has a single destination, including after combination and release encoding", () => {
    expect(() =>
        connectModule({ ...options, egress: { crm: { ...crm, serviceInstance: "unknown" } } })
    ).toThrow(/Unknown service instance/);
    const mutable = { ...crm, pathPrefix: "/api" };
    const declaration = connectModule({ ...options, egress: { crm: mutable } });
    mutable.pathPrefix = "/";
    const { connections } = declaration;
    const graph = decodeGraph(encodeGraph(build(connections)));
    expect(graph.nodes[graph.root]!.egress?.crm).toMatchObject({ pathPrefix: "/api", methods: ["GET"] });
    const another = implementation({
        ontology: s.ontology({
            id: "another",
            objectTypes: {
                Office: s.objectType({
                    primaryKey: "id",
                    properties: { id: s.string(), other: s.egressReference("crm") },
                }),
            },
        }),
    });
    expect(() => owned(compose({ id: "directory", imports: { connections, another } }))).toThrow(
        /Ambiguous component egress/
    );
});
const accessDeployment = Effect.fnUntraced(function* () {
    const { connections, providers } = connectModule({
        ...options,
        egress: { crm: { ...crm, pathPrefix: "/api", methods: ["GET"] } },
    });
    const assembly = owned(
        compose({
            id: "directory",
            imports: {
                connections,
                info: implementation({
                    ontology: s.ontology({
                        id: "info",
                        objectTypes: {
                            Office: s.objectType({ primaryKey: "id", properties: { id: s.string() } }),
                        },
                    }),
                }),
            },
        })
    );
    const calls: { url: string; key: string }[] = [];
    const host = yield* testHost(
        yield* providers({
            services: [
                {
                    service: service.service,
                    apiKey: () => Effect.succeed({ userId: "remote-account" }),
                    acquire: ({ credential }) =>
                        Effect.succeed({
                            fetch: (request) =>
                                Effect.gen(function* () {
                                    calls.push({ url: request.url, key: yield* credential });
                                    return new Response("OK");
                                }),
                            createWebSocket: () => Effect.die("Unexpected socket"),
                        }),
                },
            ],
        })
    );
    yield* host.deploy("saved", decodeGraph(encodeGraph(build(assembly))), install);
    const binding = yield* host.bind("saved", assembly.ontology);
    const admin = yield* binding.get(caller);
    const alice = yield* binding.get({ user: "alice" });
    const bob = yield* binding.get({ user: "bob" });
    const login = {
        id: "login",
        name: "connectApiKey",
        parameters: { serviceInstanceId: service.id, apiKey: "sensitive-key" },
    };
    const response = yield* alice.backend.applyAction(login);
    const connection = (response.result as { connectionId: string }).connectionId;
    const approve = (id: string, allow = true) => ({
        id,
        name: "setApiKeyAccess",
        parameters: {
            connection,
            allow: allow ? ["crm"] : [],
        },
    });
    const document = {
        select: [
            sub("rows", {
                from: { source: { objectType: "ApiKeyConnection" }, binding: "key" },
                select: [
                    selectField("id", field("key", "id")),
                    selectField("access", field("key", "access")),
                ],
            }),
        ],
    };
    const rows = alice.backend.query(document);
    return { admin, alice, bob, connection, rows, calls, approve, login, document };
});
testHosted(
    "an explicit approval lets the owner use the account and revocation fences an open client",
    Effect.gen(function* () {
        const { admin, alice, bob, connection, rows, calls, approve } = yield* accessDeployment();
        const forged = {
            egress: "crm",
            source: { objectType: "ApiKeyConnection", primaryKey: connection, property: "access" },
        };
        expect(yield* Effect.isFailure(alice.egress!.open(forged))).toBe(true);
        expect(yield* Effect.isFailure(alice.backend.applyAction(approve("self")))).toBe(true);
        for (const allow of [["other"], [{ egress: "crm" }], null]) {
            expect(
                yield* Effect.isFailure(
                    admin.backend.applyAction({
                        ...approve("unregistered"),
                        parameters: { connection, allow },
                    })
                )
            ).toBe(true);
        }
        yield* admin.backend.applyAction(approve("grant"));
        const [result] = (yield* rows).rows as [{ access: { crm: EgressReference } }];
        expect(JSON.stringify(result)).not.toContain("sensitive");
        expect(result.access).toMatchObject({ crm: forged });
        const { crm } = result.access;
        expect(yield* Effect.isFailure(bob.egress!.open(crm))).toBe(true);
        expect(yield* Effect.isFailure(admin.egress!.open(crm))).toBe(true);
        const client = yield* alice.egress!.open(crm);
        expect(yield* Effect.isFailure(client.fetch("/other"))).toBe(true);
        expect(yield* Effect.isFailure(client.webSocket("/api/chat"))).toBe(true);
        expect(yield* Effect.isFailure(client.fetch("/api/info", { method: "POST" }))).toBe(true);
        expect(calls).toEqual([]);
        expect((yield* client.fetch("/api/info")).status).toBe(200);
        yield* admin.backend.applyAction(approve("revoke", false));
        expect(yield* Effect.isFailure(client.fetch("/api/info"))).toBe(true);
        expect(yield* Effect.isFailure(alice.egress!.open(crm))).toBe(true);
        expect(calls).toEqual([{ url: service.instanceUrl + "/api/info", key: "sensitive-key" }]);
    })
);

testHosted(
    "a hosted HTTP request can renew its own token but a new login must be approved again",
    Effect.gen(function* () {
        const egress = { crm: { ...crm, objectType: "OAuthConnection" } } as const;
        const { connections, providers } = connectModule({ ...options, egress });
        const graph = build(connections);
        const calls: string[] = [];
        let issued = 0;
        const host = yield* testHost(
            yield* providers({
                services: [
                    {
                        service: service.service,
                        oauth: () =>
                            Effect.succeed({
                                clientCredentials: Effect.sync(() => ({
                                    accessToken: "token-" + ++issued,
                                    accessTokenExpiresAt: tick(issued * 10_000),
                                    userId: "provider",
                                })),
                                authorizationUrl: () => Effect.die("Unexpected login"),
                                exchange: () => Effect.die("Unexpected exchange"),
                                refresh: () => Effect.die("Unexpected refresh"),
                            }),
                        acquire: ({ credential }) =>
                            Effect.succeed({
                                fetch: () =>
                                    Effect.gen(function* () {
                                        calls.push(yield* credential);
                                        return new Response("accepted");
                                    }),
                                createWebSocket: () => Effect.die("Unexpected socket"),
                            }),
                    },
                ],
            })
        );
        yield* host.deploy("crm", graph, install);
        const admin = yield* (yield* host.bind("crm", connections.ontology)).get(caller);
        const login = (id: string) =>
            admin.backend.applyAction({
                name: "connectClientCredentials",
                id,
                parameters: { applicationId: robot.id },
            });
        const first = yield* login("first");
        const { connectionId } = first.result as { connectionId: string };
        yield* admin.backend.applyAction({
            id: "grant",
            name: "setOAuthAccess",
            parameters: {
                connection: connectionId,
                allow: ["crm"],
            },
        });
        const handle = {
            egress: "crm",
            source: { objectType: "OAuthConnection", property: "access", primaryKey: connectionId },
        };
        const client = yield* admin.egress!.open(handle);
        expect((yield* client.fetch("/api/me")).status).toBe(200);
        // Renewal under the saved grant survives, even though it rotates the token.
        expect(issued).toBe(2);
        expect(calls).toEqual(["token-2"]);
        yield* TestClock.adjust(9000);
        expect(issued).toBe(2);
        yield* admin.backend.applyAction({
            id: "revoke",
            name: "disconnectConnection",
            parameters: { connectionId },
        });
        expect(yield* Effect.isFailure(client.fetch("/api/me"))).toBe(true);
        expect((yield* login("next")).result).toEqual(first.result);
        expect(yield* Effect.isFailure(client.fetch("/api/me"))).toBe(true);
        expect(yield* Effect.isFailure(admin.egress!.open(handle))).toBe(true);
        expect(calls).toEqual(["token-2"]);
    })
);

test("a maintained query returns the same actionable handles as a snapshot and drops them on key replacement", () =>
    Effect.runPromise(
        Effect.gen(function* () {
            const { admin, alice, document, rows, calls, approve, login } = yield* accessDeployment();
            const stream = alice.backend.liveQuery?.(document);
            if (!stream) throw new Error("Expected a maintained view");
            const pull = yield* Stream.toPull(materializeQuery(stream));
            expect(yield* pull).toEqual([yield* rows]);
            yield* admin.backend.applyAction(approve("grant"));
            const approved = yield* pull;
            expect(approved).toEqual([yield* rows]);
            const [key] = approved[0]!.rows as [{ access: { crm: EgressReference } }];
            const client = yield* alice.egress!.open(key.access.crm);
            yield* client.fetch("/api/me");
            yield* alice.backend.applyAction({
                ...login,
                id: "change",
                parameters: { ...login.parameters, apiKey: "replacement-key" },
            });
            const changed = yield* pull;
            expect(changed).toEqual([yield* rows]);
            expect(yield* Effect.isFailure(client.fetch("/api/me"))).toBe(true);
            expect(calls).toHaveLength(1);
        }).pipe(
            Effect.scoped,
            Effect.provide(Platform.layer(MemoryRuntime.layer)),
            Effect.timeout("4 seconds")
        )
    ));
