import {
    defineModule,
    exportedOntology,
    provide,
    replicated,
    schema as s,
    shared,
} from "@party-stack/ontology-spec";
import { expect, test } from "vite-plus/test";
import {
    build,
    buildModule,
    contractId,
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
const app = defineModule({ ontology: home, key: ["tenant"], imports: { primary: api, secondary: api } });
const both = provide(app, { primary: directory, secondary: directory });
const sharedOffice = shared("staff", directory);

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
    const common = build(provide(app, { primary: sharedOffice, secondary: sharedOffice }));
    expect(common.id).not.toEqual(graph.id);
    expect(Object.keys(common.nodes)).toHaveLength(2);
    const edges = common.nodes[common.root]!.imports;
    expect(edges.primary).toEqual(edges.secondary);
    expect(() => decodeGraph(encodeGraph(common), graph.id)).toThrow(/identity/);
    expect(() =>
        build(
            provide(app, {
                primary: sharedOffice,
                secondary: shared("staff", { ...directory, revision: "changed" }),
            })
        )
    ).toThrow(/Conflicting/);
});

test("a packaged implementation keeps its digest when selections, exports and edges are supplied", () => {
    const { exports: selection, ...source } = directory;
    const release = buildModule(source);
    const leaf = defineModule({ release, exports: selection });
    const parent = buildModule({ ontology: home });
    const root = defineModule({ release: parent, key: ["tenant"], imports: app.imports });
    const graph = build(provide(root, { primary: leaf, secondary: leaf }));
    expect(graph).toEqual(build(both));
    expect(Object.keys(graph.releases)).toHaveLength(2);
    expect(graph.releases[release.id]).toEqual(release);
    const keyed = build(defineModule({ release, params: { document: s.string() }, exports: selection }));
    expect(nodeContract(keyed).id).toBe(contractId({ ontology: api, params: { document: s.string() } }));
    expect(keyed.releases[release.id]).toEqual(release);
    // @ts-expect-error A packaged module gets key types from its release.
    defineModule({ release: parent, key: ["unknown"] });
    // @ts-expect-error Can't override an immutable leaf's implementation.
    expect(() => build(defineModule({ release, functions: {} }))).toThrow(/packaged release/);
    // @ts-expect-error Exports must exist on the packaged ontology.
    defineModule({ release, exports: { functions: ["unknown"] } });
});

test("rejects unresolved, wider, differently named, or differently parameterized implementations", () => {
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
        build(
            provide(app, { primary: { ...directory, params: { owner: s.integer() } }, secondary: directory })
        )
    ).toThrow(/Incompatible/);
    expect(() => build({ ...app, bindings: both.bindings, key: ["missing"] })).toThrow(/instance key/);
    expect(() => build({ ...app, bindings: both.bindings, key: ["user", "user"] })).toThrow(/distinct/);
});

test("verifies pinned remote and replica implementations independently from local releases", () => {
    const contract = { ontology: api, params: { doc: s.integer() } };
    const remote = { ...contract, provider: { name: "files", version: "v1" } };
    const cache = provide(replicated(contract), { upstream: remote });
    expect(() => build({ ...remote, migrations: [] })).toThrow(/Unexpected implementation/);
    expect(() => build({ ...cache, indexes: [] })).toThrow(/Unexpected implementation/);
    const mixed = { ...remote, provider: { ...remote.provider, kind: "owned" } };
    expect(() => build(mixed)).toThrow(/kind/);
    const transitive = build(
        provide(defineModule({ ontology: home, imports: { editor: contract } }), { editor: cache })
    );
    expect(decodeGraph(encodeGraph(transitive))).toEqual(transitive);
    expect(Object.keys(transitive.releases)).toHaveLength(1);
    expect(build(remote).id).not.toEqual(
        build({ ...remote, provider: { ...remote.provider, version: "v2" } }).id
    );
    const compiled = buildModule({ ontology: home });
    expect(build(compiled)).toEqual(build(defineModule({ ontology: home })));
    expect(() => build({ ...cache, ontology: home })).toThrow(/upstream/);
});

test("verifies source bytes, reachability, acyclic bindings and paths even before the graph digest check", () => {
    const graph = build(provide(app, { primary: sharedOffice, secondary: sharedOffice }));
    const parent = graph.nodes[graph.root]!;
    const replace = (id: string, fields: object) => ({
        ...graph,
        nodes: { ...graph.nodes, [id]: { ...graph.nodes[id], ...fields } },
    });
    const leaf = parent.imports.primary!.target;
    expect(() => verifyGraph(replace(leaf, { imports: { cycle: parent.imports.primary } }))).toThrow(
        /Cyclic/
    );
    expect(() => verifyGraph(replace(graph.root, { imports: {} }))).toThrow(/Unreachable/);
    expect(() =>
        verifyGraph(replace(graph.root, { imports: { wrong: { target: graph.root, contract: "x" } } }))
    ).toThrow(/path/);
    expect(() => verifyGraph(replace(graph.root, { key: [["user"]] }))).toThrow(/digest/);
    expect(() => verifyGraph(replace(graph.root, { secret: "invalid" }))).toThrow(/secret/);
    const bundle = Object.values(graph.releases).find((r) => Object.keys(r.artifacts).length)!;
    expect(() =>
        verifyGraph({ ...graph, releases: { ...graph.releases, [bundle.id]: { ...bundle, artifacts: {} } } })
    ).toThrow(/artifact/i);
});
