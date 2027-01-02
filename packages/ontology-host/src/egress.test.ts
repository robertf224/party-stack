import { it } from "@effect/vitest";
import {
    objectExecutor,
    queryData,
    type OntologyBackendService,
    makeOntologyBackend,
} from "@party-stack/ontology-backend";
import { egressAuthority } from "@party-stack/ontology-spec";
import {
    implementOntology as makeImplementation,
    owned,
    pooled,
    adapter,
    cachedProxy,
    compose,
    provide,
    requirements,
    parentObject,
    type OntologyReference,
    type HttpForward,
    egress as destination,
    schema as s,
    type EgressClient,
    type EgressReference,
} from "@party-stack/ontology-spec";
import { deriveEgress, createOntology, deleteObject, updateObject } from "@party-stack/ontology-spec/program";
import { queryBuilder } from "@party-stack/ontology-spec/query";
import { user, eq, field, literal, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import {
    build,
    buildModule,
    guestEgress,
    decodeGraph,
    encodeGraph,
    lockfile,
    verifyGraph,
} from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform, type PlatformEgress } from "@party-stack/runtime";
import { Effect, Scope, Layer } from "effect";
import { expect } from "vite-plus/test";
import { authenticatedHost, session } from "./installation.fixture.js";
import { adapterProvider, functionProvider } from "./index.js";
import { makeHost, makeDeployments, type Host, type HostOptions } from "./index.js";

const properties = { id: s.string(), egress: s.egressReference("saved") };
const all = {
    from: { source: { objectType: "Connection" }, binding: "c" },
    select: ["id", "egress"].map((k) => selectField(k, field("c", k))),
};
const fn = s.functionSignature({ parameters: {}, returnType: s.string() });
const app = s.ontology({
    id: "app",
    user: s.string(),
    objectTypes: { Connection: s.objectType({ primaryKey: "id", properties }) },
    actionTypes: ({ createObject, objectReference }) => ({
        add: s.actionType({
            parameters: { id: s.string() },
            program: (args) => [createObject("Connection", { ...args, egress: deriveEgress("saved") })],
        }),
        remove: s.actionType({
            parameters: { id: objectReference("Connection") },
            program: ({ id }) => [deleteObject(id)],
        }),
    }),
    functions: { direct: fn, viaRecord: fn },
    policy: {
        objects: { select: [sub("visible", { ...all, where: eq(user(), literal("alice")) })] },
        actions: ["add", "remove"].map((actionType) => ({ actionType, check: literal(true) })),
        functions: [
            { function: "direct", check: literal(true) },
            { function: "viaRecord", check: literal(true), additionalObjects: { select: [sub("all", all)] } },
        ],
    },
});
const read = queryBuilder<typeof app.Type>().from({ c: "Connection" });
const source = { objectType: "Connection", property: "egress" };
const clockImport = { api: destination("https://time.example") };
const module = provide(
    makeImplementation(app, {
        functions: {
            direct: { imports: { api: s.egressReference() }, run: { javascript: "direct" } },
            viaRecord: { javascript: "viaRecord" },
        },
    }),
    { api: clockImport.api }
);
const bounds = { pathPrefix: "/api", methods: ["GET", "POST"] } as const;
const provideEgress = { saved: egressAuthority("https://api.example", bounds) };
const graph = build(provide(module, provideEgress));
const deployment = decodeGraph(encodeGraph(graph));
const create = { name: "add", id: "new", parameters: { id: "one" } };
const environment = Platform.layer(MemoryRuntime.layer);

it("stores requirements in releases, restricts each binding and locks the public egress choices", () => {
    const pooledGraph = build(provide(owned(module, { storage: pooled() }), provideEgress));
    expect(pooledGraph.nodes[pooledGraph.root]!.implementation).toMatchObject({
        kind: "owned",
        storage: "pooled",
    });
    expect(requirements(module)).toEqual([["saved"]]);
    // The portable implementation does not include a deployment target.
    const { bindings, ...portable } = module;
    expect(bindings).toEqual(clockImport);
    const standalone = buildModule(portable);
    expect(requirements(standalone)).toEqual([["api"], ["saved"]]);
    const pending = makeImplementation({ release: standalone });
    expect(build(provide(pending, { ...clockImport, ...provideEgress })).id).toBe(graph.id);
    expect(requirements(provide(module, provideEgress))).toEqual([]);
    expect(() => build(provide(pending, clockImport))).toThrow(/saved/);
    expect(() => provide(pending, { api: module })).toThrow(/binding kind/);
    // @ts-expect-error Bound grants cannot be replaced.
    expect(() => provide(module, clockImport)).toThrow();
    expect(() =>
        build(
            provide(
                makeImplementation(app, {
                    functions: {
                        direct: { imports: { saved: s.egressReference() }, run: { javascript: "direct" } },
                        viaRecord: { javascript: "viaRecord" },
                    },
                }),
                { saved: provideEgress.saved }
            )
        )
    ).toThrow(/already declares/);
    for (const pathPrefix of ["//host", "/api/../private", "/api%2fprivate", "relative", "/api?key=example"])
        expect(() => destination("https://time.example", { pathPrefix })).toThrow();
    expect(() => destination("https://time.example", { methods: [] })).toThrow();
    expect(() =>
        buildModule({
            ...portable,
            functions: {
                ...portable.functions,
                unknown: { javascript: "extra", imports: { clock: s.egressReference().ir } },
            },
        })
    ).toThrow(/unknown function/i);
    expect(() =>
        buildModule({
            ...portable,
            functions: {
                ...portable.functions,
                direct: { javascript: "direct", imports: { " api": s.egressReference().ir } },
            },
        })
    ).toThrow(/invalid/i);
    const legacy = structuredClone(graph);
    Object.assign(legacy.nodes[graph.root]!.egress!.saved!, { reference: true });
    expect(() => verifyGraph(legacy)).toThrow(/policy/);
    const pinned = lockfile(graph);
    expect(pinned.packages[graph.root]?.egress?.saved).toEqual({
        ...destination(provideEgress.saved.origin, provideEgress.saved),
        reference: "policy",
    });
    expect(() =>
        build(provide(module, { ...provideEgress, saved: egressAuthority("https://api.example") }), {
            lock: pinned,
        })
    ).toThrow();
});

const fixture = () => {
    const calls: { request: Request }[] = [];
    let leaked: EgressClient | undefined;
    let copied = false;
    const handlers = provide(
        makeImplementation(app, {
            functions: {
                direct: {
                    imports: { api: s.egressReference() },
                    run: async (_, { open, egress, env }) => {
                        if (false) {
                            // @ts-expect-error A row grant never appears in env.
                            void env.saved;
                            // @ts-expect-error An egress grant cannot be opened as an ontology.
                            await open(env.api);
                        }
                        try {
                            await egress.open({ ...env.api });
                        } catch {
                            copied = true;
                        }
                        leaked = await egress.open(env.api);
                        return (await leaked.fetch("/now")).text();
                    },
                },
                viaRecord: (_, { effect, env }) =>
                    Effect.gen(function* () {
                        // @ts-expect-error The other function owns the fixed grant.
                        if (env.api !== undefined) throw new Error("Unexpected fixed capability.");
                        const [row] = yield* effect.query(read);
                        if (!row) return "no row";
                        const remote = yield* effect.egress.open(row.egress);
                        const res = yield* remote.fetch("/api/info?name=Ann%20A");
                        return yield* Effect.promise(() => res.text());
                    }),
            },
        }),
        { api: clockImport.api }
    );
    const fetch = (request: Request) =>
        Effect.sync(() => {
            calls.push({ request });
            if (request.url.endsWith("/redirect")) return Response.redirect("https://different.example/");
            if (request.url.endsWith("/defect")) throw new Error("PRIVATE_TRANSPORT_DATA");
            return new Response(new URL(request.url).origin === "https://api.example" ? "saved" : "fixed", {
                headers: { "set-cookie": "private", "content-type": "text/plain", "x-private": "test" },
            });
        });
    const network: PlatformEgress = {
        allow: ["https://time.example", egressAuthority("https://api.example", { methods: bounds.methods })],
        version: "1",
        fetch,
    };
    const options = {
        loadJavaScript: () =>
            Effect.succeed({ ...handlers.functions, direct: handlers.functions.direct.run }),
    };
    const host = (extra: HostOptions = {}, net: PlatformEgress = network) =>
        makeHost({ ...options, ...extra }).pipe(
            Effect.updateService(Platform, (p) => ({ ...p, egress: net }))
        );
    return { calls, options, network, host, leaked: () => leaked!, copied: () => copied };
};

it.live("fixed and row handles use one scoped function API. Extra read permission never grants HTTP", () =>
    Effect.gen(function* () {
        const f = fixture();
        const host = yield* f.host();
        const plan = yield* host.plan("docs", deployment);
        expect(f.calls).toHaveLength(0);
        expect(plan.nodes[0]?.functions?.direct?.imports).toEqual({
            api: expect.objectContaining({ kind: "egressReference" }),
        });
        expect(plan.nodes[0]?.functions?.viaRecord?.imports).toBeUndefined();
        expect(plan.egress).toBe("1");
        expect(plan.nodes[0]?.egress).toMatchObject({
            api: { origin: "https://time.example" },
            saved: { origin: "https://api.example", reference: "policy", issuedBy: ["add"] },
        });
        yield* host.deploy(plan);
        const bound = yield* host.bind("docs", app);
        const alice = yield* bound.get({ user: "alice" });
        expect(alice.ir.actionTypes.find((a) => a.name === "add")?.prediction).toBeUndefined();
        yield* alice.backend.applyAction(create);
        expect(yield* alice.backend.executeFunction("direct", {})).toBe("fixed");
        expect(f.copied()).toBe(true);
        expect(f.calls[0]!.request.signal.aborted).toBe(true);
        yield* Effect.promise(() => expect(f.leaked().fetch("/now")).rejects.toBeDefined());
        expect(yield* alice.backend.executeFunction("viaRecord", {})).toBe("saved");
        const guest = yield* bound.get({ user: "guest" });
        expect(yield* Effect.isFailure(guest.backend.executeFunction("viaRecord", {}))).toBe(true);
        expect(f.calls.map((c) => c.request.url)).toEqual([
            "https://time.example/now",
            "https://api.example/api/info?name=Ann%20A",
        ]);
        expect(f.calls[1]!.request.credentials).toBe("omit");
    }).pipe(Effect.scoped, Effect.provide(environment))
);

it.live("a policy grants and revokes code access while the connection stays visible", () =>
    Effect.gen(function* () {
        const f = fixture();
        const authority = s.ontology({
            id: "accounts",
            user: s.string(),
            objectTypes: {
                Connection: s.objectType({
                    primaryKey: "id",
                    properties: { ...properties, allowCodeAccess: s.boolean() },
                }),
            },
            actionTypes: ({ createObject, objectReference }) => ({
                add: s.actionType({
                    parameters: { id: s.string() },
                    program: (args) => [
                        createObject("Connection", {
                            ...args,
                            egress: deriveEgress("saved"),
                            allowCodeAccess: false,
                        }),
                    ],
                }),
                approve: s.actionType({
                    parameters: { id: objectReference("Connection"), allowed: s.boolean() },
                    program: ({ id, allowed }) => [updateObject(id, { allowCodeAccess: allowed })],
                }),
            }),
            functions: { viaRecord: fn },
            policy: {
                objects: {
                    select: [
                        sub("inventory", { ...all, select: [selectField("id", field("c", "id"))] }),
                        sub("usable", { ...all, where: eq(field("c", "allowCodeAccess"), literal(true)) }),
                    ],
                },
                actions: ["add", "approve"].map((actionType) => ({
                    actionType,
                    check: eq(user(), literal("admin")),
                })),
                functions: [
                    {
                        function: "viaRecord",
                        check: literal(true),
                        additionalObjects: { select: [sub("all", all)] },
                    },
                ],
            },
        });
        const manager = makeImplementation(authority, {
            functions: { viaRecord: module.functions.viaRecord },
        });
        const host = yield* f.host();
        yield* host.deploy("accounts", build(provide(manager, { saved: provideEgress.saved })));
        const bound = yield* host.bind("accounts", authority);
        const admin = yield* bound.get({ user: "admin" });
        const alice = yield* bound.get({ user: "alice" });
        yield* admin.backend.applyAction(create);
        const set = (allowed: boolean) => ({
            name: "approve",
            id: String(allowed),
            parameters: { id: "one", allowed },
        });
        const lookup = () => alice.backend.executeFunction("viaRecord", {});
        const visible = () =>
            queryData(alice.backend, {
                select: [sub("rows", { ...all, select: [selectField("id", field("c", "id"))] })],
            });
        expect((yield* visible()).rows).toEqual([{ id: "one" }]);
        expect(yield* Effect.isFailure(alice.backend.applyAction(set(true)))).toBe(true);
        expect(yield* Effect.isFailure(lookup())).toBe(true);
        yield* admin.backend.applyAction(set(true));
        expect(yield* lookup()).toBe("saved");
        const handle = yield* issued(alice.backend);
        const client = yield* alice.egress!.open(handle);
        yield* client.check;
        const released = yield* Effect.scoped(alice.egress!.open(handle));
        expect((yield* Effect.flip(released.check)).kind).toBe("SessionExpired");
        const names = yield* alice.projected({ objectTypes: { Connection: ["id"] } });
        expect(yield* Effect.isFailure(names.egress!.open(handle))).toBe(true);
        yield* admin.backend.applyAction(set(false));
        expect((yield* Effect.flip(client.check)).kind).toBe("NotFound");
        expect(yield* Effect.isFailure(client.fetch("/api/me"))).toBe(true);
        expect(yield* Effect.isFailure(lookup())).toBe(true);
        expect((yield* visible()).rows).toEqual([{ id: "one" }]);
        expect(f.calls).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(environment))
);

it.live(
    "the adapter selects a named destination when assembled, with the same restrictions as a function",
    () =>
        Effect.gen(function* () {
            const f = fixture();
            const directory = s.ontology({ id: "directory", functions: { time: fn } });
            const application = provide(
                adapter(directory, { imports: { service: s.egressReference() }, run: "directory" }),
                { service: destination("https://time.example", { pathPrefix: "/clock" }) }
            );
            const host = yield* f.host({
                providers: [
                    adapterProvider("directory", {
                        version: "1",
                        open: ({ definition: ontology, partition, env, egress }) =>
                            Effect.succeed(
                                makeOntologyBackend({
                                    ir: ontology,
                                    name: "directory",
                                    sourceId: partition.namespace,
                                    execute: objectExecutor(() =>
                                        Effect.succeed({ rows: [], complete: true })
                                    ),
                                    action: () => undefined,
                                    executeFunction: () =>
                                        Effect.scoped(
                                            Effect.gen(function* () {
                                                if (
                                                    !env.service ||
                                                    typeof env.service !== "object" ||
                                                    !("egress" in env.service) ||
                                                    typeof env.service.egress !== "string"
                                                )
                                                    return yield* Effect.die("missing service");
                                                const api = yield* egress.open(
                                                    env.service as EgressReference
                                                );
                                                expect(yield* Effect.isFailure(api.fetch("/outside"))).toBe(
                                                    true
                                                );
                                                const response = yield* api.fetch("/clock/now");
                                                return yield* Effect.promise(() => response.text());
                                            })
                                        ),
                                })
                            ),
                    }),
                ],
            });

            yield* host.deploy("app", decodeGraph(encodeGraph(build(application))));
            const view = yield* (yield* host.bind("app", directory)).get({});
            expect(yield* view.backend.executeFunction("time", {})).toBe("fixed");
            expect(f.calls.map(({ request }) => request.url)).toEqual(["https://time.example/clock/now"]);
        }).pipe(Effect.scoped, Effect.provide(environment))
);

const issued = Effect.fnUntraced(function* (backend: OntologyBackendService) {
    const data = yield* queryData(backend, {
        select: [sub("rows", { ...all, where: eq(field("c", "id"), literal("one")) })],
    });
    const [{ egress }] = data.rows as [{ egress: EgressReference }];
    expect(egress).toMatchObject({
        egress: "saved",
        grant: expect.any(String),
        source: { ...source, primaryKey: "one" },
    });
    return egress;
});

it.live("a row pointer is rechecked on use. Only allowed paths, methods and headers reach the driver", () =>
    Effect.gen(function* () {
        const f = fixture();
        const host = yield* f.host();
        yield* host.deploy("docs", deployment);
        const bound = yield* host.bind("docs", app);
        const alice = yield* bound.get({ user: "alice" });
        const guest = yield* bound.get({ user: "guest" });
        yield* alice.backend.applyAction(create);
        const handle = yield* issued(alice.backend);
        expect(yield* Effect.isFailure(guest.egress!.open(handle))).toBe(true);
        // A JS caller cannot smuggle a private read callback across the view boundary.
        const forged = () => Effect.succeed({ id: "one", egress: { egress: "saved" } });
        // @ts-expect-error Only the trusted transaction bridge can supply snapshots.
        expect(yield* Effect.isFailure(guest.egress!.open(handle, forged))).toBe(true);
        for (const ref of [
            { egress: "saved" },
            { egress: "saved", source: handle.source },
            { ...handle, grant: crypto.randomUUID() },
            { ...handle, egress: "api" },
            { ...handle, source: { ...handle.source!, primaryKey: "absent" } },
            { ...handle, source: { ...handle.source!, property: "id" } },
        ])
            expect(yield* Effect.isFailure(alice.egress!.open(ref))).toBe(true);
        const remote = yield* alice.egress!.open(handle);
        for (const path of [
            "https://elsewhere.example/api",
            "//different.example",
            "/api/../internal",
            "/api/%2e%2e/secret",
            "/api/%252e%252e",
            "/api-keys",
            "/api/\\host",
            "/api #path",
            "/api//x",
            "/api?x=#private",
        ])
            expect(yield* Effect.isFailure(remote.fetch(path))).toBe(true);
        for (const name of ["Cookie", "Authorization", "Host", "X-Forwarded-For", "Proxy-Authorization"])
            expect(yield* Effect.isFailure(remote.fetch("/api", { headers: { [name]: "no" } }))).toBe(true);
        expect(yield* Effect.isFailure(remote.fetch("/api", { method: "DELETE" }))).toBe(true);
        expect(f.calls).toHaveLength(0);
        expect(yield* Effect.isFailure(remote.fetch("/api/redirect"))).toBe(true);
        const error = yield* Effect.result(remote.fetch("/api/defect"));
        expect(error._tag).toBe("Failure");
        expect(JSON.stringify(error)).not.toContain("PRIVATE_TRANSPORT_DATA");
        const res = yield* remote.fetch("/api/data", {
            method: "POST",
            headers: { "content-type": "text/plain" },
            body: new Response("hello").body,
        });
        expect(res.headers.get("x-private")).toBeNull();
        expect(res.headers.get("set-cookie")).toBeNull();
        expect(res.headers.get("content-type")).toBe("text/plain");
        const { request } = f.calls.at(-1)!;
        expect(request.redirect).toBe("manual");
        expect(request.credentials).toBe("omit");
        expect(yield* Effect.promise(() => request.text())).toBe("hello");
        yield* alice.backend.applyAction({ name: "remove", id: "delete", parameters: { id: "one" } });
        expect(yield* Effect.isFailure(remote.fetch("/api/data"))).toBe(true);
        yield* alice.backend.applyAction({ ...create, id: "recreate" });
        const replacement = yield* issued(alice.backend);
        expect(replacement.grant).not.toBe(handle.grant);
        expect(yield* Effect.isFailure(alice.egress!.open(handle))).toBe(true);
        expect(yield* Effect.isFailure(remote.fetch("/api/data"))).toBe(true);
        yield* (yield* alice.egress!.open(replacement)).check;
        expect(f.calls).toHaveLength(3);
    }).pipe(Effect.scoped, Effect.provide(environment))
);

it.live(
    "an unchanged binding survives another slot being updated, but restoring a retired one requires approval",
    () =>
        Effect.gen(function* () {
            const f = fixture();
            const host = yield* f.host();
            const current = Effect.fnUntraced(function* () {
                const bound = yield* host.bind("docs", app);
                return yield* bound.get({ user: "alice" });
            });
            yield* host.deploy("docs", deployment);
            const before = yield* current();
            yield* before.backend.applyAction(create);
            const ref = yield* issued(before.backend);
            const other = build(
                provide(
                    { ...module, bindings: { api: destination("https://time.example/now") } },
                    provideEgress
                )
            );
            yield* host.deploy("docs", other);
            yield* (yield* (yield* current()).egress!.open(ref)).check;
            const replacement = build(
                provide(module, { saved: egressAuthority("https://api.example/api/read") })
            );
            yield* host.deploy("docs", replacement);
            expect(yield* Effect.isFailure((yield* current()).egress!.open(ref))).toBe(true);
            yield* host.deploy("docs", deployment);
            expect(yield* Effect.isFailure((yield* current()).egress!.open(ref))).toBe(true);
            expect(f.calls).toHaveLength(0);
        }).pipe(Effect.scoped, Effect.provide(environment))
);

it.live("declaring another route can narrow a driver grant but cannot widen it", () =>
    Effect.gen(function* () {
        const f = fixture();
        const limits = {
            delegation: true as const,
            origin: "https://api.example",
            pathPrefix: "/api",
            methods: ["GET"] as const,
        };
        const host = yield* f.host({}, { ...f.network, allow: ["https://time.example", limits] });
        limits.pathPrefix = "/";
        const plan = (saved: ReturnType<typeof egressAuthority>) =>
            host.plan("docs", build(provide(module, { ...provideEgress, saved })));
        for (const target of [
            egressAuthority("https://api.example", { pathPrefix: "/api2" }),
            egressAuthority("https://api.example", { pathPrefix: "/api-private" }),
            egressAuthority("https://api.example", { pathPrefix: "/api", methods: ["GET", "POST"] }),
            egressAuthority("https://api.example"),
        ])
            expect(yield* Effect.isFailure(plan(target))).toBe(true);
        for (const pathPrefix of ["/api", "/api/contacts"]) {
            const result = yield* plan(egressAuthority("https://api.example", { pathPrefix }));
            expect(result.nodes[0]?.egress?.saved).toEqual({
                origin: limits.origin,
                methods: limits.methods,
                pathPrefix,
                reference: "policy",
                issuedBy: ["add"],
            });
        }
    }).pipe(Effect.scoped, Effect.provide(environment))
);
it.live(
    "a deployment pins origin and provider version across restarts and fences old handles at cutover",
    () =>
        Effect.gen(function* () {
            const f = fixture();
            const platform = yield* Platform;
            const store = yield* platform.acquire({ owner: "test", namespace: "egress-deployment" });
            const deployments = makeDeployments(store.tables);
            for (const allow of [[], ["https://time.example"], ["https://api.example"]]) {
                const invalid = yield* f.host({ deployments }, { ...f.network, allow });
                expect(yield* Effect.isFailure(invalid.plan("docs", deployment))).toBe(true);
            }
            // A restart retires the previous scheduler and preserves only storage.
            const disk = yield* Effect.scope;
            const retained = Platform.of({ acquire: (key) => Scope.provide(platform.acquire(key), disk) });
            const session = (host: Host) =>
                host.bind("docs", app).pipe(Effect.flatMap((bound) => bound.get({ user: "alice" })));
            const restart = Effect.fnUntraced(
                function* (change: { origin?: string; version?: string }) {
                    const host = yield* f.host(
                        { deployments },
                        {
                            ...f.network,
                            allow: [
                                "https://time.example",
                                egressAuthority(change.origin ?? "https://api.example", {
                                    methods: bounds.methods,
                                }),
                            ],
                            version: change.version ?? f.network.version,
                        }
                    );
                    const view = yield* session(host);
                    const handle = yield* issued(view.backend);
                    expect((yield* Effect.flip(view.egress!.open(handle))).kind).toBe("InvalidConfiguration");
                    if (change.origin) {
                        expect(yield* Effect.isFailure(host.plan("docs", deployment))).toBe(true);
                        return;
                    }
                    const plan = yield* host.plan("docs", deployment);
                    expect(plan.nodes[0]?.change).toBe("update");
                    expect(plan.generation).toBe(2);
                    expect(f.calls).toHaveLength(0);
                    yield* host.deploy(plan);
                    const after = yield* session(host);
                    const fresh = yield* after.egress!.open(handle);
                    expect((yield* fresh.fetch("/api/new")).status).toBe(200);
                    const changePolicy = build(
                        provide(module, {
                            ...provideEgress,
                            saved: egressAuthority("https://api.example", { pathPrefix: "/other" }),
                        })
                    );
                    yield* host.deploy("docs", changePolicy);
                    expect((yield* Effect.flip(fresh.check)).kind).toBe("ViewReplaced");
                    expect((yield* Effect.flip(fresh.fetch("/api/old"))).kind).toBe("ViewReplaced");
                    const updated = yield* session(host);
                    expect(yield* Effect.isFailure(updated.egress!.open(handle))).toBe(true);
                    yield* updated.backend.applyAction({
                        name: "remove",
                        id: "delete",
                        parameters: { id: "one" },
                    });
                    yield* updated.backend.applyAction({ ...create, id: "approve-new-path" });
                    const next = yield* updated.egress!.open(yield* issued(updated.backend));
                    expect((yield* Effect.flip(next.fetch("/api/old"))).kind).toBe("InvalidRequest");
                    expect((yield* next.fetch("/other")).status).toBe(200);
                    expect(f.calls.map((c) => c.request.url)).toEqual([
                        "https://api.example/api/new",
                        "https://api.example/other",
                    ]);
                },
                Effect.scoped,
                Effect.provideService(Platform, retained)
            );
            yield* Effect.gen(function* () {
                const first = yield* f.host({ deployments });
                yield* first.deploy("docs", deployment);
                const before = yield* session(first);
                yield* before.backend.applyAction(create);
            }).pipe(Effect.scoped, Effect.provideService(Platform, retained));
            yield* restart({ origin: "https://next.example" });
            yield* restart({ version: "3" });
        }).pipe(Effect.scoped, Effect.provide(environment))
);

const preview = s.ontology({
    id: "preview",
    objectTypes: { Connection: s.objectType({ primaryKey: "id", properties }) },
});
const library = s.ontology({
    id: "library",
    objectTypes: {
        Connection: s.objectType({
            primaryKey: "id",
            properties: { ...properties, preview: s.ontologyReference(preview) },
        }),
    },
    actionTypes: ({ createObject }) => ({
        add: s.actionType({
            parameters: { id: s.string() },
            program: (p) => [
                createObject("Connection", {
                    ...p,
                    egress: deriveEgress("saved"),
                    preview: createOntology(preview),
                }),
            ],
        }),
    }),
});

const libraryModule = provide(makeImplementation(library, { imports: { preview } }), ({ self }) => ({
    preview: parentObject(self),
    saved: provideEgress.saved,
}));

it.live("a function follows the public reference path through a composition and a cache", () =>
    Effect.gen(function* () {
        const f = fixture();
        const lookup = s.ontology({ id: "lookup", functions: { lookup: fn } });
        const portal = { ...library, functions: lookup.functions };
        const inventory = provide(compose({ ontology: library, imports: { cache: library } }), {
            cache: provide(cachedProxy(library), { upstream: libraryModule }),
        });
        const api = compose({ ontology: portal, imports: { inventory: library, lookup } });
        const settings = {
            ontology: lookup,
            imports: { library },
        };
        const handlers = makeImplementation(settings.ontology, {
            ...settings,
            functions: {
                lookup: async (_, { open, env }) => {
                    const documents = await open(env.library);
                    const [doc] = await documents.query(
                        queryBuilder<typeof library.Type>().from({ c: "Connection" })
                    );
                    const child = await documents.open(doc!.preview);
                    const [row] = await child.query(
                        queryBuilder<typeof preview.Type>().from({ c: "Connection" })
                    );
                    const external = await child.egress.open(row!.egress);
                    return (await external.fetch("/api/lookup")).text();
                },
            },
        });
        const assembly = build(
            provide(api, () => ({
                inventory,
                lookup: provide(
                    makeImplementation(settings.ontology, {
                        ...settings,
                        functions: { lookup: { javascript: "lookup" } },
                    }),
                    { library: inventory }
                ),
            }))
        );
        const host = yield* f.host({
            loadJavaScript: () => Effect.succeed(handlers.functions),
        });
        yield* host.deploy("portal", decodeGraph(encodeGraph(assembly)));
        const home = yield* (yield* host.bind("portal", portal)).get({});
        yield* home.backend.applyAction(create);
        expect(yield* home.backend.executeFunction("lookup", {})).toBe("saved");
        expect(f.calls).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(environment))
);

it.live("a projected parent row grants only its own egress property to the child", () =>
    Effect.gen(function* () {
        const f = fixture();
        const host = yield* f.host();
        yield* host.deploy("library", build(libraryModule));
        const parent = yield* (yield* host.bind("library", library)).get({});
        for (const id of ["one", "two"])
            yield* parent.backend.applyAction({ ...create, id, parameters: { ...create.parameters, id } });
        const data = yield* queryData(parent.backend, {
            select: [
                sub("rows", {
                    ...all,
                    where: eq(field("c", "id"), literal("one")),
                    select: [selectField("preview", field("c", "preview"))],
                }),
            ],
        });
        const [{ preview: ref }] = data.rows as [{ preview: OntologyReference }];
        const child = yield* parent.open(ref);
        const handle = yield* issued(parent.backend);
        const api = yield* child.egress!.open(handle);
        expect((yield* api.fetch("/api/info")).status).toBe(200);
        expect(
            yield* Effect.isFailure(
                child.egress!.open({ ...handle, source: { ...handle.source!, primaryKey: "two" } })
            )
        ).toBe(true);
        expect(f.calls).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(environment))
);

it.live("a provider evaluates an outer host policy in its current read transaction", () =>
    Effect.gen(function* () {
        const f = fixture();
        const host = yield* f.host({
            providers: [
                functionProvider("probe", {
                    version: "1",
                    run: (tx) =>
                        Effect.gen(function* () {
                            // A function can see this record even when its caller cannot.
                            expect(yield* tx.get("Connection", "one")).toBeDefined();
                            if (!tx.referenceRow) return "missing snapshot";
                            const read = (visible: boolean) =>
                                tx.referenceRow!("Connection", "one", {
                                    ...app,
                                    policy: {
                                        objects: {
                                            select: [sub("outer", { ...all, where: literal(visible) })],
                                        },
                                    },
                                });
                            const yes = yield* read(true);
                            const no = yield* read(false);
                            return JSON.stringify([!!yes, !!no]);
                        }),
                }),
            ],
        });
        const nested = provide(
            makeImplementation(app, {
                functions: {
                    direct: { imports: { api: s.egressReference() }, run: module.functions.direct },
                    viaRecord: { external: "probe", version: "1" },
                },
            }),
            { api: clockImport.api }
        );
        yield* host.deploy("docs", build(provide(nested, provideEgress)));
        const binding = yield* host.bind("docs", app);
        const alice = yield* binding.get({ user: "alice" });
        const guest = yield* binding.get({ user: "guest" });
        expect(alice.ir.actionTypes.find((a) => a.name === "add")?.prediction).toBeUndefined();
        yield* alice.backend.applyAction(create);
        expect(yield* alice.backend.executeFunction("viaRecord", {})).toBe("[true,false]");
        expect(yield* guest.backend.executeFunction("viaRecord", {})).toBe("[false,false]");
    }).pipe(Effect.scoped, Effect.provide(environment))
);

it.live(
    "a packaged egress handler signs HTTP and socket upgrades and revokes live sockets across instances",
    () =>
        Effect.gen(function* () {
            const { options, network } = fixture();
            const platform = yield* Platform;
            const disk = yield* Effect.scope;
            const retained = Platform.of({ acquire: (key) => Scope.provide(platform.acquire(key), disk) });
            const service = session("bot");
            const ir = app;
            const deploymentFor = (api: typeof clockImport.api) =>
                build({
                    ...module,
                    ontology: ir,
                    bindings: {
                        api,
                        saved: egressAuthority("https://api.example", {
                            ...bounds,
                            webSocket: true,
                            requestHeaders: ["authorization"],
                            handler: {
                                source,
                                imports: ["api"],
                                javascript: "ops",
                                export: "sign",
                                runAs: "bot",
                                additionalObjects: { select: [sub("all", all)] },
                            },
                        }),
                    },
                });
            const calls: string[] = [];
            const graph = deploymentFor(clockImport.api);
            const handshakes: unknown[] = [];
            let epoch = "one";
            const peer = new (class extends EventTarget {
                readyState = 1;
                bufferedAmount = 0;
                send(data: string) {
                    this.dispatchEvent(new MessageEvent("message", { data }));
                }
                close() {
                    this.readyState = 3;
                }
            })();
            const host = yield* authenticatedHost({
                loadJavaScript: ({ kind }) =>
                    kind === "egress"
                        ? Effect.succeed({
                              sign: guestEgress(async (request, ctx) => {
                                  if (
                                      !request.source ||
                                      ctx.user !== "bot" ||
                                      ctx.invokedBy !== "alice" ||
                                      "id" in ctx ||
                                      "afterCommit" in ctx
                                  )
                                      throw new Error();
                                  if (request.kind === "check") {
                                      if (request.state !== epoch) throw new Error("Stale connection.");
                                      return;
                                  }
                                  const key = request.source.primaryKey;
                                  const row = await ctx.transaction((tx) =>
                                      tx.get("Connection", String(key))
                                  );
                                  if (!row) throw new Error();
                                  const { path } = request;
                                  const options: HttpForward = {
                                      path:
                                          path === "/api/escape"
                                              ? "/other"
                                              : path.replace("/api/", "/api/v2/"),
                                      headers:
                                          path === "/api/disallowed"
                                              ? { "x-unapproved": "no" }
                                              : { authorization: "Bearer " + String(row.id) },
                                  };
                                  if (request.kind === "webSocket") {
                                      return request.upgrade({
                                          ...options,
                                          protocols: ["updates.v2"],
                                          state: epoch,
                                      });
                                  }
                                  await request.forward(options);
                                  if (path === "/api/replay") await request.forward(options);
                              }),
                          })
                        : options.loadJavaScript(),
                idleRetentionMs: 0,
            }).pipe(
                Effect.provideService(Platform, {
                    ...retained,
                    egress: {
                        ...network,
                        allow: [
                            ...network.allow,
                            { origin: "https://api.example", ...bounds, webSocket: true, delegation: true },
                        ],
                        createWebSocket: (url, init) =>
                            Effect.sync(() => {
                                handshakes.push({ url, ...init });
                                return peer as unknown as WebSocket;
                            }),
                        fetch: (request, ...extra: unknown[]) =>
                            Effect.sync(() => {
                                expect(extra).toEqual([]);
                                expect(request.url).toMatch(/^https:\/\/api\.example\/api\/v2\//);
                                calls.push(request.headers.get("authorization") ?? "");
                                return new Response(request.body ?? "ok");
                            }),
                    },
                })
            );
            expect(yield* Effect.isFailure(host.plan("wrong-owner", graph, session("alice")))).toBe(true);
            for (const name of ["west", "east"]) {
                const plan = yield* host.plan(name, graph, service);
                expect(plan.nodes[0]?.egress?.saved?.handler).toMatchObject({
                    source,
                    export: "sign",
                    runAs: "bot",
                });
                yield* host.deploy(plan, service);
            }
            expect(calls).toEqual([]);
            const who = { user: "alice" };
            const east = yield* host.bind("east", ir);
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const a = yield* east.get(who),
                        again = yield* east.get(who),
                        b = yield* (yield* host.bind("west", ir)).get(who);
                    yield* a.backend.applyAction(create);
                    yield* b.backend.applyAction({
                        ...create,
                        parameters: { ...create.parameters, id: "two" },
                    });
                    expect(
                        yield* Effect.isFailure(
                            a.backend.applyAction({
                                id: "attempt",
                                name: "sign",
                                parameters: {},
                            })
                        )
                    ).toBe(true);
                    const handle = yield* issued(a.backend);
                    const remote = yield* a.egress!.open(handle);
                    expect(yield* Effect.isFailure(remote.webSocket("/api/escape"))).toBe(true);
                    expect(yield* Effect.isFailure(remote.webSocket("/api/disallowed"))).toBe(true);
                    expect(handshakes).toEqual([]);
                    const socket = yield* remote.webSocket("/api/feed");
                    expect(handshakes).toEqual([
                        {
                            url: "wss://api.example/api/v2/feed",
                            headers: { authorization: "Bearer one" },
                            protocols: ["updates.v2"],
                        },
                    ]);
                    yield* socket.send("watch");
                    expect(yield* socket.receive()).toBe("watch");
                    epoch = "two";
                    expect((yield* Effect.flip(socket.send("late"))).kind).toBe("Unauthenticated");
                    expect(peer.readyState).toBe(3);

                    expect(
                        yield* Effect.isFailure(
                            remote.fetch("/api/info", { headers: { authorization: "forged" } })
                        )
                    ).toBe(true);
                    expect(yield* Effect.isFailure(remote.fetch("/api/escape"))).toBe(true);
                    expect(yield* Effect.isFailure(remote.fetch("/api/disallowed"))).toBe(true);
                    expect(calls).toEqual([]);
                    const reply = yield* remote.fetch("/api/stream", {
                        method: "POST",
                        body: new Response("payload").body!,
                    });
                    expect(yield* Effect.promise(() => reply.text())).toBe("payload");
                    expect(
                        yield* Effect.isFailure(remote.fetch("/api/replay", { method: "POST", body: "once" }))
                    ).toBe(true);
                    expect(calls.splice(0)).toEqual(["Bearer one", "Bearer one"]);
                    for (const client of [a, again, b])
                        expect(yield* client.backend.executeFunction("viaRecord", {})).toBe("ok");
                })
            );
            const reopened = yield* east.get(who);
            expect(yield* reopened.backend.executeFunction("viaRecord", {})).toBe("ok");
            expect(calls).toEqual(["Bearer one", "Bearer one", "Bearer two", "Bearer one"]);
            // The signer still has identical bytes, but its own upstream changed.
            const previous = yield* issued(reopened.backend);
            const next = deploymentFor(destination("https://time.example/now"));
            yield* host.deploy(yield* host.plan("east", next, service), service);
            const after = yield* east.get(who);
            expect(yield* Effect.isFailure(after.egress!.open(previous))).toBe(true);
        }).pipe(Effect.scoped, Effect.provide(environment))
);

it("pins canonical HTTPS destinations and never widens a path grant", () => {
    const fixed = destination("https://time.example/now", { methods: ["POST"] });
    expect(fixed).toEqual({
        origin: "https://time.example",
        pathPrefix: "/now",
        methods: ["POST"],
    });
    for (const url of [
        "http://time.example",
        "https://time.example/now/../private",
        "https://time.example/now#private",
        "https://time.example/?credential=test",
        "https://time.example/now%2Fprivate",
        "https://user@time.example",
        "https://TIME.example/",
        "https://time.example:443",
        "https://time.example/./now",
        "file://test",
        "https://time.example//admin",
        "clock",
    ])
        expect(() => destination(url)).toThrow();
    expect(() => destination("https://time.example/now", { pathPrefix: "/nowhere" })).toThrow(/exceeds/);
    // @ts-expect-error An endpoint cannot be rebound by a second origin.
    expect(() => destination("https://time.example/now", { origin: "https://elsewhere.example" })).toThrow(
        /canonical/
    );
    expect(destination("https://time.example/now", { pathPrefix: "/now/today" }).pathPrefix).toBe(
        "/now/today"
    );
});

it.live("a packaged URL requires platform approval and exposes only the approved path and verb", () =>
    Effect.gen(function* () {
        const f = fixture();
        const endpoint = "https://time.example";
        const approved = [endpoint, provideEgress.saved];
        const sent: Request[] = [];
        const { bindings: _bindings, ...library } = module;
        const fromPackage = makeImplementation({ release: buildModule(library) });
        const release = (url: string, method: "GET" | "POST" = "GET") =>
            decodeGraph(
                encodeGraph(
                    build(
                        provide(fromPackage, {
                            api: destination(url, { methods: [method] }),
                            ...provideEgress,
                        })
                    )
                )
            );
        const graph = release(endpoint + "/now");
        const options = f.options;
        const disabled = yield* makeHost(options);
        expect(yield* Effect.isFailure(disabled.plan("demo", graph))).toBe(true);
        const platform = Platform.layer(MemoryRuntime.layer, {
            egress: {
                allow: approved,
                version: "tested-transport",
                fetch: (request) =>
                    Effect.sync(() => {
                        sent.push(request);
                        return new Response("fixed");
                    }),
            },
        });
        const host = yield* makeHost(options).pipe(Effect.provide(yield* Layer.build(platform)));
        approved.push("https://elsewhere.example");
        expect(yield* Effect.isFailure(host.plan("demo", release("https://elsewhere.example/now")))).toBe(
            true
        );
        const plan = yield* host.plan("demo", graph);
        expect(plan.egress).toBe("tested-transport");
        expect(sent).toHaveLength(0);
        yield* host.deploy(plan);
        const alice = yield* (yield* host.bind("demo", app)).get({ user: "alice" });
        expect(yield* alice.backend.executeFunction("direct", {})).toBe("fixed");
        expect(sent.map((r) => [r.url, r.method, r.redirect, r.credentials])).toEqual([
            [endpoint + "/now", "GET", "manual", "omit"],
        ]);
        expect(f.calls).toHaveLength(0);
        yield* host.deploy("narrow", release(endpoint + "/now/detail"));
        const narrow = yield* (yield* host.bind("narrow", app)).get({ user: "alice" });
        expect(yield* Effect.isFailure(narrow.backend.executeFunction("direct", {}))).toBe(true);
        yield* host.deploy("verb", release(endpoint + "/now", "POST"));
        const verb = yield* (yield* host.bind("verb", app)).get({ user: "alice" });
        expect(yield* Effect.isFailure(verb.backend.executeFunction("direct", {}))).toBe(true);
        expect(sent).toHaveLength(1);
        expect(yield* Effect.isFailure(f.host({}, { allow: approved, fetch: f.network.fetch }))).toBe(true);
        for (const origin of [
            "http://time.example",
            "https://time.example/now",
            "https://user@time.example",
        ]) {
            expect(
                yield* Effect.isFailure(
                    makeHost().pipe(
                        Effect.provide(Platform.layer(MemoryRuntime.layer, { egress: { allow: [origin] } }))
                    )
                )
            ).toBe(true);
        }
    }).pipe(Effect.scoped, Effect.provide(environment))
);
