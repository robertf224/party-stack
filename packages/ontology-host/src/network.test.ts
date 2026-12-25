import { it } from "@effect/vitest";
import {
    defineModule,
    networkAccess,
    provide,
    requirements,
    parentObject,
    type OntologyReference,
    restrictedNetwork,
    schema as s,
    type NetworkClient,
    type NetworkReference,
} from "@party-stack/ontology-spec";
import { createOntology, deleteObject } from "@party-stack/ontology-spec/program";
import { queryBuilder } from "@party-stack/ontology-spec/query";
import { context, eq, field, literal, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { build, buildModule, decodeGraph, encodeGraph, lockfile } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect, Scope } from "effect";
import { expect } from "vite-plus/test";
import { makeHost, makeDeployments, type Host, type NetworkProvider, type NetworkGrant } from "./index.js";

const properties = { id: s.string(), egress: s.networkReference("saved") };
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
const imports = { api: networkAccess() };
const source = { objectType: "Connection", property: "egress" };
const module = defineModule({
    ontology: app,
    imports,
    functions: {
        direct: { javascript: "direct" },
        viaRecord: { javascript: "viaRecord" },
    },
});
const bounds = { pathPrefix: "/api", methods: ["GET", "POST"] } as const;
const provideNetwork = { api: restrictedNetwork("clock"), saved: restrictedNetwork("crm", bounds) };
const graph = build(provide(module, provideNetwork));
const deployment = decodeGraph(encodeGraph(graph));
const create = { name: "add", id: "new", parameters: { id: "one", egress: { network: "saved" } } };
const environment = Platform.layer(MemoryRuntime.layer);

it("stores requirements in releases, restricts each binding and locks the public network choices", () => {
    expect(requirements(module)).toEqual([["api"], ["saved"]]);
    const standalone = buildModule(module);
    expect(requirements(standalone)).toEqual([["api"], ["saved"]]);
    expect(build(provide(defineModule({ release: standalone }), provideNetwork)).id).toBe(graph.id);
    expect(requirements(provide(module, provideNetwork))).toEqual([]);
    expect(() => build(provide(module, { api: provideNetwork.api }))).toThrow(/saved/);
    // @ts-expect-error A fixed network slot requires a network binding.
    expect(() => provide(module, { api: module })).toThrow(/binding kind/);
    expect(() =>
        provide(defineModule({ ontology: app, imports: { saved: networkAccess() } }), {
            saved: provideNetwork.saved,
        })
    ).toThrow(/already declares/);
    for (const pathPrefix of ["//host", "/api/../private", "/api%2fprivate", "relative", "/api?key=example"])
        expect(() => restrictedNetwork("clock", { pathPrefix })).toThrow();
    expect(() => restrictedNetwork("clock", { methods: [] })).toThrow();
    const pinned = lockfile(graph);
    expect(pinned.packages[graph.root]?.networks?.saved).toEqual({
        ...provideNetwork.saved,
        reference: true,
    });
    expect(() =>
        build(provide(module, { ...provideNetwork, saved: restrictedNetwork("crm") }), { lock: pinned })
    ).toThrow();
});

const fixture = () => {
    const calls: { request: Request; grant: NetworkGrant }[] = [];
    let leaked: NetworkClient | undefined;
    let copied = false;
    const handlers = defineModule({
        ontology: app,
        imports,
        functions: {
            direct: async (_, { env, ontology }) => {
                if (false) {
                    // @ts-expect-error A row grant never appears in env.
                    void env.saved;
                    // @ts-expect-error A network grant cannot be opened as an ontology.
                    await ontology.open(env.api);
                }
                try {
                    await ontology.networks.open({ ...env.api });
                } catch {
                    copied = true;
                }
                leaked = await ontology.networks.open(env.api);
                return (await leaked.fetch("/now")).text();
            },
            viaRecord: (_, { ontology }) =>
                Effect.gen(function* () {
                    const [row] = yield* ontology.effect.query(read);
                    if (!row) return "no row";
                    const remote = yield* ontology.effect.networks.open(row.egress);
                    const res = yield* remote.fetch("/api/info?name=Ann%20A");
                    return yield* Effect.promise(() => res.text());
                }),
        },
    });
    const fetch: NetworkProvider["fetch"] = (request, grant) =>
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
        networks: { clock, crm },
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
        expect(plan.networks).toEqual({
            clock: { version: "1", origin: "https://time.example" },
            crm: { version: "2", origin: "https://api.example", source },
        });
        expect(plan.nodes[0]?.networks).toMatchObject({
            api: { network: "clock" },
            saved: { network: "crm", reference: true },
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

const handle: NetworkReference = { network: "saved", source: { ...source, primaryKey: "one" } };
it.live("a row pointer is rechecked on use. Only allowed paths, methods and headers reach the driver", () =>
    Effect.gen(function* () {
        const f = fixture();
        const host = yield* makeHost(f.options);
        yield* host.deploy("docs", deployment);
        const bound = yield* host.bind("docs", app);
        const alice = yield* bound.get({ user: "alice" });
        const guest = yield* bound.get({ user: "guest" });
        yield* alice.backend.applyAction(create);
        expect(yield* Effect.isFailure(guest.networks!.open(handle))).toBe(true);
        // A JS caller cannot smuggle a private read callback across the view boundary.
        const forged = () => Effect.succeed({ id: "one", egress: { network: "saved" } });
        // @ts-expect-error Only the trusted transaction bridge can supply snapshots.
        expect(yield* Effect.isFailure(guest.networks!.open(handle, forged))).toBe(true);
        for (const ref of [
            { network: "saved" },
            { ...handle, network: "api" },
            { ...handle, source: { ...handle.source!, primaryKey: "absent" } },
            { ...handle, source: { ...handle.source!, property: "id" } },
        ])
            expect(yield* Effect.isFailure(alice.networks!.open(ref))).toBe(true);
        const remote = yield* alice.networks!.open(handle);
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
            const store = yield* platform.acquire({ owner: "test", namespace: "network-deployment" });
            const deployments = makeDeployments(store.tables);
            const { networks, functions } = f.options;
            for (const origin of [
                "http://time.example",
                "https://a:b@time.example",
                "https://time.example/unsafe",
                "https://time.example?token=secret",
            ]) {
                expect(
                    yield* Effect.isFailure(makeHost({ networks: { clock: { ...networks.clock, origin } } }))
                ).toBe(true);
            }
            for (const crm of [networks.clock, { ...networks.crm, source: { ...source, property: "id" } }]) {
                const invalid = yield* makeHost({ deployments, functions, networks: { ...networks, crm } });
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
                        networks: { ...networks, crm: { ...networks.crm, ...change } },
                    });
                    const view = yield* session(host);
                    expect((yield* Effect.flip(view.networks!.open(handle))).kind).toBe(
                        "InvalidConfiguration"
                    );
                    const plan = yield* host.plan("docs", deployment);
                    expect(plan.nodes[0]?.change).toBe("update");
                    expect(plan.generation).toBe(2);
                    expect(f.calls).toHaveLength(0);
                    if ("origin" in change) return;
                    yield* host.deploy(plan);
                    const after = yield* session(host);
                    const fresh = yield* after.networks!.open(handle);
                    expect((yield* fresh.fetch("/api/new")).status).toBe(200);
                    const changePolicy = build(
                        provide(module, {
                            ...provideNetwork,
                            saved: restrictedNetwork("crm", { pathPrefix: "/other" }),
                        })
                    );
                    yield* host.deploy("docs", changePolicy);
                    expect((yield* Effect.flip(fresh.fetch("/api/old"))).kind).toBe("ViewReplaced");
                    const updated = yield* session(host);
                    const next = yield* updated.networks!.open(handle);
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

it.live("a projected parent row grants only its own network property to the child", () =>
    Effect.gen(function* () {
        const f = fixture();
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
        const host = yield* makeHost(f.options);
        yield* host.deploy(
            "library",
            build(
                provide(defineModule({ ontology: library, imports: { preview } }), ({ self }) => ({
                    preview: parentObject(self),
                    saved: provideNetwork.saved,
                }))
            )
        );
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
        const api = yield* child.networks!.open(handle);
        expect((yield* api.fetch("/api/info")).status).toBe(200);
        expect(
            yield* Effect.isFailure(
                child.networks!.open({ ...handle, source: { ...handle.source!, primaryKey: "two" } })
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
        yield* host.deploy("docs", build(provide(nested, provideNetwork)));
        const binding = yield* host.bind("docs", app);
        const alice = yield* binding.get({ user: "alice" });
        const guest = yield* binding.get({ user: "guest" });
        yield* alice.backend.applyAction(create);
        expect(yield* alice.backend.executeFunction("viaRecord", {})).toBe("[true,false]");
        expect(yield* guest.backend.executeFunction("viaRecord", {})).toBe("[false,false]");
    }).pipe(Effect.scoped, Effect.provide(environment))
);
