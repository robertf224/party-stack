import {
    type AdapterModule,
    adapter,
    cachedProxy,
    egress,
    implementOntology,
    parentObject,
    provide,
    schema as s,
} from "@party-stack/ontology-spec";
import { expect, test } from "vite-plus/test";
import {
    build,
    contractId,
    decodeGraph,
    encodeGraph,
    implementationInputs,
    lockfile,
    nodeContract,
    validateInstallable,
} from "./index.js";

const schema = s.ontology({ id: "directory" });
const code = { javascript: "export default () => {}" };
const options = {
    imports: { api: s.egressReference(), edition: s.string() },
};
const wrap = (upstream: AdapterModule) => provide(cachedProxy(schema), { upstream });

test("a packaged cache discovers its upstream contract and receives its exact inputs", () => {
    const adapterImpl = adapter("directory", { imports: options.imports, run: code });
    const pkg = {
        exports: { data: wrap(adapterImpl), other: implementOntology(s.ontology({ id: "other" })) },
    };
    const first = build(pkg);
    const graph = decodeGraph(encodeGraph(first), first.id);
    validateInstallable(graph);
    const id = graph.outputs!.data!;
    expect(nodeContract(graph, id).id).not.toBe(contractId(schema));
    const inputs = implementationInputs(graph, id);
    expect(inputs?.imports.map(({ name }) => name)).toEqual(["api", "edition"]);
    expect(inputs?.imports[0]).not.toHaveProperty("limits");
    expect(implementationInputs(graph, graph.outputs!.other!)).toBeUndefined();
    expect(build(pkg, { lock: lockfile(graph) })).toEqual(graph);
    expect(() =>
        build(
            {
                exports: {
                    ...pkg.exports,
                    data: wrap(
                        adapter("directory", {
                            imports: options.imports,
                            run: { javascript: "export default () => 1" },
                        })
                    ),
                },
            },
            { lock: lockfile(graph) }
        )
    ).toThrow(/lockfile/);
});

test("a private dependency cannot grant the package a network destination or host adapter", () => {
    for (const dependency of [
        provide(adapter(schema, { imports: { api: s.egressReference() }, run: code }), {
            api: egress("https://example.org"),
        }),
        adapter(schema, "private"),
    ]) {
        const pkg = wrap(dependency);
        // A trusted deployment may supply either directly. Admitting that
        // deployment as a customer package would bypass import authorization.
        const graph = build(pkg);
        expect(() => validateInstallable(graph)).toThrow(/egress|host adapter/);
        expect(() => build({ exports: { data: pkg } })).toThrow(/egress|host adapter/);
    }
});

test("shared input names agree across private dependencies without merging their authority", () => {
    const root = implementOntology(s.ontology({ id: "catalog" }), {
        imports: { left: schema, right: schema },
    });
    const left = adapter(schema, { imports: options.imports, run: code });
    const pkg = (right: typeof left) => ({ exports: { catalog: provide(root, { left, right }) } });
    const graph = build(pkg(left));
    expect(implementationInputs(graph, graph.root)?.imports).toHaveLength(2);
    const conflicting = adapter(schema, {
        imports: { api: s.egressReference(), edition: s.integer() },
        run: code,
    });
    // @ts-expect-error Mismatched instance argument types are rejected at assembly too.
    expect(() => build(pkg(conflicting))).toThrow(/Conflicting instance inputs for edition/);
});

test("a package can project an object it owns, never the caller's opening object", () => {
    const preview = s.ontology({
        id: "preview",
        objectTypes: {
            Entry: s.objectType({ primaryKey: "id", properties: { id: s.string() } }),
        },
    });
    const catalog = s.ontology({
        id: "catalog",
        objectTypes: {
            Entry: s.objectType({
                primaryKey: "id",
                properties: { id: s.string(), preview: s.ontologyReference(preview) },
            }),
        },
    });
    const provider = implementOntology(catalog, { imports: { preview } });
    const pkg = build({
        exports: { catalog: provide(provider, ({ self }) => ({ preview: parentObject(self) })) },
    });
    validateInstallable(decodeGraph(encodeGraph(pkg)));
    const stranger = implementOntology({ ...preview, id: "other" }, { imports: { preview } });
    expect(() =>
        build({ exports: { other: provide(stranger, ({ self }) => ({ preview: parentObject(self) })) } })
    ).toThrow(/parent|reference|object/i);
});
