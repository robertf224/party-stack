import { it } from "@effect/vitest";
import { makeOntologyBackend } from "@party-stack/ontology-backend";
import {
    defineModule,
    owned,
    pooled,
    adapter,
    cachedProxy,
    compose,
    provide,
    requirements,
    parentObject,
    type OntologyReference,
    egress as destination,
    schema as s,
    type EgressClient,
    type EgressReference,
} from "@party-stack/ontology-spec";
import { createOntology, deleteObject } from "@party-stack/ontology-spec/program";
import { queryBuilder } from "@party-stack/ontology-spec/query";
import { context, eq, field, literal, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { build, buildModule, decodeGraph, encodeGraph, lockfile } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect, Scope } from "effect";
import { expect } from "vite-plus/test";
import { providerEnvironment } from "./projection.js";
import { makeHost, makeDeployments, type Host, type EgressProvider, type EgressGrant } from "./index.js";

const properties = { id: s.string(), egress: s.egressReference("saved") };
const all = {
    from: { source: { objectType: "Connection" }, binding: "c" },
    select: ["id", "egress"].map((k) => selectField(k, field("c", k))),
};
const fn = s.functionSignature({ parameters: {}, returnType: s.string() });
const app = s.ontology({
    id: "app",
    context: { type: s.struct({ user: s.string() }) },
    objectTypes: { Connection: s.objectType({ primaryKey: "id", properties }) },
    actionTypes: ({ createObject, objectReference }) => ({
        add: s.actionType({ parameters: properties, program: (args) => [createObject("Connection", args)] }),
        remove: s.actionType({
            parameters: { id: objectReference("Connection") },
            program: ({ id }) => [deleteObject(id)],
        }),
    }),
    functions: { direct: fn, viaRecord: fn },
    policy: {
        objects: { select: [sub("visible", { ...all, where: eq(context("user"), literal("alice")) })] },
        actions: ["add", "remove"].map((actionType) => ({ actionType, check: literal(true) })),
        functions: [
            { function: "direct", check: literal(true) },
            { function: "viaRecord", check: literal(true), additionalObjects: { select: [sub("all", all)] } },
        ],
    },
});
const read = queryBuilder<typeof app.Type>().from({ c: "Connection" });
const source = { objectType: "Connection", property: "egress" };
const grants = { direct: ["api"], viaRecord: [source] } as const;
const module = defineModule({
    ontology: app,
    egress: grants,
    functions: {
        direct: { javascript: "direct" },
        viaRecord: { javascript: "viaRecord" },
    },
});
const bounds = { pathPrefix: "/api", methods: ["GET", "POST"] } as const;
const provideEgress = { api: destination("clock"), saved: destination("crm", bounds) };
const graph = build(provide(module, provideEgress));
const deployment = decodeGraph(encodeGraph(graph));
const create = { name: "add", id: "new", parameters: { id: "one", egress: { egress: "saved" } } };
const environment = Platform.layer(MemoryRuntime.layer);

it("stores requirements in releases, restricts each binding and locks the public egress choices", () => {
    const pooledGraph = build(provide(owned(module, { storage: pooled() }), provideEgress));
    expect(pooledGraph.nodes[pooledGraph.root]!.implementation).toMatchObject({
        kind: "owned",
        storage: "pooled",
    });
    expect(requirements(module)).toEqual([["api"], ["saved"]]);
    const standalone = buildModule(module);
    expect(requirements(standalone)).toEqual([["api"], ["saved"]]);
    expect(build(provide(defineModule({ release: standalone }), provideEgress)).id).toBe(graph.id);
    expect(requirements(provide(module, provideEgress))).toEqual([]);
    expect(() => build(provide(module, { api: provideEgress.api }))).toThrow(/saved/);
    // @ts-expect-error A fixed egress slot requires an egress binding.
    expect(() => provide(module, { api: module })).toThrow(/binding kind/);
    expect(() =>
        provide(defineModule({ ontology: app, egress: { direct: ["saved"] } }), {
            saved: provideEgress.saved,
        })
    ).toThrow(/already declares/);
    for (const pathPrefix of ["//host", "/api/../private", "/api%2fprivate", "relative", "/api?key=example"])
        expect(() => destination("clock", { pathPrefix })).toThrow();
    expect(() => destination("clock", { methods: [] })).toThrow();
    expect(() => buildModule({ ...module, egress: { unknown: ["clock"] } })).toThrow(/unknown function/i);
    expect(() => buildModule({ ...module, egress: { direct: ["api", "api"] } })).toThrow(/duplicate/i);
    expect(() =>
        buildModule({ ...module, egress: { direct: [{ ...source, property: "missing" }] } })
    ).toThrow(/unknown egress/i);
    expect(() => buildModule({ ...module, egress: { direct: [{ from: "missing", ...source }] } })).toThrow(
        /unknown egress/i
    );
    const missing = s.ontology({ id: "empty" });
    expect(() =>
        build(
            provide(
                defineModule({
                    ontology: app,
                    imports: { directory: missing },
                    functions: module.functions,
                    egress: { viaRecord: [{ from: "directory", ...source }] },
                }),
                { directory: defineModule({ ontology: missing }), saved: provideEgress.saved }
            )
        )
    ).toThrow(/missing exported egress/i);
    const pinned = lockfile(graph);
    expect(pinned.packages[graph.root]?.egress?.saved).toEqual({
        ...provideEgress.saved,
        reference: true,
    });
    expect(() =>
        build(provide(module, { ...provideEgress, saved: destination("crm") }), { lock: pinned })
    ).toThrow();
});

const fixture = () => {
    const calls: { request: Request; grant: EgressGrant }[] = [];
    let leaked: EgressClient | undefined;
    let copied = false;
    const handlers = defineModule({
        ontology: app,
        egress: grants,
        functions: {
            direct: async (_, { env, ontology }) => {
                if (false) {
                    // @ts-expect-error A row grant never appears in env.
                    void env.saved;
                    // @ts-expect-error An egress grant cannot be opened as an ontology.
                    await ontology.open(env.api);
                }
                try {
                    await ontology.egress.open({ ...env.api });
                } catch {
                    copied = true;
                }
                leaked = await ontology.egress.open(env.api);
                return (await leaked.fetch("/now")).text();
            },
            viaRecord: (_, { ontology, env }) =>
                Effect.gen(function* () {
                    // @ts-expect-error The other function owns the fixed grant.
                    if (env.api !== undefined) throw new Error("Unexpected fixed capability.");
                    const [row] = yield* ontology.effect.query(read);
                    if (!row) return "no row";
                    const remote = yield* ontology.effect.egress.open(row.egress);
                    const res = yield* remote.fetch("/api/info?name=Ann%20A");
                    return yield* Effect.promise(() => res.text());
                }),
        },
    });
    const fetch: EgressProvider["fetch"] = (request, grant) =>
        Effect.sync(() => {
            calls.push({ request, grant });
            if (request.url.endsWith("/redirect")) return Response.redirect("https://different.example/");
            if (request.url.endsWith("/defect")) throw new Error("PRIVATE_TRANSPORT_DATA");
            return new Response(grant.source ? "saved" : "fixed", {
                headers: { "set-cookie": "private", "content-type": "text/plain", "x-private": "test" },
            });
        });
    const clock = { version: "1", origin: "https://time.example", fetch };
    const crm = { version: "2", origin: "https://api.example", source, fetch };
    const options = {
        egress: { clock, crm },
        functions: {
            loadJavaScript: () => Effect.succeed(handlers.functions),
        },
    };
    return { calls, options, leaked: () => leaked!, copied: () => copied };
};

it.live("fixed and row handles use one scoped function API. Extra read permission never grants HTTP", () =>
    Effect.gen(function* () {
        const f = fixture();
        const host = yield* makeHost(f.options);
        const plan = yield* host.plan("docs", deployment);
        expect(f.calls).toHaveLength(0);
        expect(plan.nodes[0]?.functionEgress).toEqual(grants);
        expect(plan.egress).toEqual({
            clock: { version: "1", origin: "https://time.example" },
            crm: { version: "2", origin: "https://api.example", source },
        });
        expect(plan.nodes[0]?.egress).toMatchObject({
            api: { destination: "clock" },
            saved: { destination: "crm", reference: true },
        });
        yield* host.deploy(plan);
        const bound = yield* host.bind("docs", app);
        const alice = yield* bound.get({ user: "alice" });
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
        expect(f.calls[1]!.grant).toMatchObject({
            deployment: "docs",
            principal: { user: "alice" },
            source: { ...source, primaryKey: "one" },
        });
    }).pipe(Effect.scoped, Effect.provide(environment))
);

it.live("the installed release limits even a loaded implementation that requests a sibling grant", () =>
    Effect.gen(function* () {
        const f = fixture();
        const host = yield* makeHost(f.options);
        const release = buildModule({ ...module, egress: { direct: ["api"] } });
        const current = buildModule(module);
        expect(release.manifest.implementation.functions.viaRecord!.version).not.toBe(
            current.manifest.implementation.functions.viaRecord!.version
        );
        expect(release.manifest.implementation.functions.direct!.version).toBe(
            current.manifest.implementation.functions.direct!.version
        );
        expect(release.manifest.imports).toBeUndefined();
        yield* host.deploy("isolated", build(provide(defineModule({ release }), provideEgress)));
        const home = yield* (yield* host.bind("isolated", app)).get({ user: "alice" });
        yield* home.backend.applyAction(create);
        expect(yield* Effect.isFailure(home.backend.executeFunction("viaRecord", {}))).toBe(true);
        expect(f.calls).toEqual([]);
        expect(yield* home.backend.executeFunction("direct", {})).toBe("fixed");
    }).pipe(Effect.scoped, Effect.provide(environment))
);

it.live(
    "the adapter selects a named destination when assembled, with the same restrictions as a function",
    () =>
        Effect.gen(function* () {
            const f = fixture();
            const directory = s.ontology({ id: "directory", functions: { time: fn } });
            const driver = adapter(directory, "directory", { egress: ["service"] });
            const host = yield* makeHost({
                egress: f.options.egress,
                adapters: {
                    directory: {
                        version: "1",
                        open: ({ ontology, partition }) =>
                            Effect.succeed(
                                makeOntologyBackend({
                                    ir: ontology,
                                    name: "directory",
                                    sourceId: partition.namespace,
                                    scan: () => Effect.succeed({ rows: [], complete: true }),
                                    action: () => undefined,
                                    executeFunction: () =>
                                        Effect.scoped(
                                            Effect.gen(function* () {
                                                const { env, egress } = yield* providerEnvironment(driver);
                                                const api = yield* egress.open(env.service);
                                                expect(yield* Effect.isFailure(api.fetch("/outside"))).toBe(
                                                    true
                                                );
                                                const response = yield* api.fetch("/clock/now");
                                                return yield* Effect.promise(() => response.text());
                                            })
                                        ),
                                })
                            ),
                    },
                },
            });
            const application = provide(driver, { service: destination("clock", { pathPrefix: "/clock" }) });
            yield* host.deploy("app", decodeGraph(encodeGraph(build(application))));
            const view = yield* (yield* host.bind("app", directory)).get({});
            expect(yield* view.backend.executeFunction("time", {})).toBe("fixed");
            expect(f.calls.map(({ request }) => request.url)).toEqual(["https://time.example/clock/now"]);
        }).pipe(Effect.scoped, Effect.provide(environment))
);

const handle: EgressReference = { egress: "saved", source: { ...source, primaryKey: "one" } };
it.live("a row pointer is rechecked on use. Only allowed paths, methods and headers reach the driver", () =>
    Effect.gen(function* () {
        const f = fixture();
        const host = yield* makeHost(f.options);
        yield* host.deploy("docs", deployment);
        const bound = yield* host.bind("docs", app);
        const alice = yield* bound.get({ user: "alice" });
        const guest = yield* bound.get({ user: "guest" });
        yield* alice.backend.applyAction(create);
        expect(yield* Effect.isFailure(guest.egress!.open(handle))).toBe(true);
        // A JS caller cannot smuggle a private read callback across the view boundary.
        const forged = () => Effect.succeed({ id: "one", egress: { egress: "saved" } });
        // @ts-expect-error Only the trusted transaction bridge can supply snapshots.
        expect(yield* Effect.isFailure(guest.egress!.open(handle, forged))).toBe(true);
        for (const ref of [
            { egress: "saved" },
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
        expect(f.calls).toHaveLength(3);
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
            const { egress, functions } = f.options;
            for (const origin of [
                "http://time.example",
                "https://a:b@time.example",
                "https://time.example/unsafe",
                "https://time.example?token=secret",
            ]) {
                expect(
                    yield* Effect.isFailure(makeHost({ egress: { clock: { ...egress.clock, origin } } }))
                ).toBe(true);
            }
            for (const crm of [egress.clock, { ...egress.crm, source: { ...source, property: "id" } }]) {
                const invalid = yield* makeHost({ deployments, functions, egress: { ...egress, crm } });
                expect(yield* Effect.isFailure(invalid.plan("docs", deployment))).toBe(true);
            }
            // A restart retires the previous scheduler and preserves only storage.
            const disk = yield* Effect.scope;
            const retained = Platform.of({ acquire: (key) => Scope.provide(platform.acquire(key), disk) });
            const session = (host: Host) =>
                host.bind("docs", app).pipe(Effect.flatMap((bound) => bound.get({ user: "alice" })));
            const restart = Effect.fnUntraced(
                function* (change: { origin?: string; version?: string }) {
                    const host = yield* makeHost({
                        deployments,
                        functions,
                        egress: { ...egress, crm: { ...egress.crm, ...change } },
                    });
                    const view = yield* session(host);
                    expect((yield* Effect.flip(view.egress!.open(handle))).kind).toBe("InvalidConfiguration");
                    const plan = yield* host.plan("docs", deployment);
                    expect(plan.nodes[0]?.change).toBe("update");
                    expect(plan.generation).toBe(2);
                    expect(f.calls).toHaveLength(0);
                    if ("origin" in change) return;
                    yield* host.deploy(plan);
                    const after = yield* session(host);
                    const fresh = yield* after.egress!.open(handle);
                    expect((yield* fresh.fetch("/api/new")).status).toBe(200);
                    const changePolicy = build(
                        provide(module, {
                            ...provideEgress,
                            saved: destination("crm", { pathPrefix: "/other" }),
                        })
                    );
                    yield* host.deploy("docs", changePolicy);
                    expect((yield* Effect.flip(fresh.fetch("/api/old"))).kind).toBe("ViewReplaced");
                    const updated = yield* session(host);
                    const next = yield* updated.egress!.open(handle);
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
                const first = yield* makeHost({ deployments, ...f.options });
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
            parameters: properties,
            program: (p) => [createObject("Connection", { ...p, preview: createOntology(preview) })],
        }),
    }),
});

const libraryModule = provide(defineModule({ ontology: library, imports: { preview } }), ({ self }) => ({
    preview: parentObject(self),
    saved: provideEgress.saved,
}));

it("a nested issuer must be unique among the import's public reference targets", () => {
    const branch = (id: string) =>
        s.ontology({
            id,
            objectTypes: {
                Item: s.objectType({
                    primaryKey: "id",
                    properties: { id: s.string(), preview: s.ontologyReference(preview) },
                }),
            },
        });
    const left = branch("left");
    const right = branch("right");
    const catalog = s.ontology({
        id: "catalog",
        objectTypes: {
            Directory: s.objectType({
                primaryKey: "id",
                properties: {
                    id: s.string(),
                    left: s.ontologyReference(left),
                    right: s.ontologyReference(right),
                },
            }),
        },
    });
    const connect = provide(defineModule({ ontology: preview }), { saved: provideEgress.saved });
    const a = provide(defineModule({ ontology: left }), { preview: connect });
    const b = provide(defineModule({ ontology: right }), { preview: connect });
    const both = provide(defineModule({ ontology: catalog }), { left: a, right: b });
    const lookup = (ir: typeof catalog | typeof left) =>
        defineModule({
            ontology: s.ontology({ id: "lookup", functions: { lookup: fn } }),
            imports: { documents: ir },
            functions: { lookup: { javascript: "lookup" } },
            egress: { lookup: [{ from: "documents", ontology: "preview", ...source }] },
        });
    expect(() => build(provide(lookup(catalog), { documents: both }))).toThrow(/ambiguous egress issuer/i);
    expect(() => build(provide(lookup(left), { documents: a }))).not.toThrow();
});

it.live("a function follows the public reference path through a composition and a cache", () =>
    Effect.gen(function* () {
        const f = fixture();
        const lookup = s.ontology({ id: "lookup", functions: { lookup: fn } });
        const portal = { ...library, functions: lookup.functions };
        const inventory = provide(compose({ ontology: library, imports: { cache: library } }), {
            cache: provide(cachedProxy(library), { upstream: libraryModule }),
        });
        const api = compose({ ontology: portal, imports: { inventory: library, lookup } });
        const settings = (ontology: string) => ({
            ontology: lookup,
            imports: { library },
            egress: { lookup: [{ from: "library", ontology, ...source }] },
        });
        const handlers = defineModule({
            ...settings("preview"),
            functions: {
                lookup: async (_, { ontology, env }) => {
                    const documents = await ontology.open(env.library);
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
        const assemble = (ontology: string) =>
            build(
                provide(api, () => ({
                    inventory,
                    lookup: provide(
                        defineModule({
                            ...settings(ontology),
                            functions: { lookup: { javascript: "lookup" } },
                        }),
                        { library: inventory }
                    ),
                }))
            );
        expect(() => assemble("cache")).toThrow(/egress issuer/i);
        const host = yield* makeHost({
            ...f.options,
            functions: { loadJavaScript: () => Effect.succeed(handlers.functions) },
        });
        yield* host.deploy("portal", decodeGraph(encodeGraph(assemble("preview"))));
        const home = yield* (yield* host.bind("portal", portal)).get({});
        yield* home.backend.applyAction(create);
        expect(yield* home.backend.executeFunction("lookup", {})).toBe("saved");
        expect(f.calls.map((c) => c.grant.source?.primaryKey)).toEqual(["one"]);
    }).pipe(Effect.scoped, Effect.provide(environment))
);

it.live("a projected parent row grants only its own egress property to the child", () =>
    Effect.gen(function* () {
        const f = fixture();
        const host = yield* makeHost(f.options);
        yield* host.deploy("library", build(libraryModule));
        const parent = yield* (yield* host.bind("library", library)).get({});
        for (const id of ["one", "two"])
            yield* parent.backend.applyAction({ ...create, id, parameters: { ...create.parameters, id } });
        const data = yield* parent.backend.query({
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
        const api = yield* child.egress!.open(handle);
        expect((yield* api.fetch("/api/info")).status).toBe(200);
        expect(
            yield* Effect.isFailure(
                child.egress!.open({ ...handle, source: { ...handle.source!, primaryKey: "two" } })
            )
        ).toBe(true);
        expect(f.calls.map((c) => c.grant.source?.primaryKey)).toEqual(["one"]);
    }).pipe(Effect.scoped, Effect.provide(environment))
);

it.live("a provider evaluates an outer host policy in its current read transaction", () =>
    Effect.gen(function* () {
        const f = fixture();
        const host = yield* makeHost({
            ...f.options,
            functions: {
                ...f.options.functions,
                externalFunctions: {
                    probe: {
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
                    },
                },
            },
        });
        const nested = defineModule({
            ...module,
            functions: { ...module.functions, viaRecord: { external: "probe", version: "1" } },
        });
        yield* host.deploy("docs", build(provide(nested, provideEgress)));
        const binding = yield* host.bind("docs", app);
        const alice = yield* binding.get({ user: "alice" });
        const guest = yield* binding.get({ user: "guest" });
        yield* alice.backend.applyAction(create);
        expect(yield* alice.backend.executeFunction("viaRecord", {})).toBe("[true,false]");
        expect(yield* guest.backend.executeFunction("viaRecord", {})).toBe("[false,false]");
    }).pipe(Effect.scoped, Effect.provide(environment))
);
