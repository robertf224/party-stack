import {
    adapter,
    egress,
    type EgressInput,
    implementOntology,
    exportedOntology,
    provide,
    proxy,
    cachedProxy,
    owned,
    compose,
    projected,
    router,
    schema as s,
} from "@party-stack/ontology-spec";
import { expect, expectTypeOf, test } from "vite-plus/test";
import {
    build,
    buildModule,
    contractId,
    module,
    lockfile,
    moduleFingerprint,
    decodeGraph,
    encodeGraph,
    nodeContract,
    verifyGraph,
} from "./index.js";

const home = s.ontology({
    id: "workspace",
    user: s.string(),
    context: { type: s.struct({ tenant: s.string() }) },
});
const data = s.ontology({
    id: "directory",
    objectTypes: {
        Entry: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), text: s.string(), internal: s.string() },
        }),
    },
    functions: { audit: s.functionSignature({ parameters: {}, returnType: s.integer() }) },
});
const fields = { objectTypes: { Entry: ["id", "text"] } } as const;
const directory = implementOntology(data, {
    exports: fields,
    functions: { audit: { javascript: "export const audit = () => 12" } },
});
const api = exportedOntology(data, fields);
const app = implementOntology(home, { imports: { primary: api, secondary: api } });
const both = provide(app, { primary: directory, secondary: directory });
const together = provide(app, () => ({ primary: directory, secondary: directory }));

test("a shallow freeze or a getter cannot pin a stale import contract", () => {
    const objects = [...data.objectTypes];
    const shallow = Object.freeze({ ...data, objectTypes: objects });
    const original = contractId(shallow);
    objects.length = 0;
    expect(contractId(shallow)).not.toBe(original);

    let exposed = true;
    const dynamic = Object.freeze({
        ...directory.ontology,
        get objectTypes() {
            return exposed ? directory.ontology.objectTypes : [];
        },
    });
    expect(contractId(dynamic)).toBe(original);
    exposed = false;
    expect(contractId(dynamic)).toBe(contractId(shallow));
    expect(contractId(directory.ontology)).toBe(original);
});

test("isolates instances from artifact deduplication, binds the entire graph, and survives a wire round trip", () => {
    const graph = build(both);
    expect(decodeGraph(encodeGraph(graph), graph.id)).toEqual(graph);
    expect(nodeContract(graph)).toBe(nodeContract(graph));
    expect(Object.isFrozen(nodeContract(graph))).toBe(true);
    expect(() => verifyGraph(graph, "other")).toThrow(/identity/);
    expect(Object.isFrozen(graph.nodes[graph.root]!.imports)).toBe(true);
    expect(Object.keys(graph.nodes)).toHaveLength(3);
    expect(Object.keys(graph.releases)).toHaveLength(2);
    expect(build(provide(app, { secondary: directory, primary: directory })).id).toBe(graph.id);
    const { primary, secondary } = graph.nodes[graph.root]!.imports;
    expect(primary!.target).not.toBe(secondary!.target);
    expect(primary!.contract).toBe(contractId(api));
    const contract = nodeContract(graph, primary!.target);
    expect(contract.ontology).toEqual(api);
    expect(JSON.stringify(contract)).not.toMatch(/internal|audit|javascript/);
    const common = build(together);
    expect(common.id).not.toEqual(graph.id);
    expect(Object.keys(common.nodes)).toHaveLength(2);
    const edges = common.nodes[common.root]!.imports;
    expect(edges.secondary).toEqual({ ...edges.primary, scope: common.root });
    expect(() => decodeGraph(encodeGraph(common), graph.id)).toThrow(/identity/);
    expect(build(provide(app, () => ({ primary: directory, secondary: { ...directory } })))).toEqual(graph);
});

test("a cache can reopen a fixed sibling but cannot retain a caller's lexical scope", () => {
    const bind = (writer: typeof directory) =>
        provide(app, () => ({
            primary: writer,
            secondary: provide(cachedProxy(api), { upstream: writer }),
        }));
    const graph = build(bind(directory));
    const { primary, secondary } = graph.nodes[graph.root]!.imports;
    expect(graph.nodes[secondary!.target]!.imports.upstream).toMatchObject({
        target: primary!.target,
        scope: graph.root,
    });
    expect(decodeGraph(encodeGraph(graph))).toEqual(graph);

    const viaProjection = (writer: typeof directory) =>
        provide(app, () => ({
            primary: writer,
            secondary: provide(cachedProxy(api), {
                upstream: provide(proxy(api), { upstream: writer }),
            }),
        }));
    const indirect = build(viaProjection(directory));
    expect(decodeGraph(encodeGraph(indirect))).toEqual(indirect);
    const reader = implementOntology(home, { imports: { cache: home } });
    expect(() =>
        build(
            provide(reader, ({ self }) => ({
                cache: provide(cachedProxy(home), { upstream: self }),
            }))
        )
    ).toThrow(/lexical scope/);
    const dependent = implementOntology(directory.ontology, { ...directory, imports: { parent: home } });
    // Reaching a session-dependent writer via a second fixed import must
    // fail even if the writer was verified first as an ordinary child.
    for (const reverse of [true, false]) {
        expect(() =>
            build(
                provide(app, ({ self }) => {
                    const primary = provide(dependent, { parent: self });
                    const secondary = provide(cachedProxy(api), {
                        upstream: provide(proxy(api), { upstream: primary }),
                    });
                    return reverse ? { secondary, primary } : { primary, secondary };
                })
            )
        ).toThrow(/lexical scope/);
    }
    expect(() =>
        build(
            provide(app, ({ self }) => {
                const writer = provide(dependent, { parent: self });
                return { primary: writer, secondary: provide(cachedProxy(api), { upstream: writer }) };
            })
        )
    ).toThrow(/lexical scope/);
});

test("a packaged implementation keeps its digest when selections, exports and edges are supplied", () => {
    const { exports: selection, ...source } = directory;
    const release = buildModule(source);
    const leaf = implementOntology({ release, exports: selection });
    const parent = buildModule({ ontology: home, imports: app.imports });
    const root = implementOntology({ release: parent });
    const graph = build(provide(root, { primary: leaf, secondary: leaf }));
    expect(graph).toEqual(build(both));
    expect(Object.keys(graph.releases)).toHaveLength(2);
    expect(graph.releases[release.id]).toEqual(release);
    expect(nodeContract(build(leaf)).id).toBe(contractId(api));
    // @ts-expect-error The packaged module already pins its dependencies.
    expect(() => build(implementOntology({ release: parent, imports: {} }))).toThrow(/packaged release/);
    // @ts-expect-error Can't override an immutable leaf's implementation.
    expect(() => build(implementOntology({ release, functions: {} }))).toThrow(/packaged release/);
    // @ts-expect-error Exports must exist on the packaged ontology.
    implementOntology({ release, exports: { functions: ["unknown"] } });
});

test("rejects unresolved, wider, differently named, or incorrectly partitioned implementations", () => {
    expect(() => build(provide(app, { secondary: directory }))).toThrow(/root.primary/);
    expect(() =>
        build(provide(app, { primary: { ...directory, exports: undefined }, secondary: directory }))
    ).toThrow(/Incompatible/);
    expect(() =>
        build(
            provide(app, {
                primary: { ...directory, ontology: { ...data, id: "other" } },
                secondary: directory,
            })
        )
    ).toThrow(/Incompatible/);
    expect(() =>
        build({
            ...both,
            ontology: { ...home, context: { ...home.context!, ...{ partition: [["missing"]] } } },
        })
    ).toThrow(/partition/);
});

test("packages dependency ranges and locks the complete selection without freezing the root", () => {
    const accounts = s.ontology({ id: "accounts" });
    const importSpec = { team: { ontology: accounts, range: "^2.1.0" } };
    const middle = buildModule({ ontology: home, version: "1.0.0", imports: importSpec });
    expect(middle.manifest.imports?.team).toEqual({
        type: s.ontologyReference(accounts).ir,
        version: "^2.1.0",
        contract: contractId(accounts),
    });
    const make = (version: string, rev = "stable", childRev = "stable") =>
        provide(
            implementOntology(s.ontology({ id: "root" }), {
                revision: rev,
                imports: { workspace: { ontology: home, range: "~1.0.0" } },
            }),
            {
                workspace: provide(implementOntology({ release: middle }), {
                    team: implementOntology(accounts, { version, revision: childRev }),
                }),
            }
        );
    const graph = build(make("2.1.2"));
    const lock = JSON.parse(JSON.stringify(lockfile(graph)));
    expect(lock.packages[JSON.stringify(["root", "workspace", "team"])]).toMatchObject({
        ontology: "accounts",
        version: "2.1.2",
    });
    expect(build(make("2.1.2"), { lock })).toEqual(graph);
    expect(build(make("2.1.2", "edited"), { lock }).id).not.toEqual(graph.id);
    expect(() => build(make("2.2.0"), { lock })).toThrow(/lockfile/);
    expect(() => build(make("2.1.2", "stable", "rebuilt"), { lock })).toThrow(/lockfile/);
    expect(() => build(make("3.0.0"))).toThrow(/Unsatisfied version/);
    expect(() => build(make("2.2.0-alpha"))).toThrow(/Unsatisfied version/);
    expect(() => build(make("bad"))).toThrow(/semantic module version/);
    expect(() =>
        buildModule({ ontology: home, imports: { team: { ontology: accounts, range: "not a range" } } })
    ).toThrow();
    expect(() =>
        build(provide(implementOntology({ release: middle }), { team: implementOntology(accounts) }))
    ).toThrow(/Unsatisfied version/);
    const other = buildModule({
        ontology: home,
        version: "1.0.0",
        imports: { team: { ontology: accounts, range: "^1.0.0" } },
    });
    expect(other.id).not.toBe(middle.id);
});

test("verifies pinned remote and replica implementations independently from local releases", () => {
    const contract = api;
    const remote = adapter(implementOntology(api, { version: "1.0.0" }), "mock");
    const cache = provide(cachedProxy(contract), { upstream: remote });
    expect(() => build({ ...remote, migrations: [] })).toThrow(/Unexpected implementation/);
    expect(() => build({ ...cache, indexes: [] })).toThrow(/Unexpected implementation/);
    const transitive = build(
        provide(implementOntology(home, { imports: { editor: contract } }), { editor: cache })
    );
    expect(decodeGraph(encodeGraph(transitive))).toEqual(transitive);
    expect(Object.keys(transitive.releases)).toHaveLength(1);
    expect(build(remote).id).not.toEqual(build({ ...remote, version: "2.0.0" }).id);
    const compiled = buildModule({ ontology: home });
    expect(build(compiled)).toEqual(build(implementOntology(home)));
    expect(() => build({ ...cache, ontology: home })).toThrow(/upstream/);
});

test("verifies source bytes, reachability, acyclic bindings and paths even before the graph digest check", () => {
    const graph = build(together);
    const parent = graph.nodes[graph.root]!;
    const replace = (id: string, fields: object) => ({
        ...graph,
        nodes: { ...graph.nodes, [id]: { ...graph.nodes[id], ...fields } },
    });
    const leaf = parent.imports.primary!.target;
    expect(() => verifyGraph(replace(leaf, { imports: { cycle: parent.imports.primary } }))).toThrow(
        /Cyclic|does not match/
    );
    expect(() => verifyGraph(replace(graph.root, { imports: {} }))).toThrow(/Missing module import/);
    expect(() =>
        verifyGraph(replace(graph.root, { imports: { wrong: { target: graph.root, contract: "x" } } }))
    ).toThrow(/path|does not match/);
    expect(() => verifyGraph(replace(graph.root, { exports: {} }))).toThrow(/digest/);
    expect(() => verifyGraph(replace(graph.root, { secret: "invalid" }))).toThrow(/secret/);
    const bundle = Object.values(graph.releases).find((r) => Object.keys(r.artifacts).length)!;
    expect(() =>
        verifyGraph({ ...graph, releases: { ...graph.releases, [bundle.id]: { ...bundle, artifacts: {} } } })
    ).toThrow(/artifact/i);
});

test("lexical references have canonical paths and survive serialization without closures", () => {
    const leaf = implementOntology(data, {
        exports: fields,
        imports: { local: home, other: api },
        functions: directory.functions,
    });
    const assemble = () =>
        provide(app, ({ self }) => {
            const store = directory;
            return { secondary: provide(leaf, { local: self, other: store }), primary: store };
        });
    const graph = build(assemble());
    expect(build(assemble()).id).toBe(graph.id);
    const decoded = decodeGraph(encodeGraph(graph));
    const { primary, secondary } = decoded.nodes[graph.root]!.imports;
    const child = decoded.nodes[secondary!.target]!;
    expect(Object.keys(decoded.nodes)).toHaveLength(3);
    expect(child.imports.local).toMatchObject({ target: graph.root, scope: graph.root });
    expect(child.imports.other).toMatchObject({ target: primary!.target, scope: graph.root });
    expect(() => build(assemble().bindings.secondary)).toThrow(/lexical scope/);
    for (const scope of [secondary!.target, primary!.target, '["unrelated"]'])
        expect(() =>
            verifyGraph({
                ...graph,
                nodes: {
                    ...graph.nodes,
                    [secondary!.target]: {
                        ...child,
                        imports: {
                            ...child.imports,
                            local: { ...child.imports.local, scope },
                        },
                    },
                },
            })
        ).toThrow(/lexical/);
});

test("assembly checks contracts and package versions before invoking trusted build code", () => {
    let builds = 0;
    const client = module({
        imports: { accounts: { ontology: api, range: "^2.0.0" } },
        build({ accounts }) {
            builds++;
            return { client: provide(app, () => ({ primary: accounts, secondary: accounts })) };
        },
    });
    if (false) {
        // @ts-expect-error Module inputs are exhaustive.
        provide(client, {});
        // @ts-expect-error Unknown inputs cannot be injected.
        provide(client, { accounts: directory, unknown: app });
    }
    expect(() => provide(client, { accounts: app })).toThrow(/Incompatible/);
    expect(() => provide(client, { accounts: directory })).toThrow(/Unsatisfied/);
    expect(builds).toBe(0);
    const valid = provide(client, {
        accounts: implementOntology(directory.ontology, { ...directory, version: "2.4.0" }),
    });
    const graph = build(valid.client);
    expect(Object.keys(graph.nodes)).toHaveLength(2);
    expect(builds).toBe(1);
});

test("combining an implementation cannot acquire a private authority or discard a separate store", () => {
    const store = implementOntology(data, { functions: directory.functions });
    const exposed = projected(store, fields);
    const cached = provide(cachedProxy(api), { upstream: exposed });
    const remote = adapter(implementOntology(api), "external");
    for (const part of [exposed, cached, remote, directory, owned(store)]) {
        expect(() => owned(compose({ id: "app", imports: { part } }))).toThrow(/unplaced|project/);
    }
    expect(() =>
        owned(compose({ ontology: { ...data, id: "app", objectTypes: [] }, imports: { store } }))
    ).toThrow(/surface/);
    const combined = owned(
        compose({
            ontology: { ...data, id: "app" },
            imports: { store: implementOntology(store.ontology, { ...store, revision: "first" }) },
        })
    );
    expect(combined.components?.store?.revision).toBe("first");
});

test("assembly inputs preserve the typed contract across a composed export", () => {
    const consumer = module({
        imports: { source: data },
        build({ source }) {
            return { home: compose({ id: "app", imports: { source } }) };
        },
    });
    const assembled = provide(consumer, {
        source: implementOntology(data, { functions: directory.functions }),
    });
    type Model = typeof assembled.home.ontology.Type;
    expectTypeOf<keyof Model["objectTypes"]>().toEqualTypeOf<"Entry">();
    expect(build(assembled.home).releases).toBeDefined();
});

test("a module can project a supplied implementation, release or placed release with the same contract", () => {
    const pkg = module({
        imports: { source: data },
        build({ source }) {
            const preview = projected(source, fields);
            if (false) {
                // @ts-expect-error The projection keeps the contract's property names.
                projected(source, { objectTypes: { Entry: ["id", "secret"] } });
            }
            return { preview };
        },
    });
    const local = implementOntology(data, { functions: directory.functions });
    const release = buildModule(local);
    const expected = projected(data, fields);
    for (const source of [local, release, { release }]) {
        const { preview } = provide(pkg, { source });
        const app = compose({ id: "preview", imports: { preview } });
        type Model = typeof app.ontology.Type;
        expectTypeOf<keyof Model["objectTypes"]["Entry"]["properties"]>().toEqualTypeOf<"id" | "text">();
        const graph = decodeGraph(encodeGraph(build(preview)));
        expect(nodeContract(graph).ontology).toEqual(expected);
    }
    const publicOnly = projected({ release }, fields);
    expect(() => {
        // @ts-expect-error A second projection cannot regain the original private field.
        projected(publicOnly, { objectTypes: { Entry: ["id", "internal"] } });
    }).toThrow(/Unknown/);
});

test("assembly checks egress and ontology requirements before constructing exports", () => {
    let built = 0;
    const importer = module({
        imports: { network: s.egressReference(), directory: api },
        build({ network, directory }) {
            expectTypeOf(network).toEqualTypeOf<EgressInput>();
            built++;
            return {
                directory,
                adapter: provide(adapter(api, { imports: { rpc: s.egressReference() }, run: "client" }), {
                    rpc: network,
                }),
            };
        },
    });
    const network = egress("https://service.example", { methods: ["POST"], pathPrefix: "/api" });
    if (false) {
        // @ts-expect-error An ontology cannot discharge an egress requirement.
        provide(importer, { network: directory, directory });
        // @ts-expect-error An egress binding cannot discharge an ontology requirement.
        provide(importer, { network, directory: network });
    }
    const assemble = (inputs: unknown) => provide(importer, inputs as never);
    expect(() => assemble({ network: directory, directory })).toThrow(/egress input/);
    expect(() => assemble({ network, directory: network })).toThrow(/ontology input/);
    expect(() => assemble({ network: { ...network, pathPrefix: "../other" }, directory })).toThrow(/prefix/);
    expect(() => assemble({ network, directory, extra: directory })).toThrow(/Unknown/);
    expect(built).toBe(0);
    const linked = provide(importer, { network, directory });
    expect(built).toBe(1);
    const graph = decodeGraph(encodeGraph(build(linked.adapter)));
    expect(graph.nodes[graph.root]!.egress?.rpc).toEqual(network);
});

test("only a handler that imports an outbound grant receives it, with policy bound at issuance", () => {
    const search = s.ontology({
        id: "search",
        functions: {
            find: s.functionSignature({ parameters: { name: s.string() }, returnType: s.string() }),
            other: s.functionSignature({ parameters: {}, returnType: s.string() }),
        },
    });
    const service = module({
        imports: { lookup: s.egressReference() },
        build({ lookup }) {
            const config = provide(
                implementOntology(search, {
                    functions: {
                        find: {
                            imports: { lookup: s.egressReference() },
                            run: { javascript: "export default () => 'ok'" },
                        },
                        other: { javascript: "export default () => 'a'" },
                    },
                }),
                { lookup }
            );
            provide(
                implementOntology(search, {
                    functions: {
                        find: {
                            imports: { lookup: s.egressReference() },
                            run: async ({ name }, { env, egress }) => {
                                expectTypeOf<keyof typeof env>().toEqualTypeOf<"lookup">();
                                // @ts-expect-error Cannot open an undeclared sibling grant.
                                await egress.open(env.other);
                                const http = await egress.open(env.lookup);
                                return (await http.fetch("/api/search?name=" + name)).text();
                            },
                        },
                        other: (_, { env }) => {
                            // @ts-expect-error Only find has this grant.
                            return env.lookup;
                        },
                    },
                }),
                { lookup }
            );
            return { config };
        },
    });
    const grant = egress("https://directory.example", { pathPrefix: "/api/search" });
    const { config } = provide(service, { lookup: grant });
    const g = decodeGraph(encodeGraph(build(config)));
    expect(g.nodes[g.root]?.egress?.lookup).toEqual(
        egress("https://directory.example", { pathPrefix: "/api/search" })
    );
    const release = Object.values(g.releases)[0]!.manifest;
    expect(release.implementation.functions.find?.imports).toEqual({
        lookup: expect.objectContaining({ kind: "egressReference" }),
    });
    expect(release.implementation.functions.other?.imports).toBeUndefined();
    const other = egress("https://other.example", { methods: ["POST"] });
    const next = build(provide(service, { lookup: other }).config);
    expect(next.nodes[next.root]?.egress?.lookup).toEqual(other);
    expect(next.nodes[next.root]).not.toEqual(g.nodes[g.root]);
});

test("a router travels with the deployment, is pinned by review, and sees only public operations", () => {
    const { exports: _selection, ...authority } = directory;
    const routes = router(data, { "/audits": { function: "audit" } });
    const app = build({ ...authority, router: routes });
    const restored = decodeGraph(encodeGraph(app));
    expect(restored.nodes[restored.root]?.router).toEqual(routes);
    expect(app.id).not.toBe(build(authority).id);
    expect(() =>
        build(
            { ...authority, router: router(data, { "/moved": { function: "audit" } }) },
            { lock: lockfile(app) }
        )
    ).toThrow(/lock/i);
    expect(() => build({ ...directory, router: routes })).toThrow(/function/);
    expect(() => build({ ...authority, router: { ...routes, ontology: "other" } })).toThrow(/match/);

    const replaceRoutes = (routes: unknown) =>
        verifyGraph({
            ...app,
            nodes: { [app.root]: { ...app.nodes[app.root], router: { ontology: data.id, routes } } },
        });
    expect(() => replaceRoutes({ "/audits": { function: "unknown" } })).toThrow(/function/);
    expect(() => replaceRoutes({ "/audits": { function: "audit", callback: true } })).toThrow();
    expect(() => replaceRoutes({ "/audits": { function: "audit", method: "GET" } })).toThrow(/GET/);
    expect(() => replaceRoutes({ "/moved": { function: "audit" } })).toThrow(/digest/);
});

test("a named adapter derives its dynamic ontology ID only when the contract is omitted", () => {
    const code = { javascript: "export default () => {}" };
    const options = { imports: { api: s.egressReference() } };
    const inferred = adapter({ imports: options.imports, run: code });
    // @ts-expect-error A standalone adapter needs its own contract.
    expect(() => build(inferred)).toThrow(/ID or a named export/);
    const explicit = build({ exports: { crm: adapter("crm", { imports: options.imports, run: code }) } });
    const graph = build({ exports: { crm: inferred } }, { lock: lockfile(explicit) });
    expect(graph).toEqual(explicit);
    expect(nodeContract(graph).ontology.id).toBe("crm");
    const declared = build({
        exports: {
            crm: adapter("directory", code),
            records: adapter(s.ontology({ id: "items" }), code),
        },
    });
    expect(nodeContract(declared, declared.outputs!.crm).ontology.id).toBe("directory");
    expect(nodeContract(declared, declared.outputs!.records).id).toBe(
        contractId(s.ontology({ id: "items" }))
    );
});

test("named packages pin every dependency of each root, including the first, independent of export order", () => {
    const profile = implementOntology(home, { version: "1.0.0" });
    const code = { javascript: "export default () => {}" };
    const crm = adapter("crm", code);
    const graph = build({ exports: { profile, crm } });
    const lock = lockfile(graph);
    expect(graph.outputs).toEqual({
        crm: JSON.stringify(["exports", "crm"]),
        profile: JSON.stringify(["exports", "profile"]),
    });
    expect(lock.outputs).toEqual(graph.outputs);
    const unbound = moduleFingerprint({
        root: graph.root,
        nodes: graph.nodes,
        releases: Object.keys(graph.releases).sort(),
    });
    expect(() => verifyGraph({ ...graph, id: unbound })).toThrow(/digest/);
    expect(graph.root).toEqual(graph.outputs!.crm);
    expect(nodeContract(graph, graph.outputs!.profile).ontology).toEqual(exportedOntology(home));
    expect(Object.keys(graph.nodes)).toHaveLength(2);
    expect(build({ exports: { crm, profile } }, { lock })).toEqual(graph);
    expect(decodeGraph(encodeGraph(graph), graph.id)).toEqual(graph);
    const changed = adapter("crm", { javascript: "export default () => 1" });
    expect(() => build({ exports: { crm: changed, profile } }, { lock })).toThrow(/lockfile/);
    expect(() =>
        build({ exports: { crm, profile: implementOntology(home, { version: "2.0.0" }) } }, { lock })
    ).toThrow(/lockfile/);
    expect(() => build({ exports: { crm, workspace: profile } }, { lock })).toThrow(/lockfile/);
    const { outputs, ...ordinary } = graph;
    const { crm: first, profile: second } = outputs!;
    expect(() => verifyGraph({ ...graph, root: second })).toThrow(/root/);
    expect(() => verifyGraph({ ...graph, outputs: { crm: second, profile: first } })).toThrow(/path/);
    expect(() => verifyGraph({ ...graph, outputs: { crm: first } })).toThrow(/Unreachable/);
    expect(() => verifyGraph({ ...graph, outputs: {} })).toThrow(/at least one/);
    expect(() => verifyGraph(ordinary)).toThrow(/root/);
    expect(() =>
        verifyGraph({
            ...graph,
            nodes: { ...graph.nodes, [first!]: { ...graph.nodes[first!]!, version: "1.1.0" } },
        })
    ).toThrow(/digest/);
    expect(() => build({ exports: { profile, duplicate: profile } })).toThrow(/distinct/);
    expect(() => build({ exports: { crm: adapter("crm", "trusted") } })).toThrow(
        /host adapter|ontology reference/
    );
    expect(() =>
        build({
            exports: {
                profile,
                crm: provide(adapter("crm", { imports: { api: s.egressReference() }, run: code }), {
                    api: egress("https://crm.example"),
                }),
            },
        })
    ).toThrow(/egress/);
    const nested = build({ exports: { crm, app: together } });
    expect(decodeGraph(encodeGraph(nested), nested.id)).toEqual(nested);
    expect(Object.keys(nested.nodes)).toHaveLength(3);
    expect(() => build({ exports: {} })).toThrow(/at least one/);
    const ignoredGrant = { exports: { profile }, grants: { api: egress("https://crm.example") } };
    expect(() => build(ignoredGrant)).toThrow(/only/);
});

test("fixed inputs are data validated against the packaged signature, never caller-supplied grants", () => {
    const input = adapter(home, { imports: { catalog: s.string() }, run: "directory" });
    const service = egress("https://directory.example");
    // @ts-expect-error A deployment cannot convert a scalar parameter into outbound access.
    expect(() => build(provide(input, { catalog: service }))).toThrow(/input values/);
    const typed = implementOntology(data, {
        functions: {
            audit: { imports: { scale: s.integer() }, run: { javascript: "export const audit = () => 1" } },
        },
    });
    const original = build(provide(typed, { scale: 0 }));
    const release = Object.values(original.releases)[0]!;
    const pulled = implementOntology({ release });
    expect(build(provide(pulled, { scale: 0 }))).toEqual(original);
    expect(() => build(provide(pulled, { scale: service }))).toThrow(/input values/);
    const forged = structuredClone(original);
    const inputs = forged.nodes[forged.root]!.constants!;
    Object.assign(inputs.signature.imports[0]!, { type: s.string().ir });
    Object.assign(inputs.values, { scale: "0" });
    expect(() => verifyGraph(forged)).toThrow(/declared handler input/);
    const authority = adapter(home, { imports: { api: s.egressReference() }, run: "directory" });
    const misplaced = structuredClone(build(provide(authority, { api: service })));
    Object.assign(misplaced.nodes[misplaced.root]!, {
        constants: {
            signature: {
                ...inputs.signature,
                imports: [{ name: "api", displayName: "api", type: s.egressReference("api").ir }],
            },
            values: { api: { egress: "api" } },
        },
    });
    expect(() => verifyGraph(misplaced)).toThrow(/constant/);
});
