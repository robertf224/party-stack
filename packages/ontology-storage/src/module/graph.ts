import { exportedOntology, immutableDefinition, validate } from "@party-stack/ontology-spec";
import { OntologyIRSchema, TypeDefSchema } from "@party-stack/ontology-spec/effect";
import { referenceTargets, resolveType } from "@party-stack/ontology-spec/utils";
import { Schema } from "effect";
import { ontologyDefinitionContractSignature } from "../definition.js";
import { decodeValue, encodeValue } from "../storage/values.js";
import { planComposition, type CompositionPlan } from "./composition.js";
import { fingerprint } from "./identity.js";
import { buildModule, verifyRelease } from "./release.js";
import type {
    ModuleContract,
    ModuleNode,
    ModuleParameters,
    ModuleProvider,
    ModuleRelease,
    OntologyIR,
    TypeDef,
} from "@party-stack/ontology-spec";

const text = Schema.NonEmptyString;
const names = Schema.Array(text);
const surface = Schema.Struct({
    objectTypes: Schema.optional(Schema.Union([names, Schema.Record(text, names)])),
    linkTypes: Schema.optional(names),
    actionTypes: Schema.optional(names),
    functions: Schema.optional(names),
    types: Schema.optional(names),
});
const instance = Schema.Struct({
    implementation: Schema.Union([
        Schema.Struct({
            kind: Schema.Literal("owned"),
            release: text,
            storage: Schema.optional(Schema.Literal("memory")),
        }),
        Schema.Struct({
            kind: Schema.Literal("composed"),
            ontology: OntologyIRSchema,
            fromParent: Schema.optional(text),
        }),
        Schema.Struct({
            kind: Schema.Literal("external"),
            name: text,
            version: text,
            ontology: OntologyIRSchema,
        }),
        Schema.Struct({
            kind: Schema.Literal("replica"),
            ontology: OntologyIRSchema,
        }),
    ]),
    exports: Schema.optional(surface),
    key: Schema.Array(names),
    params: Schema.Record(text, TypeDefSchema),
    imports: Schema.Record(text, Schema.Struct({ target: text, contract: text })),
    references: Schema.optional(Schema.Record(text, text)),
});
const decodeProvider = Schema.decodeUnknownSync(
    Schema.Struct({
        name: text,
        version: text,
    }),
    { onExcessProperty: "error" }
);
const graphSchema = Schema.Struct({
    id: text,
    root: text,
    nodes: Schema.Record(text, instance),
    releases: Schema.Record(text, Schema.Unknown),
});
const decode = Schema.decodeUnknownSync(graphSchema, { onExcessProperty: "error" });
export type ReleaseNode = typeof instance.Type;
export interface ReleaseGraph {
    readonly id: string;
    readonly root: string;
    readonly nodes: Readonly<Record<string, ReleaseNode>>;
    readonly releases: Readonly<Record<string, ModuleRelease>>;
}
const plans = new WeakMap<ReleaseNode, CompositionPlan>();
export function compositionPlan(node: ReleaseNode): CompositionPlan {
    const plan = plans.get(node);
    if (!plan) throw new TypeError("Expected a verified composition.");
    return plan;
}

const root = JSON.stringify(["root"]);
const parameters = (params?: ModuleParameters) =>
    Object.fromEntries(Object.entries(params ?? {}).map(([name, field]) => [name, field.ir]));

/** Match caller-visible signatures independently of provider policy, implementation and storage IDs. */
function signature(ir: OntologyIR, params: Readonly<Record<string, TypeDef>>) {
    return fingerprint({ ontology: ontologyDefinitionContractSignature(ir), params });
}
export function contractId(contract: ModuleContract) {
    return "ontology" in contract
        ? signature(exportedOntology(contract.ontology), parameters(contract.params))
        : signature(exportedOntology(contract), {});
}

export function nodeOntology(graph: ReleaseGraph, node: ReleaseNode): OntologyIR {
    const impl = node.implementation;
    if (impl.kind !== "owned") return impl.ontology;
    const release = Object.hasOwn(graph.releases, impl.release) && graph.releases[impl.release];
    if (!release) throw new TypeError("Unknown release " + impl.release);
    return release.manifest.ontology;
}

type Contract = {
    readonly ontology: OntologyIR;
    readonly params: ReleaseNode["params"];
    readonly id: string;
};
// Only verified deep snapshots can share compiled signatures across requests.
// A caller may mutate an untrusted graph between verification attempts.
const verified = new WeakMap<ReleaseGraph, ReadonlyMap<string, Contract>>();
/** Contains no implementation sources, imports, migration history or authorization policy. */
export function nodeContract(graph: ReleaseGraph, id = graph.root): Contract {
    const known = verified.get(graph)?.get(id);
    if (known) return known;
    const node = Object.hasOwn(graph.nodes, id) && graph.nodes[id];
    if (!node) throw new TypeError("Unknown release node " + id);
    const ir = nodeOntology(graph, node);
    const ontology = exportedOntology(ir, node.exports);
    return { ontology, params: node.params, id: signature(ontology, node.params) };
}

// Separate the reference namespace from every possible string import name.
// A stored handle cannot be redirected by renaming a dependency slot.
type NodePath = (string | null)[];
const referencePath = (parent: NodePath, id: string): NodePath => [...parent, null, id];

function checkKeys(node: ReleaseNode, ir: OntologyIR) {
    const unique = new Set<string>();
    for (const path of node.key) {
        const key = JSON.stringify(path);
        if (!path.length || unique.has(key))
            throw new TypeError("Expected distinct non-empty instance key paths.");
        unique.add(key);
        let type = ir.context?.type;
        for (const part of path) {
            const parent = type ? resolveType(ir, type) : undefined;
            type =
                parent?.kind === "struct"
                    ? parent.value.fields.find((f) => f.name === part)?.type
                    : undefined;
        }
        if (!type || !["string", "boolean", "integer"].includes(resolveType(ir, type).kind))
            throw new TypeError("Invalid instance key " + key);
    }
    for (const [name, type] of Object.entries(node.params)) {
        if (!["string", "boolean", "integer"].includes(type.kind))
            throw new TypeError("Invalid instance parameter " + name);
    }
}

const idOf = (graph: Omit<ReleaseGraph, "id">) =>
    fingerprint({
        root: graph.root,
        nodes: graph.nodes,
        releases: Object.keys(graph.releases).sort(),
    });

/** Verify the complete closure before any code, service or authority is started. */
export function verifyGraph(input: unknown, expectedId?: string): ReleaseGraph {
    if (typeof input === "object" && input !== null && verified.has(input as ReleaseGraph)) {
        const graph = input as ReleaseGraph;
        if (expectedId !== undefined && expectedId !== graph.id)
            throw new TypeError("Unexpected graph root or identity.");
        return graph;
    }
    const decoded = decode(input);
    if (decoded.root !== root || (expectedId !== undefined && expectedId !== decoded.id))
        throw new TypeError("Unexpected graph root or identity.");
    const releases = Object.fromEntries(
        Object.entries(decoded.releases).map(([id, bundle]) => [id, verifyRelease(bundle, id)])
    );
    const graph = immutableDefinition({ ...decoded, releases });
    const used = new Set<string>();
    const done = new Map<string, Contract>();
    const active = new Set<string>();
    function verify(id: string, parent?: OntologyIR): string {
        if (active.has(id)) throw new TypeError("Cyclic module import " + id);
        const checked = done.get(id);
        if (checked) return checked.id;
        active.add(id);
        const node = Object.hasOwn(graph.nodes, id) && graph.nodes[id];
        if (!node) throw new TypeError("Unresolved module import " + id);
        const impl = node.implementation;
        if (impl.kind === "owned") used.add(impl.release);
        const ir = nodeOntology(graph, node);
        const result = validate(ir);
        if (result.kind === "err")
            throw new TypeError("Invalid module " + id + ". " + result.value.map((i) => i.message).join(" "));
        checkKeys(node, ir);
        const contract = Object.freeze(nodeContract(graph, id));
        if (
            impl.kind === "replica" &&
            (Object.keys(node.imports).length !== 1 ||
                node.imports.upstream?.contract !== signature(exportedOntology(ir), node.params))
        )
            throw new TypeError("A replica needs one matching upstream.");
        const path = JSON.parse(id) as NodePath;
        for (const [slot, edge] of Object.entries(node.imports)) {
            const target = JSON.parse(edge.target) as unknown;
            const shared =
                Array.isArray(target) &&
                target.length === 2 &&
                target[0] === "shared" &&
                typeof target[1] === "string" &&
                target[1].trim() &&
                JSON.stringify(target) === edge.target;
            if (!shared && edge.target !== JSON.stringify([...path, slot]))
                throw new TypeError("Invalid module instance path for " + slot);
            if (verify(edge.target) !== edge.contract)
                throw new TypeError("Incompatible module contract for " + slot + " at " + id);
        }
        if (impl.kind === "composed") {
            const inputs = Object.entries(node.imports).map(([name, edge]) => {
                const input = done.get(edge.target)!;
                if (Object.keys(input.params).length)
                    throw new TypeError("A source must select one instance.");
                return [name, input.ontology] as const;
            });
            plans.set(node, planComposition(ir, inputs, impl.fromParent, parent));
        }
        // Replicas and compositions follow the source which owns the property.
        const expected =
            impl.kind === "replica" || impl.kind === "composed"
                ? new Set<string>()
                : referenceTargets(contract.ontology);
        for (const [ontology, target] of Object.entries(node.references ?? {})) {
            if (!expected.delete(ontology) || target !== JSON.stringify(referencePath(path, ontology)))
                throw new TypeError("Unexpected reference target " + ontology);
            verify(target, contract.ontology);
            const child = done.get(target)!;
            if (child.ontology.id !== ontology || Object.keys(child.params).length)
                throw new TypeError(
                    "A reference selects one instance of " + ontology + " without extra parameters."
                );
        }
        if (expected.size) throw new TypeError("Missing reference target " + [...expected].join(", "));
        active.delete(id);
        done.set(id, contract);
        return contract.id;
    }
    verify(root);
    if (done.size !== Object.keys(graph.nodes).length || used.size !== Object.keys(releases).length)
        throw new TypeError("Unreachable node or release.");
    if (idOf(graph) !== graph.id) throw new TypeError("Release graph digest mismatch.");
    verified.set(graph, done);
    return graph;
}

/** Each use gets a stable path. Only an explicit shared name can merge two paths.
 * Identical executable bundles are stored once regardless of the number of instances. */
export function build(module: ModuleNode | ModuleRelease): ReleaseGraph {
    const nodes = new Map<string, ReleaseNode>();
    const releases = new Map<string, ModuleRelease>();
    const active = new Set<ModuleNode>();
    function owned(input: ModuleRelease, storage?: "memory"): ReleaseNode["implementation"] {
        const release = verifyRelease(input);
        releases.set(release.id, release);
        return { kind: "owned", release: release.id, ...(storage !== undefined && { storage }) };
    }
    function visit(provider: ModuleProvider, path: NodePath): string {
        const current = "shared" in provider ? ["shared", provider.shared] : path;
        const id = JSON.stringify(current);
        const value = "shared" in provider ? provider.module : provider;
        let node: ReleaseNode;
        if ("manifest" in value) {
            node = { implementation: owned(value), key: [], params: {}, imports: {} };
        } else {
            if (active.has(value)) throw new TypeError("Cyclic module import " + id);
            active.add(value);
            const {
                imports,
                bindings,
                references,
                key,
                params,
                exports: selection,
                storage,
                ...source
            } = value as ModuleNode & { storage?: "memory" };
            const targets = new Map<string, string>();
            for (const child of references ?? []) {
                const ir =
                    "manifest" in child
                        ? child.manifest.ontology
                        : "release" in child
                          ? child.release.manifest.ontology
                          : child.ontology;
                if (!ir.id || targets.has(ir.id))
                    throw new TypeError("Missing or duplicate reference target ID " + ir.id);
                targets.set(ir.id, visit(child, referencePath(current, ir.id)));
            }
            for (const slot of Object.keys(bindings ?? {}))
                if (!Object.hasOwn(imports ?? {}, slot)) throw new TypeError("Unexpected binding " + slot);
            const edges = Object.entries(imports ?? {}).map(([slot, contract]) => {
                const child = Object.hasOwn(bindings ?? {}, slot) && bindings?.[slot];
                if (!child) throw new TypeError("Missing module import " + [...current, slot].join("."));
                return [
                    slot,
                    { target: visit(child, [...current, slot]), contract: contractId(contract) },
                ] as const;
            });
            let implementation: ReleaseNode["implementation"];
            if ("release" in source) {
                if (Object.keys(source).some((k) => k !== "release"))
                    throw new TypeError("Unexpected implementation options for a packaged release.");
                implementation = owned(source.release, storage);
            } else if ("compose" in source) {
                if (
                    storage !== undefined ||
                    Object.keys(source).some((k) => k !== "ontology" && k !== "compose") ||
                    Object.keys(source.compose).some((k) => k !== "fromParent")
                )
                    throw new TypeError("Unexpected options for a composition.");
                implementation = { kind: "composed", ontology: source.ontology, ...source.compose };
            } else if ("provider" in source || "replica" in source) {
                const kind = "provider" in source ? "provider" : "replica";
                if (storage !== undefined || Object.keys(source).some((k) => k !== "ontology" && k !== kind))
                    throw new TypeError("Unexpected implementation options for " + kind);
                if ("provider" in source) {
                    implementation = {
                        kind: "external",
                        ...decodeProvider(source.provider),
                        ontology: source.ontology,
                    };
                } else {
                    if (source.replica !== "cache") throw new TypeError("Unknown replica mode.");
                    implementation = { kind: "replica", ontology: source.ontology };
                }
            } else implementation = owned(buildModule(source), storage);
            node = {
                implementation,
                key: (key ?? []).map((k) => (typeof k === "string" ? [k] : k)),
                params: parameters(params),
                imports: Object.fromEntries(edges),
                ...(targets.size && { references: Object.fromEntries(targets) }),
                ...(selection && {
                    exports: Schema.decodeUnknownSync(surface, { onExcessProperty: "error" })(selection),
                }),
            };
            active.delete(value);
        }
        const previous = nodes.get(id);
        if (previous && fingerprint(previous) !== fingerprint(node))
            throw new TypeError("Conflicting shared module " + id);
        nodes.set(id, node);
        return id;
    }
    visit(module, ["root"]);
    const graph = { root, nodes: Object.fromEntries(nodes), releases: Object.fromEntries(releases) };
    return verifyGraph({ ...graph, id: idOf(graph) });
}

export const encodeGraph = (graph: ReleaseGraph) => encodeValue(verifyGraph(graph));
export const decodeGraph = (text: string, expectedId?: string) => verifyGraph(decodeValue(text), expectedId);
