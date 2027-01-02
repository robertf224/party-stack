import { readObjects, queryData } from "@party-stack/ontology-backend";
import { CurrentUser } from "@party-stack/ontology-backend/policy";
import { liveQuery, materializeQuery, objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeHost, type BoundOntology } from "@party-stack/ontology-host";
import { loadTrustedJavaScript } from "@party-stack/ontology-host/node";
import { egressAuthority } from "@party-stack/ontology-spec";
import {
    provide,
    type EgressReference,
    type OntologyIR,
    compose,
    owned,
    implementOntology,
    schema as s,
} from "@party-stack/ontology-spec";
import { SourcedEgressReference } from "@party-stack/ontology-spec/effect";
import { deleteObject } from "@party-stack/ontology-spec/program";
import { or, eq, field, selectField, sub, literal, user } from "@party-stack/ontology-spec/query/ir";
import { build, encodeGraph, decodeGraph, checkModuleInputs } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform, type PlatformEgress } from "@party-stack/runtime";
import { workflowOntology } from "@party-stack/workflows";
import { Deferred, Effect, Fiber, Option, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { Temporal } from "temporal-polyfill";
import { expect, expectTypeOf, test } from "vite-plus/test";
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
const serviceUser = "worker";
const config = {
    ...service,
    oauth: { authorize: "/auth", token: "/token", identity: { path: "/me" } },
    apiKey: { identity: { path: "/key", expiresAt: "expires" } },
    externalSession: { identity: { path: "/session" }, logout: "/logout" },
};
const installationInputs = {
    serviceUser,
    instances: [config],
    applications: [oauth, robot],
};
const options = {
    manage: eq(user(), literal("admin")),
    use: literal(true),
};
test("an installation form can inspect the public inputs and supply different service registrations", () => {
    // Only the serialized declaration and proposed inputs go to the installer.
    expect(typeof connectModule).toBe("object");
    expectTypeOf(connectModule).not.toBeFunction();
    const ir = JSON.parse(JSON.stringify(connectModule.signature));
    const input = {
        ...options,
        ...installationInputs,
        useShared: literal(false),
        egress: {
            api: { objectType: "OAuthConnection", serviceInstance: service.id, methods: ["GET"] },
        },
    } as const;
    expect(ir.imports.map((field: { name: string }) => field.name)).toEqual([
        "serviceUser",
        "instances",
        "applications",
        "manage",
        "use",
        "useShared",
        "egress",
    ]);
    expect(ir.types.map((type: { name: string }) => type.name)).toContain("Expression");
    const grant = ir.imports.find((field: { name: string }) => field.name === "egress");
    expect(grant.type.value.type.value.valueType.value.fields).toContainEqual(
        expect.objectContaining({ name: "serviceInstance", type: s.objectReference("ServiceInstance").ir })
    );
    const fromForm = JSON.parse(JSON.stringify(input)) as typeof input;
    expect(checkModuleInputs(ir, fromForm)).toEqual(input);
    for (const token of ["/", "/v2/oauth/token", "/~user/login", "/nested//path"]) {
        const instances = [{ ...config, oauth: { ...config.oauth, token } }];
        expect(checkModuleInputs(ir, { ...input, instances }).instances).toEqual(instances);
    }
    expect(() => checkModuleInputs(ir, installationInputs)).toThrow(/Missing module input manage/);
    for (const invalid of [
        { manage: true },
        { useShared: { kind: "unknownPolicy" } },
        { use: { kind: "eq", value: {} } },
        { egress: { api: { ...input.egress.api, methods: ["INVALID"] } } },
        { egress: { api: { ...input.egress.api, objectType: "WrongConnection" } } },
        { egress: { api: { ...input.egress.api, clientSecret: "secret" } } },
        { applications: [{ ...robot, clientSecret: "secret" }] },
        { instances: [{ ...config, oauth: { ...config.oauth, token: "//secrets" } }] },
    ])
        expect(() => checkModuleInputs(ir, { ...input, ...invalid })).toThrow(/Invalid module input/);
    const app = provide(connectModule, fromForm);
    expect(build(app.connections).id).toEqual(build(provide(connectModule, input).connections).id);
    expect(app.callbackRouter.routes["/callback"]).toMatchObject({
        method: "GET",
        actionType: "completeAuthorization",
    });
    const other = provide(connectModule, {
        ...options,
        serviceUser: "agent",
        instances: [{ ...config, instanceUrl: "https://another.example" }],
    });
    expect(app.connections.bindings.service0?.origin).toEqual(service.instanceUrl);
    expect(other.connections.bindings.service0?.origin).toEqual("https://another.example");
});

test("only configured account types expose approval actions with their own slot names", () => {
    const { connections } = provide(connectModule, {
        ...options,
        egress: {
            submit: { objectType: "OAuthConnection", serviceInstance: service.id, pathPrefix: "/leads" },
            search: { objectType: "OAuthConnection", serviceInstance: service.id, pathPrefix: "/query" },
            lookup: { objectType: "ApiKeyConnection", serviceInstance: service.id, pathPrefix: "/lookup" },
        },
        ...installationInputs,
    });
    type Model = typeof connections.ontology.Type;
    type Actions = Model["actionTypes"];
    expectTypeOf<Actions["setOAuthAccess"]["parameters"]>().toEqualTypeOf<{
        connection: string;
        allow: ("search" | "submit")[];
    }>();
    expectTypeOf<Actions["setApiKeyAccess"]["parameters"]["allow"]>().toEqualTypeOf<"lookup"[]>();
    expectTypeOf<Model["objectTypes"]["OAuthConnection"]["properties"]["access"]>().toEqualTypeOf<
        { submit?: EgressReference<"submit">; search?: EgressReference<"search"> } | undefined
    >();
    expectTypeOf<Actions>().not.toHaveProperty("setExternalSessionAccess");

    const fromConfig = (egress?: {
        submit: { objectType: "OAuthConnection"; serviceInstance: string; pathPrefix: string };
    }) => provide(connectModule, { ...options, egress, ...installationInputs }).connections.ontology;
    type Dynamic = ReturnType<typeof fromConfig>["Type"]["actionTypes"];
    expectTypeOf<undefined>().toExtend<Dynamic["setOAuthAccess"]>();

    const noSlots = provide(connectModule, { ...options, ...installationInputs }).connections.ontology;
    expectTypeOf<typeof noSlots.Type.actionTypes>().not.toHaveProperty("setOAuthAccess");
    expectTypeOf<Actions>().not.toHaveProperty("handleEgress");
    expect(connections.ontology.actionTypes.map((a) => a.name)).not.toContain("handleEgress");
    const graph = build(connections);
    const destinations = graph.nodes[graph.root]!.egress!;
    expect(destinations.submit?.handler).toMatchObject({
        source: { objectType: "OAuthConnection", property: "access" },
        export: "outbound",
        runAs: serviceUser,
    });
    const handler = destinations.submit!.handler!;
    expect(handler.artifact).toBe(destinations.search?.handler?.artifact);
    // The issuer bundle already contains this export. It must only ship once.
    expect(
        Object.values(graph.releases).some((release) => Object.hasOwn(release.artifacts, handler.artifact))
    ).toBe(true);
    expect(graph.artifacts?.[handler.artifact]).toBeUndefined();
    const names = (ir: OntologyIR) =>
        ir.actionTypes
            .map((action) => action.name)
            .filter((x) => x.startsWith("set") && x.endsWith("Access"))
            .sort();
    expect(names(connections.ontology)).toEqual(["setApiKeyAccess", "setOAuthAccess"]);
    expect(names(noSlots)).toEqual([]);
});

const caller = { user: "admin" };
const install = { credential: Symbol() };
const testHost = (egress: PlatformEgress) =>
    makeHost({
        loadJavaScript: loadTrustedJavaScript,
        installation: {
            authenticate: (credential: symbol) =>
                Effect.succeed(credential === install.credential ? serviceUser : undefined),
            authorize: () => Effect.succeed(true),
        },
    }).pipe(Effect.updateService(Platform, (platform) => ({ ...platform, egress })));
const tick = Temporal.Instant.fromEpochMilliseconds;
const network = (fetch: NonNullable<PlatformEgress["fetch"]>): PlatformEgress => ({
    allow: [egressAuthority(service.instanceUrl, { methods: ["GET", "POST"] })],
    version: "1",
    fetch,
});
const tokenReply = (token: string, rotate = false) =>
    Response.json({
        token_type: "Bearer",
        expires_in: 10,
        access_token: token,
        ...(rotate && { refresh_token: "sensitive-rotation" }),
    });
const start = Effect.fnUntraced(function* (
    lostReply = false,
    beforeRefresh: Effect.Effect<void> = Effect.void
) {
    const { connections } = provide(connectModule, { ...options, ...installationInputs });
    const graph = decodeGraph(encodeGraph(build(connections)));
    const requests: unknown[] = [];
    const loggedOut: string[] = [];
    const host = yield* testHost(
        network((request) =>
            Effect.gen(function* () {
                const path = new URL(request.url).pathname;
                if (path === "/key")
                    return Response.json({ sub: "remote-account", expires: tick(300000).toString() });
                if (path === "/session") return Response.json({ sub: "remote-account" });
                if (path === "/logout") {
                    loggedOut.push(request.headers.get("authorization")!.slice(7));
                    return new Response();
                }
                if (path === "/me") return Response.json({ sub: "shared-provider-account" });
                expect(path).toBe("/token");
                const args = new URLSearchParams(yield* Effect.promise(() => request.text()));
                const type = args.get("grant_type");
                const grant =
                    type === "client_credentials"
                        ? "client"
                        : type === "refresh_token"
                          ? "refresh"
                          : "exchange";
                requests.push({ user: yield* CurrentUser, grant });
                if (grant === "refresh") {
                    expect(args.get("refresh_token")).toBe("sensitive-rotation");
                    yield* beforeRefresh;
                    if (lostReply) return Response.json({ error: "server_error" }, { status: 503 });
                }
                return tokenReply("sensitive-access", grant !== "client");
            })
        )
    );
    yield* host.deploy("crm", graph, install);
    const binding = yield* host.bind("crm", connections.ontology);
    const admin = (yield* binding.get(caller)).backend;
    const session = Effect.fnUntraced(function* (id: string) {
        return (yield* binding.get({ user: id })).backend;
    });
    return { host, graph, binding, admin, requests, session, loggedOut };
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
                expect(
                    (yield* readObjects(alice, objectSubset("OAuthApplication"))).rows.map((r) => r.key)
                ).toEqual(["personal"]);
                expect(yield* Effect.isFailure(alice.applyAction(connect))).toBe(true);
                yield* admin.applyAction(connect);
                expect(requests).toEqual([{ user: serviceUser, grant: "client" }]);
                expect((yield* readObjects(alice, objectSubset("OAuthConnection"))).rows).toEqual([]);
                const list = readObjects(admin, objectSubset("OAuthConnection"));
                const first = (yield* list).rows[0]!.value;
                expect(first).toMatchObject({ owner: serviceUser, renewAt: tick(9000) });
                expect(first).not.toHaveProperty("accessToken");
                yield* TestClock.adjust(8999);
                expect(requests).toHaveLength(1);
                yield* TestClock.adjust(1);
                expect(yield* renewal(yield* binding.get({ user: serviceUser }))).toMatchObject([
                    { status: "completed", action: "renewConnection", requestedBy: serviceUser },
                ]);
                expect(requests).toEqual([
                    { user: serviceUser, grant: "client" },
                    { user: serviceUser, grant: "client" },
                ]);
                const activity = yield* (yield* binding.get({ user: serviceUser })).openExport(
                    workflowOntology
                );
                const log = yield* readObjects(activity.backend, objectSubset("WorkflowRun"));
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
    test(
        name,
        () =>
            Effect.runPromise(
                Effect.scoped(work).pipe(
                    Effect.provide(Platform.layer(MemoryRuntime.layer)),
                    Effect.provide(TestClock.layer())
                )
            ),
        // The clock is virtual, but deployment and encrypted storage still do real work.
        15_000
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
        expect((yield* readObjects(bob, list)).rows.map((r) => r.value.owner)).toEqual(["bob"]);
        expect((yield* readObjects(alice, list)).rows.map((r) => r.value.owner)).toEqual(["alice"]);
        expect((yield* readObjects(admin, list)).rows).toHaveLength(2);
        expect(
            yield* Effect.isFailure(bob.applyAction(begin("foreign", oauth.redirectUrl, connectionId)))
        ).toBe(true);
        const forget = { id: "remove", name: "forgetConnection", parameters: { connectionId } };
        expect(yield* Effect.isFailure(bob.applyAction(forget))).toBe(true);
        expect((yield* readObjects(admin, list)).rows).toHaveLength(2);
        yield* alice.applyAction(forget);
        expect((yield* readObjects(alice, list)).rows).toHaveLength(0);
        yield* TestClock.adjust(9000);
        // Hold the network response past the alarm. The owner can still
        // serve reads while the provider is busy and has not rotated yet.
        yield* Deferred.await(requested);
        expect((yield* readObjects(bob, list)).rows[0]?.value.renewAt).toEqual(tick(9000));
        yield* Deferred.succeed(reply, undefined);
        expect(yield* renewal(yield* binding.get({ user: serviceUser }))).toMatchObject([
            { status: "completed", action: "renewConnection", requestedBy: serviceUser },
        ]);
        expect((yield* readObjects(admin, list)).rows.map((row) => row.value)).toMatchObject([
            { owner: "bob", renewAt: tick(18_000) },
        ]);
        expect(requests).toEqual([
            { user: serviceUser, grant: "exchange" },
            { user: serviceUser, grant: "exchange" },
            { user: serviceUser, grant: "refresh" },
        ]);
        const rows = (yield* readObjects(bob, list)).rows;
        expect(rows[0]!.value.owner).toBe("bob");
        expect(rows[0]!.value.renewAt).toEqual(tick(18000));
        expect(JSON.stringify(rows)).not.toContain("sensitive");
    })
);
test("an install cannot carry a client secret even from an untyped caller", () => {
    const unsafe = { ...oauth, clientSecret: "bad" };
    expect(() =>
        provide(connectModule, { ...options, ...installationInputs, applications: [unsafe] })
    ).toThrow(/Invalid module input/);
});

const people = implementOntology(
    s.ontology({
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
                        where: or(eq(field("a", "id"), user()), eq(user(), literal("admin"))),
                        select: [selectField("id", field("a", "id"))],
                    }),
                ],
            },
            actions: [
                { actionType: "signup", check: literal(true) },
                { actionType: "closeAccount", check: eq(user(), literal("admin")) },
            ],
        },
    })
);
for (const remove of [true, false])
    testHosted(
        "a directory and Connect share an authority and check the installer on wake " +
            (remove ? "after removal" : "while active"),
        Effect.gen(function* () {
            const { connections } = provide(connectModule, { ...options, ...installationInputs });
            const workspace = owned(compose({ id: "workspace", imports: { people, connections } }));
            let calls = 0;
            const host = yield* testHost(
                network((request) =>
                    Effect.sync(() =>
                        new URL(request.url).pathname === "/me"
                            ? Response.json({ sub: "crm" })
                            : tokenReply("token-" + ++calls)
                    )
                )
            );
            const { objects: _managed, ...bootstrap } = workspace;
            yield* host.deploy("workspace", build(bootstrap), install);
            const binding = yield* host.bind("workspace", workspace.ontology);
            const signup = yield* binding.get({});
            for (const id of ["admin", serviceUser])
                yield* signup.backend.applyAction({ id, name: "signup", parameters: { id } });
            yield* host.deploy("workspace", build(workspace), install);
            const anonymous = yield* binding.get({});
            expect(
                yield* Effect.result(readObjects(anonymous.backend, objectSubset("OAuthApplication")))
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
                    parameters: { account: serviceUser },
                });
                expect(yield* Effect.isFailure(binding.get({ user: serviceUser }))).toBe(true);
            }
            yield* TestClock.adjust(10000);
            if (!remove)
                expect(yield* renewal(yield* binding.get({ user: serviceUser }))).toMatchObject([
                    { status: "completed" },
                ]);
            expect(calls).toBe(remove ? 1 : 2);
        })
    );

testHosted(
    "an unconfirmed rotation stops the workflow without replaying a single-use secret",
    Effect.gen(function* () {
        const { alice, begin, complete, requests, binding } = yield* setup(true);
        yield* alice.applyAction(complete(yield* alice.applyAction(begin("login"))));
        yield* TestClock.adjust(9000);
        const admin = yield* binding.get({ user: serviceUser });
        const activity = yield* admin.openExport(workflowOntology);
        const log = readObjects(activity.backend, objectSubset("WorkflowRun"));
        expect(yield* renewal(yield* binding.get({ user: serviceUser }))).toMatchObject([
            { status: "uncertain", attempts: 1, requestedBy: serviceUser, action: "renewConnection" },
        ]);
        yield* TestClock.adjust(2 * 60_000);
        expect(requests).toEqual([
            { user: serviceUser, grant: "exchange" },
            { user: serviceUser, grant: "refresh" },
        ]);
        expect(JSON.stringify(yield* log)).not.toContain("sensitive");
    })
);
testHosted(
    "keys and external sessions stay private, reject account takeover and use ordinary receipts on detach",
    Effect.gen(function* () {
        const { alice, bob, loggedOut, binding } = yield* setup();
        const login = (apiKey: unknown) => ({
            id: "connect",
            name: "connectApiKey",
            parameters: { serviceInstanceId: service.id, apiKey },
        });
        const seal = (backend: typeof alice, value: string) =>
            backend.encrypted!.encrypt!({ actionType: "connectApiKey", parameter: "apiKey", value });
        const sealed = yield* seal(alice, "sensitive-alice");
        expect(yield* Effect.isFailure(alice.applyAction(login("plaintext")))).toBe(true);
        expect(yield* Effect.isFailure(bob.applyAction(login(sealed)))).toBe(true);
        expect(yield* Effect.isFailure(alice.encrypted!.decrypt(sealed))).toBe(true);
        const a = yield* alice.applyAction(login(sealed));
        const b = yield* bob.applyAction(login(yield* seal(bob, "sensitive-bob")));
        expect(a.result).not.toEqual(b.result);
        const keys = readObjects(alice, objectSubset("ApiKeyConnection"));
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
            parameters: {
                serviceInstanceId: service.id,
                sessionId: yield* alice.encrypted!.encrypt!({
                    actionType: "attachExternalSession",
                    parameter: "sessionId",
                    value: "sensitive-session",
                }),
            },
        };
        expect(
            yield* Effect.isFailure(
                alice.applyAction({ ...attach, parameters: { ...attach.parameters, sessionId: sealed } })
            )
        ).toBe(true);
        const session = yield* alice.applyAction(attach);
        const sameCredential = yield* bob.encrypted!.encrypt!({
            actionType: "attachExternalSession",
            parameter: "sessionId",
            value: "sensitive-session",
        });
        expect(
            yield* Effect.isFailure(
                bob.applyAction({
                    ...attach,
                    parameters: { ...attach.parameters, sessionId: sameCredential },
                })
            )
        ).toBe(true);
        const list = yield* readObjects(alice, objectSubset("ExternalSessionConnection"));
        const issuer = (yield* binding.get({ user: serviceUser })).backend;
        const privateRows = readObjects(issuer, objectSubset("ExternalSessionConnection"));
        const saved = (yield* privateRows).rows[0]!.value;
        expect(JSON.stringify(saved)).not.toContain("sensitive-session");
        expect(saved).not.toHaveProperty("sessionId");
        expect(saved).not.toHaveProperty("credential");
        expect(JSON.stringify({ list, session, key })).not.toContain("sensitive");
        const close = {
            id: "logout",
            name: "disconnectExternalSession",
            parameters: session.result as { connectionId: string },
        };
        yield* alice.applyAction(close);
        expect((yield* privateRows).rows[0]?.value.credential).toBeUndefined();
        yield* alice.applyAction(close);
        expect(loggedOut).toEqual(["sensitive-session"]);
        yield* TestClock.adjust(600_000);
        yield* TestClock.adjust(0);
        expect((yield* keys).rows[0]!.value.status).toBe("needs-auth");
    })
);

test("a release rejects unconfigured protocols, bad origins and embedded secrets", () => {
    for (const target of [
        service,
        { ...config, instanceUrl: "http://crm.example.test" },
        { ...config, clientSecret: "unsafe" },
    ]) {
        expect(() =>
            provide(connectModule, {
                ...options,
                egress: {
                    crm: { objectType: "ApiKeyConnection", serviceInstance: target.id },
                },
                ...installationInputs,
                instances: [target],
            })
        ).toThrow();
    }
});
const crm = { serviceInstance: service.id, objectType: "ApiKeyConnection" } as const;
test("a slot has a single destination, including after combination and release encoding", () => {
    expect(() =>
        provide(connectModule, {
            ...options,
            egress: { crm: { ...crm, serviceInstance: "unknown" } },
            ...installationInputs,
        })
    ).toThrow(/Unknown service instance/);
    const mutable = { ...crm, pathPrefix: "/api" };
    const { connections } = provide(connectModule, {
        ...options,
        egress: { crm: mutable },
        ...installationInputs,
    });
    mutable.pathPrefix = "/";
    const graph = decodeGraph(encodeGraph(build(connections)));
    expect(graph.nodes[graph.root]!.egress?.crm).toMatchObject({ pathPrefix: "/api", methods: ["GET"] });
    const another = implementOntology(
        s.ontology({
            id: "another",
            objectTypes: {
                Office: s.objectType({
                    primaryKey: "id",
                    properties: { id: s.string(), other: s.egressReference("crm") },
                }),
            },
        })
    );
    expect(() => owned(compose({ id: "directory", imports: { connections, another } }))).toThrow(
        /Ambiguous component egress/
    );
});
const approved = Schema.decodeUnknownSync(
    Schema.NonEmptyArray(Schema.Struct({ access: Schema.Struct({ crm: SourcedEgressReference }) }))
);
const oauthAccess = Effect.fnUntraced(function* (view: BoundOntology) {
    const { rows } = yield* queryData(
        view.backend,
        objectDocument(objectSubset("OAuthConnection"), ["access"])
    );
    return approved(rows)[0].access.crm;
});
const accessDeployment = Effect.fnUntraced(function* () {
    const { connections } = provide(connectModule, {
        ...options,
        useShared: eq(user(), literal("bob")),
        egress: { crm: { ...crm, pathPrefix: "/api", methods: ["GET"] } },
        ...installationInputs,
    });
    const assembly = owned(
        compose({
            id: "directory",
            imports: {
                connections,
                info: implementOntology(
                    s.ontology({
                        id: "info",
                        objectTypes: {
                            Office: s.objectType({ primaryKey: "id", properties: { id: s.string() } }),
                        },
                    })
                ),
            },
        })
    );
    const calls: { url: string; key: string }[] = [];
    const host = yield* testHost(
        network((request) =>
            Effect.sync(() => {
                if (new URL(request.url).pathname === "/key") return Response.json({ sub: "remote-account" });
                calls.push({ url: request.url, key: request.headers.get("authorization")!.slice(7) });
                return new Response("OK");
            })
        )
    );
    yield* host.deploy("saved", decodeGraph(encodeGraph(build(assembly))), install);
    const binding = yield* host.bind("saved", assembly.ontology);
    const admin = yield* binding.get(caller);
    const alice = yield* binding.get({ user: "alice" });
    const bob = yield* binding.get({ user: "bob" });
    const login = {
        id: "login",
        name: "connectApiKey",
        parameters: {
            serviceInstanceId: service.id,
            apiKey: yield* alice.backend.encrypted!.encrypt!({
                actionType: "connectApiKey",
                parameter: "apiKey",
                value: "sensitive-key",
            }),
        },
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
    const rows = queryData(alice.backend, document);
    return { admin, alice, bob, connection, rows, calls, approve, login, document, binding };
});
testHosted(
    "reapproving the same account leaves a revoked handle and its open client unusable",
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
        const granted = yield* rows;
        expect(JSON.stringify(granted)).not.toContain("sensitive");
        const [result] = approved(granted.rows);
        expect(result.access).toMatchObject({ crm: forged });
        const { crm } = result.access;
        expect(yield* Effect.isFailure(alice.egress!.open(forged))).toBe(true);
        expect(yield* Effect.isFailure(alice.egress!.open({ ...crm, grant: crypto.randomUUID() }))).toBe(
            true
        );
        yield* admin.backend.applyAction(approve("grant"));
        expect(approved((yield* rows).rows)[0].access.crm).toEqual(crm);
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
        yield* admin.backend.applyAction(approve("reapprove"));
        const fresh = approved((yield* rows).rows)[0].access.crm;
        expect(fresh.source).toEqual(crm.source);
        expect(fresh.grant).not.toBe(crm.grant);
        expect(yield* Effect.isFailure(client.fetch("/api/info"))).toBe(true);
        expect(yield* Effect.isFailure(alice.egress!.open(crm))).toBe(true);
        expect(calls).toEqual([{ url: service.instanceUrl + "/api/info", key: "sensitive-key" }]);
        const next = yield* alice.egress!.open(fresh);
        expect((yield* next.fetch("/api/info")).status).toBe(200);
        expect(calls).toHaveLength(2);
    })
);

testHosted(
    "a hosted HTTP request can renew its own token but a new login must be approved again",
    Effect.gen(function* () {
        const egress = { crm: { ...crm, objectType: "OAuthConnection" } } as const;
        const { connections } = provide(connectModule, { ...options, egress, ...installationInputs });
        const graph = build(connections);
        const calls: string[] = [];
        let issued = 0;
        const host = yield* testHost(
            network((request) =>
                Effect.sync(() => {
                    const path = new URL(request.url).pathname;
                    if (path === "/token") return tokenReply("token-" + ++issued);
                    if (path === "/me") return Response.json({ sub: "provider" });
                    const key = request.headers.get("authorization")!.slice(7);
                    if (key === "token-1") return new Response(null, { status: 401 });
                    calls.push(key);
                    return new Response("accepted");
                })
            )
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
        const handle = yield* oauthAccess(admin);
        const client = yield* admin.egress!.open(handle);
        expect((yield* client.fetch("/api/me")).status).toBe(200);
        // Renewal under the saved grant survives, even though it rotates the token.
        expect(issued).toBe(2);
        expect(yield* oauthAccess(admin)).toEqual(handle);
        expect(calls).toEqual(["token-2"]);
        yield* TestClock.adjust(8999);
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
        yield* admin.backend.applyAction({
            id: "reapprove",
            name: "setOAuthAccess",
            parameters: { connection: connectionId, allow: ["crm"] },
        });
        const fresh = yield* oauthAccess(admin);
        expect(fresh.grant).not.toBe(handle.grant);
        expect(yield* Effect.isFailure(client.fetch("/api/me"))).toBe(true);
        expect(yield* Effect.isFailure(admin.egress!.open(handle))).toBe(true);
        yield* (yield* admin.egress!.open(fresh)).fetch("/api/me");
        expect(calls).toEqual(["token-2", "token-3"]);
    })
);

testHosted(
    "a late 401 cannot start a token exchange under a replacement approval",
    Effect.gen(function* () {
        const egress = { crm: { ...crm, objectType: "OAuthConnection" } } as const;
        const { connections } = provide(connectModule, { ...options, egress, ...installationInputs });
        const requested = yield* Deferred.make<void>();
        const reply = yield* Deferred.make<void>();
        let issued = 0;
        const host = yield* testHost(
            network((request) =>
                Effect.gen(function* () {
                    const path = new URL(request.url).pathname;
                    if (path === "/token") return tokenReply("token-" + ++issued);
                    if (path === "/me") return Response.json({ sub: "provider" });
                    if (path === "/api/slow") {
                        yield* Deferred.succeed(requested, undefined);
                        yield* Deferred.await(reply);
                        return new Response(null, { status: 401 });
                    }
                    return new Response("accepted");
                })
            )
        );
        yield* host.deploy("crm", build(connections), install);
        const admin = yield* (yield* host.bind("crm", connections.ontology)).get(caller);
        const login = yield* admin.backend.applyAction({
            name: "connectClientCredentials",
            id: "login",
            parameters: { applicationId: robot.id },
        });
        const { connectionId } = login.result as { connectionId: string };
        const allow = (id: string) =>
            admin.backend.applyAction({
                id,
                name: "setOAuthAccess",
                parameters: { connection: connectionId, allow: ["crm"] },
            });
        yield* allow("first");
        const old = yield* admin.egress!.open(yield* oauthAccess(admin));
        const pending = yield* old.fetch("/api/slow").pipe(Effect.isFailure, Effect.forkScoped);
        yield* Deferred.await(requested);
        yield* allow("replace");
        const fresh = yield* admin.egress!.open(yield* oauthAccess(admin));
        expect((yield* fresh.fetch("/api/me")).status).toBe(200);
        yield* Deferred.succeed(reply, undefined);
        expect(yield* Fiber.join(pending)).toBe(true);
        expect(issued).toBe(1);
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
                parameters: {
                    ...login.parameters,
                    apiKey: yield* alice.backend.encrypted!.encrypt!({
                        actionType: "connectApiKey",
                        parameter: "apiKey",
                        value: "replacement-key",
                    }),
                },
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

testHosted(
    "a form can use an approved machine login without gaining access to personal accounts or secrets",
    Effect.gen(function* () {
        const { connections } = provide(connectModule, {
            ...options,
            useShared: eq(user(), literal("forms")),
            egress: {
                crm: {
                    objectType: "OAuthConnection",
                    serviceInstance: service.id,
                    pathPrefix: "/api",
                    methods: ["GET", "POST"],
                },
            },
            ...installationInputs,
            instances: [{ ...config, oauth: { ...config.oauth, authentication: "client_secret_post" } }],
        });
        const calls: string[] = [];
        const host = yield* testHost(
            network((request) =>
                Effect.gen(function* () {
                    const path = new URL(request.url).pathname;
                    if (path === "/token") {
                        const args = new URLSearchParams(yield* Effect.promise(() => request.text()));
                        expect(args.get("client_secret")).toBe("only-in-vault");
                        return tokenReply(
                            args.get("grant_type") === "client_credentials"
                                ? "machine-token"
                                : "personal-token"
                        );
                    }
                    if (path === "/me") return Response.json({ sub: "remote-user" });
                    calls.push(request.headers.get("authorization") ?? "");
                    return Response.json({ ok: true });
                })
            )
        );
        const graph = encodeGraph(build(connections));
        yield* host.deploy("teams", decodeGraph(graph), install);
        expect(/only-in-vault|machine-token|personal-token/.test(graph)).toBe(false);
        const binding = yield* host.bind("teams", connections.ontology);
        const admin = (yield* binding.get(caller)).backend;
        const forms = yield* binding.get({ user: "forms" });
        const person = yield* binding.get({ user: "alice" });
        const input = {
            actionType: "configureOAuthSecret",
            parameter: "clientSecret",
            value: "only-in-vault",
        };
        expect(yield* Effect.isFailure(forms.backend.encrypted!.encrypt!(input))).toBe(true);
        const clientSecret = yield* admin.encrypted!.encrypt!(input);
        const secret = (applicationId: string) => ({
            name: "configureOAuthSecret",
            id: "secret-" + applicationId,
            parameters: { applicationId, clientSecret },
        });
        expect(yield* Effect.isFailure(forms.backend.applyAction(secret(robot.id)))).toBe(true);
        for (const app of [robot, oauth]) yield* admin.applyAction(secret(app.id));
        const link = yield* admin.applyAction({
            name: "connectClientCredentials",
            id: "link",
            parameters: { applicationId: robot.id },
        });
        const id = (link.result as { connectionId: string }).connectionId;
        const privateLogin = yield* person.backend.applyAction({
            name: "beginAuthorization",
            id: "start",
            parameters: { applicationId: oauth.id, redirectUrl: oauth.redirectUrl },
        });
        const completed = yield* person.backend.applyAction({
            name: "completeAuthorization",
            id: "finish",
            parameters: {
                callbackUrl:
                    oauth.redirectUrl + "?code=example&state=" + (privateLogin.result as { id: string }).id,
            },
        });
        const personalId = (completed.result as { connectionId: string }).connectionId;
        const pending = yield* readObjects(forms.backend, objectSubset("OAuthConnection"));
        expect(pending.rows[0]?.value.access).toBeUndefined();
        const manage = (connection: string, allow: string[]) =>
            admin.applyAction({
                name: "setOAuthAccess",
                id: connection + ":" + allow.join(),
                parameters: { connection, allow },
            });
        yield* manage(id, ["crm"]);
        yield* manage(personalId, ["crm"]);
        const rows = yield* readObjects(forms.backend, objectSubset("OAuthConnection"));
        expect(rows.rows.map((row) => row.key)).toEqual([id]);
        expect(rows.rows[0]!.value.owner).toEqual(serviceUser);
        expect(
            JSON.stringify({ link, rows, apps: yield* readObjects(admin, objectSubset("OAuthApplication")) })
        ).not.toMatch(/only-in-vault|machine-token|personal-token|ciphertext/);
        expect(
            yield* Effect.isFailure(
                forms.backend.applyAction({
                    name: "handleEgress",
                    id: "attack",
                    parameters: {},
                })
            )
        ).toBe(true);
        const machine = yield* oauthAccess(forms);
        const own = yield* oauthAccess(person);
        expect(own.source.primaryKey).toBe(personalId);
        expect(yield* Effect.isFailure(person.egress!.open(machine))).toBe(true);
        expect(yield* Effect.isFailure(forms.egress!.open(own))).toBe(true);
        const client = yield* forms.egress!.open(machine);
        expect(yield* Effect.isFailure(client.fetch("/token"))).toBe(true);
        yield* client.fetch("/api/intake", { method: "POST", body: "{}" });
        const personal = yield* person.egress!.open(own);
        yield* personal.fetch("/api/profile");
        yield* manage(id, []);
        expect(yield* Effect.isFailure(client.fetch("/api/intake"))).toBe(true);
        expect(calls).toEqual(["Bearer machine-token", "Bearer personal-token"]);
    })
);

testHosted(
    "shared keys require an administrator and fresh approval, even for an existing personal account",
    Effect.gen(function* () {
        const { admin, alice, bob, connection, approve, calls, login, document, binding } =
            yield* accessDeployment();
        const asShared = { ...login, parameters: { ...login.parameters, shared: true } };
        expect(yield* Effect.isFailure(alice.backend.applyAction(asShared))).toBe(true);
        yield* admin.backend.applyAction(approve("personal"));
        expect((yield* queryData(bob.backend, document)).rows).toEqual([]);
        const provision = Effect.fnUntraced(function* (who: BoundOntology, key: string, shared?: boolean) {
            const apiKey = yield* who.backend.encrypted!.encrypt!({
                actionType: "connectApiKey",
                parameter: "apiKey",
                value: key,
            });
            const receipt = yield* who.backend.applyAction({
                ...login,
                id: crypto.randomUUID(),
                parameters: { ...login.parameters, apiKey, shared },
            });
            return (receipt.result as { connectionId: string }).connectionId;
        });
        // The service account itself can still have a private login.
        const bot = yield* binding.get({ user: serviceUser });
        const personal = yield* provision(bot, "bot-only");
        const shared = yield* provision(admin, "organization-key", true);
        expect(new Set([connection, personal, shared]).size).toBe(3);
        const allow = (id: string, enabled = true) =>
            admin.backend.applyAction({
                name: "setApiKeyAccess",
                id: crypto.randomUUID(),
                parameters: { connection: id, allow: enabled ? ["crm"] : [] },
            });
        yield* allow(personal);
        const pending = yield* readObjects(bob.backend, objectSubset("ApiKeyConnection"));
        expect(pending.rows[0]?.value.access).toBeUndefined();
        yield* allow(shared);
        const { rows } = yield* queryData(bob.backend, document);
        expect(rows).toHaveLength(1);
        const handle = approved(rows)[0].access.crm;
        expect(handle.source).toEqual({
            objectType: "ApiKeyConnection",
            primaryKey: shared,
            property: "access",
        });
        expect(JSON.stringify(rows)).not.toMatch(/organization-key|ciphertext|bot-only/);
        expect(yield* Effect.isFailure(alice.egress!.open(handle))).toBe(true);
        expect(
            yield* Effect.isFailure(
                bob.backend.applyAction({
                    name: "forgetApiKey",
                    id: "steal",
                    parameters: { connectionId: shared },
                })
            )
        ).toBe(true);
        const client = yield* bob.egress!.open(handle);
        yield* client.fetch("/api/info");
        expect(calls.map((c) => c.key)).toEqual(["organization-key"]);
        expect(yield* provision(admin, "new-organization-key", true)).toBe(shared);
        expect(yield* Effect.isFailure(client.fetch("/api/info"))).toBe(true);
        yield* allow(shared);
        const fresh = approved((yield* queryData(bob.backend, document)).rows)[0].access.crm;
        expect(yield* Effect.isFailure(bob.egress!.open(handle))).toBe(true);
        expect(yield* Effect.isFailure(client.fetch("/api/info"))).toBe(true);
        yield* (yield* bob.egress!.open(fresh)).fetch("/api/info");
        yield* allow(shared, false);
        expect(yield* Effect.isFailure(bob.egress!.open(fresh))).toBe(true);
        expect(calls.map((c) => c.key)).toEqual(["organization-key", "new-organization-key"]);
    })
);
