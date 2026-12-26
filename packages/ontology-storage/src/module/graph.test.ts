import {
    adapter,
    defineModule,
    exportedOntology,
    provide,
    cachedProxy,
    schema as s,
} from "@party-stack/ontology-spec";
import { expect, test } from "vite-plus/test";
import {
    build,
    buildModule,
    contractId,
    lockfile,
    decodeGraph,
    encodeGraph,
    nodeContract,
    verifyGraph,
} from "./index.js";

const home = s.ontology({
    id: "workspace",
    context: { type: s.struct({ tenant: s.string(), user: s.string() }) },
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
const directory = defineModule({
    ontology: data,
    exports: fields,
    functions: { audit: { javascript: "export const audit = () => 12" } },
});
const api = exportedOntology(data, fields);
const app = defineModule({ ontology: home, imports: { primary: api, secondary: api } });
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

    const reader = defineModule({ ontology: home, imports: { cache: home } });
    expect(() =>
        build(
            provide(reader, ({ self }) => ({
                cache: provide(cachedProxy(home), { upstream: self }),
            }))
        )
    ).toThrow(/lexical scope/);
    const dependent = defineModule({ ...directory, imports: { parent: home } });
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
    const leaf = defineModule({ release, exports: selection });
    const parent = buildModule({ ontology: home, imports: app.imports });
    const root = defineModule({ release: parent });
    const graph = build(provide(root, { primary: leaf, secondary: leaf }));
    expect(graph).toEqual(build(both));
    expect(Object.keys(graph.releases)).toHaveLength(2);
    expect(graph.releases[release.id]).toEqual(release);
    expect(nodeContract(build(leaf)).id).toBe(contractId(api));
    // @ts-expect-error The packaged module already pins its dependencies.
    expect(() => build(defineModule({ release: parent, imports: {} }))).toThrow(/packaged release/);
    // @ts-expect-error Can't override an immutable leaf's implementation.
    expect(() => build(defineModule({ release, functions: {} }))).toThrow(/packaged release/);
    // @ts-expect-error Exports must exist on the packaged ontology.
    defineModule({ release, exports: { functions: ["unknown"] } });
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
    const importSpec = { team: { ontology: accounts, version: "^2.1.0" } };
    const middle = buildModule({ ontology: home, version: "1.0.0", imports: importSpec });
    expect(middle.manifest.imports?.team).toEqual({ version: "^2.1.0", contract: contractId(accounts) });
    const make = (version: string, rev = "stable", childRev = "stable") =>
        provide(
            defineModule({
                ontology: s.ontology({ id: "root" }),
                revision: rev,
                imports: { workspace: { ontology: home, version: "~1.0.0" } },
            }),
            {
                workspace: provide(defineModule({ release: middle }), {
                    team: defineModule({ ontology: accounts, version, revision: childRev }),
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
        buildModule({ ontology: home, imports: { team: { ontology: accounts, version: "not a range" } } })
    ).toThrow();
    expect(() =>
        build(provide(defineModule({ release: middle }), { team: defineModule({ ontology: accounts }) }))
    ).toThrow(/Unsatisfied version/);
    const other = buildModule({
        ontology: home,
        version: "1.0.0",
        imports: { team: { ontology: accounts, version: "^1.0.0" } },
    });
    expect(other.id).not.toBe(middle.id);
});

test("verifies pinned remote and replica implementations independently from local releases", () => {
    const contract = api;
    const remote = adapter(defineModule({ ontology: api, version: "1.0.0" }), "mock");
    const cache = provide(cachedProxy(contract), { upstream: remote });
    expect(() => build({ ...remote, migrations: [] })).toThrow(/Unexpected implementation/);
    expect(() => build({ ...cache, indexes: [] })).toThrow(/Unexpected implementation/);
    const transitive = build(
        provide(defineModule({ ontology: home, imports: { editor: contract } }), { editor: cache })
    );
    expect(decodeGraph(encodeGraph(transitive))).toEqual(transitive);
    expect(Object.keys(transitive.releases)).toHaveLength(1);
    expect(build(remote).id).not.toEqual(build({ ...remote, version: "2.0.0" }).id);
    const compiled = buildModule({ ontology: home });
    expect(build(compiled)).toEqual(build(defineModule({ ontology: home })));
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
    const leaf = defineModule({
        ontology: data,
        exports: fields,
        imports: { local: home, other: api },
        functions: directory.functions,
    });
    const assemble = () =>
        provide(app, ({ self }) => {
            const store = defineModule(directory);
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
