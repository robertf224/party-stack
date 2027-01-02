import { adapter, implementOntology, provide, schema as s, proxy } from "@party-stack/ontology-spec";
import { createOntology, instantiate } from "@party-stack/ontology-spec/program";
import { expect, test } from "vite-plus/test";
import {
    build,
    contractId,
    checkModuleInputs,
    decodeGraph,
    encodeGraph,
    module,
    moduleSignature,
    nodeContract,
} from "./index.js";

const empty = s.ontology({ id: "directory" });
const directory = s.ontology({
    id: "directory",
    objectTypes: { Person: s.objectType({ primaryKey: "id", properties: { id: s.string() } }) },
});
const code = { javascript: "export default () => {}" };
const unknown = adapter("directory", code);

test("a dynamic module export accepts static or discovered schemas, while an actual empty schema is pinned", () => {
    const open = moduleSignature({ exports: { directory: s.ontologyReference() } });
    const pinned = moduleSignature({ exports: { ontology: empty } });
    expect(open.exports.directory.target).toBe("directory");
    expect(pinned.exports.ontology.target).toEqual(empty);
    const inputs = module({
        imports: { open, pinned, account: s.ontologyReference(empty) },
        build: ({ open, pinned, account }) => ({ open, pinned, account }),
    });
    const defaults = { open: unknown, pinned: implementOntology(empty), account: adapter(empty, code) };
    expect(provide(inputs, defaults).open).toBeDefined();
    const ir = JSON.parse(JSON.stringify(inputs.signature));
    expect(ir.imports[0]).not.toHaveProperty("contract");
    expect(ir.imports[1].contract).toBe(contractId(empty));
    expect(checkModuleInputs(ir, { ...defaults, open: implementOntology(directory) }).open).toBeDefined();
    for (const patch of [
        { open: adapter("other", code) },
        { open: adapter("directory", { imports: { hidden: s.string() }, run: code }) },
        { account: unknown },
        { account: open },
        { account: provide(proxy(empty), { upstream: unknown }) },
        { account: provide(proxy(empty), { upstream: open }) },
        { pinned: unknown },
        { pinned: implementOntology(directory) },
    ])
        expect(() => checkModuleInputs(ir, { ...defaults, ...patch })).toThrow(/Incompatible/);
});

test("proxying a discovered schema cannot satisfy an empty static contract", () => {
    const app = s.ontology({
        id: "app",
        objectTypes: {
            Source: s.objectType({
                primaryKey: "id",
                properties: { id: s.string(), handle: s.ontologyReference() },
            }),
        },
        actionTypes: ({ createObject }) => ({
            add: s.actionType({
                parameters: { id: s.string() },
                program: ({ id }) => [createObject("Source", { id, handle: createOntology(unknown) })],
            }),
        }),
    });
    const consumer = implementOntology(app);
    const requiresEmpty = implementOntology(app, { imports: { directory: empty } });
    const slot = moduleSignature({ exports: { directory: s.ontologyReference() } });
    const dynamic = nodeContract(build(unknown)).id;
    expect(dynamic).not.toBe(contractId(empty));
    for (const directory of [
        unknown,
        slot,
        provide(proxy(empty), { upstream: unknown }),
        provide(proxy(empty), { upstream: slot }),
    ]) {
        const linked = decodeGraph(encodeGraph(build(provide(consumer, { directory }))));
        expect(linked.nodes[linked.root]!.imports.directory?.contract).toBe(dynamic);
        expect(() => build(provide(requiresEmpty, { directory }))).toThrow(/contract|match|signature/);
    }
    expect(build(provide(requiresEmpty, { directory: implementOntology(empty) })).root).toBeDefined();
});

test("optional and required input names agree across provision and instance allocation", () => {
    const imports = { region: s.string(), label: s.optional(s.string()) };
    const app = module({ imports, build: (inputs) => inputs });
    const selected = moduleSignature({ imports, exports: { ontology: directory } });
    const one = provide(app, { region: "west" });
    const fixed = adapter(directory, { imports: imports, run: code });
    expect(one).toEqual({ region: "west" });
    expect(() => checkModuleInputs(app.signature, { label: "Office" })).toThrow(
        /Missing module input region/
    );
    const owner = s.ontology({
        id: "locations",
        objectTypes: {
            Office: s.objectType({
                primaryKey: "id",
                properties: { id: s.string(), handle: s.ontologyReference(directory) },
            }),
        },
        actionTypes: ({ createObject }) => ({
            add: s.actionType({
                parameters: { id: s.string(), provider: s.moduleReference(selected) },
                program: ({ id, provider }) => {
                    // @ts-expect-error The required field is still checked for late allocation.
                    instantiate(provider, { label: "Office" });
                    // @ts-expect-error A fixed implementation takes the same required field.
                    createOntology(fixed, {});
                    return [
                        createObject("Office", {
                            id,
                            handle: instantiate(provider, { region: id }).ontology,
                        }),
                        createObject("Office", {
                            id: "other",
                            handle: createOntology(fixed, { region: id }),
                        }),
                    ];
                },
            }),
        }),
    });
    expect(owner.actionTypes).toHaveLength(1);
});
