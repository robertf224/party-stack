import {
    fixedEgress,
    declaredEgress,
    egressMethods,
    egress,
    exportedOntology,
    immutableDefinition,
    moduleSlots,
    validate,
} from "@party-stack/ontology-spec";
import { OntologyIRSchema } from "@party-stack/ontology-spec/effect";
import { referenceTargets, egressTargets } from "@party-stack/ontology-spec/utils";
import { Schema } from "effect";
import { decodeValue, encodeValue } from "../storage/values.js";
import {
    planComposition,
    verifyParentObject,
    type CompositionPlan,
    type ReferenceOrigin,
} from "./composition.js";
import { fingerprint } from "./identity.js";
import {
    buildModule,
    verifyRelease,
    contractId,
    packageVersion,
    objectSelection,
    versionRange,
    satisfiesModuleVersion,
} from "./release.js";
export { contractId };
import type { ModuleNode, ModuleProvider, ModuleRelease, OntologyIR } from "@party-stack/ontology-spec";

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
            storage: Schema.optional(Schema.Literals(["shared", "memory"])),
        }),
        Schema.Struct({
            kind: Schema.Literal("composed"),
            ontology: OntologyIRSchema,
        }),
        Schema.Struct({
            kind: Schema.Literal("adapter"),
            name: text,
            ontology: OntologyIRSchema,
        }),
        Schema.Struct({
            kind: Schema.Literal("upstream"),
            mode: Schema.Literals(["proxy", "cachedProxy", "replica", "parentObject"]),
            ontology: OntologyIRSchema,
        }),
    ]),
    exports: Schema.optional(surface),
    version: Schema.optional(packageVersion),
    egress: Schema.optional(
        Schema.Record(
            text,
            Schema.Struct({
                destination: text,
                pathPrefix: text,
                methods: Schema.Array(Schema.Literals(egressMethods)),
                webSocket: Schema.optional(Schema.Literal(true)),
                reference: Schema.optional(Schema.Literal(true)),
            })
        )
    ),
    imports: Schema.Record(
        text,
        Schema.Struct({
            target: text,
            scope: Schema.optional(text),
            contract: text,
            version: Schema.optional(versionRange),
            reference: Schema.optional(Schema.Literal(true)),
        })
    ),
});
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
export function nodeOntology(graph: ReleaseGraph, node: ReleaseNode): OntologyIR {
    const impl = node.implementation;
    if (impl.kind !== "owned") return impl.ontology;
    const release = Object.hasOwn(graph.releases, impl.release) && graph.releases[impl.release];
    if (!release) throw new TypeError("Unknown release " + impl.release);
    return release.manifest.ontology;
}

type Contract = {
    readonly ontology: OntologyIR;
    readonly id: string;
};
// Only the first hop can name a private import. Later hops are public
// object properties. Follow the same object owner as the runtime, without
// exposing the names of implementation details like a proxy's upstream.
function verifyEgressPaths(graph: ReleaseGraph, contracts: ReadonlyMap<string, Contract>) {
    const routes = new Map<string, Map<string, Set<string>>>();
    function publicReferences(id: string) {
        const cached = routes.get(id);
        if (cached) return cached;
        const ir = contracts.get(id)!.ontology;
        const targets = new Map<string, Set<string>>();
        for (const object of ir.objectTypes) {
            const slots = referenceTargets({ ...ir, objectTypes: [object] });
            if (!slots.size) continue;
            let owner = graph.nodes[id]!;
            // Activation has already rejected cycles in these fixed bindings.
            while (owner.implementation.kind === "upstream" || owner.implementation.kind === "composed") {
                const input =
                    owner.implementation.kind === "upstream"
                        ? "upstream"
                        : compositionPlan(owner).objects[object.name]!;
                owner = graph.nodes[owner.imports[input]!.target]!;
            }
            for (const slot of slots) {
                const edge = Object.hasOwn(owner.imports, slot) && owner.imports[slot];
                if (!edge || !edge.reference) throw new TypeError("Unknown egress path through " + slot);
                const destinations = targets.get(slot) ?? new Set<string>();
                destinations.add(edge.target);
                targets.set(slot, destinations);
            }
        }
        routes.set(id, targets);
        return targets;
    }
    for (const id of contracts.keys()) {
        const node = graph.nodes[id]!;
        const impl = node.implementation;
        if (impl.kind !== "owned") continue;
        const functions = graph.releases[impl.release]!.manifest.implementation.functions;
        for (const fn of Object.values(functions))
            for (const use of fn.egress ?? []) {
                if (typeof use === "string" || !use.via) continue;
                const [first, ...rest] = use.via;
                const edge = first && Object.hasOwn(node.imports, first) && node.imports[first];
                if (!edge) throw new TypeError("Unknown egress path through " + first);
                let current = new Set([edge.target]);
                for (const slot of rest) {
                    const next = new Set<string>();
                    for (const parent of current) {
                        const targets = publicReferences(parent).get(slot);
                        if (!targets) throw new TypeError("Unknown egress path through " + slot);
                        for (const target of targets) next.add(target);
                    }
                    current = next;
                }
                for (const target of current)
                    if (!egressTargets(contracts.get(target)!.ontology).has(use.reference))
                        throw new TypeError("Missing exported egress reference " + use.reference);
            }
    }
}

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
    return { ontology, id: contractId(ontology) };
}

// Separate the reference namespace from every possible string import name.
// A stored handle cannot be redirected by renaming a dependency slot.
type NodePath = (string | null)[];
const referencePath = (parent: NodePath, id: string): NodePath => [...parent, null, id];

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
    function verify(id: string, origin?: ReferenceOrigin, scopes: readonly string[] = []): string {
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
        const contract = Object.freeze(nodeContract(graph, id));
        if (
            impl.kind === "upstream" &&
            impl.mode !== "parentObject" &&
            (Object.keys(node.imports).length !== 1 || node.imports.upstream?.contract !== contractId(ir))
        )
            throw new TypeError("Expected one matching upstream.");
        if (impl.kind === "upstream" && impl.mode === "replica" && (node.exports || ir.policy))
            throw new TypeError(
                "An intermediate replica requires an already authorized upstream with the same public contract."
            );
        if (impl.kind === "adapter" && !impl.name.trim()) throw new TypeError("Missing adapter name.");
        if (impl.kind === "upstream" && impl.mode === "parentObject") {
            verifyParentObject(ir, origin);
            const entry = node.imports.upstream;
            if (
                Object.keys(node.imports).length !== 1 ||
                !entry ||
                !origin ||
                entry.scope !== origin.node ||
                entry.target !== origin.node
            )
                throw new TypeError("Expected the referring object of the immediate parent.");
        }
        const path = JSON.parse(id) as NodePath;
        const expected =
            impl.kind === "upstream" || impl.kind === "composed" ? new Set<string>() : referenceTargets(ir);
        const manifest = impl.kind === "owned" ? releases[impl.release]!.manifest : undefined;
        if (manifest && node.version !== manifest.version) throw new TypeError("Mismatched module version.");
        const requirements = new Map(Object.entries(manifest?.imports ?? {}));
        const egressProperties =
            impl.kind === "owned" || impl.kind === "adapter" ? egressTargets(ir) : new Set<string>();
        const destinations = fixedEgress(manifest && declaredEgress(manifest.implementation.functions));
        for (const [slot, binding] of Object.entries(node.egress ?? {})) {
            const byRow = egressProperties.delete(slot);
            const checked = egress(binding.destination, binding);
            if (
                (impl.kind !== "owned" && impl.kind !== "adapter") ||
                Object.hasOwn(node.imports, slot) ||
                expected.has(slot) ||
                byRow !== !!binding.reference ||
                (!byRow && !!manifest && !destinations.delete(slot)) ||
                checked.methods.some((method, i) => method !== binding.methods[i])
            )
                throw new TypeError("Invalid egress binding " + slot + ".");
        }
        if (egressProperties.size || destinations.size)
            throw new TypeError("Missing egress binding at " + id);
        for (const [slot, edge] of Object.entries(node.imports)) {
            const ref = expected.delete(slot);
            if (ref !== !!edge.reference) throw new TypeError("Incorrect access to import " + slot);
            const requirement = requirements.get(slot);
            if (
                manifest &&
                ((!ref && !requirement) ||
                    (requirement && requirement.contract !== edge.contract) ||
                    requirement?.version !== edge.version)
            )
                throw new TypeError("Import does not match its release at " + slot);
            requirements.delete(slot);
            const target = JSON.parse(edge.target) as unknown;
            const shared =
                !ref &&
                Array.isArray(target) &&
                target.length === 2 &&
                target[0] === "shared" &&
                typeof target[1] === "string" &&
                target[1].trim() &&
                JSON.stringify(target) === edge.target;
            if (edge.scope !== undefined) {
                // A lexical edge names the enclosing node or a *fixed* direct
                // dependency of that node. Never follow a reference by ID alone.
                const local = edge.scope === id;
                const parent = graph.nodes[edge.scope];
                const sibling =
                    parent &&
                    Object.values(parent.imports).some(
                        (e) => e.target === edge.target && !e.reference && !e.scope
                    );
                if (
                    ref ||
                    shared ||
                    (!local && !scopes.includes(edge.scope)) ||
                    (edge.scope === edge.target ? local : !sibling) ||
                    (impl.kind === "upstream" && (impl.mode === "replica" || impl.mode === "cachedProxy"))
                )
                    throw new TypeError("Invalid lexical scope for " + slot + " at " + id);
                // Its owner verifies the canonical edge. Self can point back
                // into a node we are still linking, so compare its public IR now.
                if (nodeContract(graph, edge.target).id !== edge.contract)
                    throw new TypeError("Incompatible lexical contract for " + slot + " at " + id);
            } else {
                if (
                    !shared &&
                    edge.target !== JSON.stringify(ref ? referencePath(path, slot) : [...path, slot])
                )
                    throw new TypeError("Invalid module instance path for " + slot);
                const detached = shared || (impl.kind === "upstream" && impl.mode !== "proxy");
                const enclosing = ref
                    ? { node: id, ontology: contract.ontology, target: slot }
                    : detached
                      ? undefined
                      : origin;
                if (verify(edge.target, enclosing, detached ? [] : [...scopes, id]) !== edge.contract)
                    throw new TypeError("Incompatible module contract for " + slot + " at " + id);
                if (ref && done.get(edge.target)!.ontology.id !== slot)
                    throw new TypeError("Unexpected reference target " + slot);
            }
            const version = graph.nodes[edge.target]!.version;
            if (!satisfiesModuleVersion(version, edge.version))
                throw new TypeError("Unsatisfied version " + edge.version + " for " + slot + " at " + id);
        }
        if (expected.size || requirements.size) throw new TypeError("Missing module import at " + id);
        if (impl.kind === "composed") {
            const inputs = Object.entries(node.imports).map(([name, edge]) => {
                const input = done.get(edge.target) ?? nodeContract(graph, edge.target);
                return [name, input.ontology] as const;
            });
            plans.set(node, planComposition(ir, inputs));
        }
        active.delete(id);
        done.set(id, contract);
        return contract.id;
    }
    verify(root);
    // A back edge can cross a lazy reference or an import opened from
    // an owned function. Eager compositions and proxies must terminate.
    const ready = new Set<string>();
    function activation(id: string) {
        if (ready.has(id)) return;
        if (active.has(id)) throw new TypeError("Cyclic module activation " + id);
        active.add(id);
        const node = graph.nodes[id]!;
        const impl = node.implementation;
        if (impl.kind !== "owned" && !(impl.kind === "upstream" && impl.mode === "parentObject"))
            for (const edge of Object.values(node.imports)) if (!edge.reference) activation(edge.target);
        active.delete(id);
        ready.add(id);
    }
    for (const id of done.keys()) activation(id);
    verifyEgressPaths(graph, done);
    if (done.size !== Object.keys(graph.nodes).length || used.size !== Object.keys(releases).length)
        throw new TypeError("Unreachable node or release.");
    if (idOf(graph) !== graph.id) throw new TypeError("Release graph digest mismatch.");
    verified.set(graph, done);
    return graph;
}

/** An ordinary binding owns its stable path. Lexical aliases point to that path.
 * Identical executable bundles are stored once regardless of the number of instances. */
export function build(
    module: ModuleNode | ModuleRelease,
    options?: { readonly lock: ModuleLock }
): ReleaseGraph {
    const nodes = new Map<string, ReleaseNode>();
    const surfaces = new Map<string, OntologyIR>();
    const releases = new Map<string, ModuleRelease>();
    const active = new Set<ModuleNode>();
    function owned(
        input: ModuleRelease,
        storage?: "isolated" | "shared" | "memory"
    ): ReleaseNode["implementation"] {
        const release = verifyRelease(input);
        releases.set(release.id, release);
        return {
            kind: "owned",
            release: release.id,
            ...(storage !== undefined && storage !== "isolated" && { storage }),
        };
    }
    const lexical = new Map<symbol, NodePath>();
    function visit(provider: Exclude<ModuleProvider, { lexical: symbol }>, path: NodePath): string {
        const current = "shared" in provider ? ["shared", provider.shared] : path;
        const id = JSON.stringify(current);
        const value = "shared" in provider ? provider.module : provider;
        const definition: ModuleNode = "manifest" in value ? { release: value } : value;
        if (active.has(definition)) throw new TypeError("Cyclic module import " + id);
        active.add(definition);
        const {
            imports,
            bindings,
            scopes,
            version,
            exports: selection,
            storage,
            ...source
        } = definition as ModuleNode & { storage?: "isolated" | "shared" | "memory" };
        for (const scope of scopes ?? []) {
            if (typeof scope !== "symbol" || lexical.has(scope)) throw new TypeError("Invalid module scope.");
            lexical.set(scope, current);
        }
        const { targets, slots, egress, properties } = moduleSlots(definition);
        for (const slot of Object.keys(bindings ?? {}))
            if (!slots.has(slot)) throw new TypeError("Unexpected binding " + slot);
        let implementation: ReleaseNode["implementation"];
        let bundle: ModuleRelease | undefined;
        if ("release" in source) {
            if (
                imports !== undefined ||
                version !== undefined ||
                Object.keys(source).some((k) => k !== "release")
            )
                throw new TypeError("Unexpected implementation options for a packaged release.");
            bundle = source.release;
            implementation = owned(bundle, storage);
        } else if ("compose" in source) {
            if (
                storage !== undefined ||
                Object.keys(source).some((k) => k !== "ontology" && k !== "compose") ||
                source.compose !== true
            )
                throw new TypeError("Unexpected options for a composition.");
            implementation = { kind: "composed", ontology: source.ontology };
        } else if ("adapter" in source || "upstream" in source) {
            const kind = "adapter" in source ? "adapter" : "upstream";
            if (
                storage !== undefined ||
                Object.keys(source).some(
                    (k) => k !== "ontology" && k !== kind && !(kind === "adapter" && k === "egress")
                )
            )
                throw new TypeError("Unexpected implementation options for " + kind);
            implementation =
                "adapter" in source
                    ? { kind: "adapter", name: source.adapter, ontology: source.ontology }
                    : { kind: "upstream", mode: source.upstream, ontology: source.ontology };
        } else {
            const { functions, ...data } = source;
            const artifacts =
                functions &&
                Object.fromEntries(
                    Object.entries(functions).map(([name, value]) => {
                        if (typeof value === "function")
                            throw new TypeError(
                                "Bundle inline function " + name + " before building a release."
                            );
                        return [name, value] as const;
                    })
                );
            bundle = buildModule({
                ...data,
                ...(artifacts && { functions: artifacts }),
                ...(version !== undefined && { version }),
                ...(imports && { imports }),
            });
            implementation = owned(bundle, storage);
        }
        const egressBindings = [...egress].sort().map((slot) => {
            const binding = Object.hasOwn(bindings ?? {}, slot) && bindings?.[slot];
            if (!binding || !("destination" in binding))
                throw new TypeError("Missing egress binding " + slot + ".");
            return [slot, { ...binding, ...(properties.has(slot) && { reference: true as const }) }] as const;
        });
        const edges = [...slots]
            .filter((slot) => !egress.has(slot))
            .sort()
            .map((slot) => {
                const child = Object.hasOwn(bindings ?? {}, slot) && bindings?.[slot];
                if (!child || "destination" in child)
                    throw new TypeError("Missing module import " + [...current, slot].join("."));
                const ref = targets.has(slot);
                if (ref && "shared" in child)
                    throw new TypeError("A reference already selects its own instance.");
                const declared = imports && Object.hasOwn(imports, slot) ? imports[slot] : undefined;
                const required =
                    bundle?.manifest.imports && Object.hasOwn(bundle.manifest.imports, slot)
                        ? bundle.manifest.imports[slot]
                        : undefined;
                let provider = child;
                if ("lexical" in child && child.parentObject) {
                    const object = required?.object ?? (declared && objectSelection(declared)?.object);
                    if (!object)
                        throw new TypeError("Expected a single read-only object import for " + slot + ".");
                    const { context: _context, ...parent } = child.ontology;
                    const ontology = exportedOntology(
                        { ...parent, id: object.id },
                        {
                            objectTypes: { [object.name]: object.properties },
                        }
                    );
                    provider = {
                        ontology,
                        upstream: "parentObject",
                        imports: { upstream: child.ontology },
                        bindings: { upstream: { lexical: child.lexical, ontology: child.ontology } },
                    };
                }
                const scope = "lexical" in provider ? lexical.get(provider.lexical) : undefined;
                if ("lexical" in provider && !scope)
                    throw new TypeError("Binding escaped its lexical scope.");
                const target =
                    "lexical" in provider
                        ? JSON.stringify(provider.slot === undefined ? scope : [...scope!, provider.slot])
                        : visit(provider, ref ? referencePath(current, slot) : [...current, slot]);
                const range =
                    required?.version ?? (declared && "ontology" in declared ? declared.version : undefined);
                const contract =
                    required?.contract ??
                    contractId(declared ?? ("lexical" in child ? child.ontology : surfaces.get(target)!));
                return [
                    slot,
                    {
                        target,
                        ...(scope && { scope: JSON.stringify(scope) }),
                        contract,
                        ...(range !== undefined && { version: range }),
                        ...(ref && { reference: true as const }),
                    },
                ] as const;
            });
        const semver = bundle?.manifest.version ?? version;
        const node: ReleaseNode = {
            implementation,
            ...(semver !== undefined && { version: semver }),
            imports: Object.fromEntries(edges),
            ...(egressBindings.length && { egress: Object.fromEntries(egressBindings) }),
            ...(selection && {
                exports: Schema.decodeUnknownSync(surface, { onExcessProperty: "error" })(selection),
            }),
        };
        active.delete(definition);
        for (const scope of scopes ?? []) lexical.delete(scope);
        const previous = nodes.get(id);
        if (previous && fingerprint(previous) !== fingerprint(node))
            throw new TypeError("Conflicting shared module " + id);
        surfaces.set(
            id,
            exportedOntology(
                implementation.kind === "owned"
                    ? releases.get(implementation.release)!.manifest.ontology
                    : implementation.ontology,
                selection
            )
        );
        nodes.set(id, node);
        return id;
    }
    visit(module, ["root"]);
    const graph = { root, nodes: Object.fromEntries(nodes), releases: Object.fromEntries(releases) };
    const resolved = verifyGraph({ ...graph, id: idOf(graph) });
    if (options && fingerprint(options.lock) !== fingerprint(lockfile(resolved)))
        throw new TypeError("Module lockfile does not match resolved dependencies.");
    return resolved;
}

/** A JSON lockfile pins every dependency, including private transitive
 * imports and shared instances. Root-only implementation edits keep it valid. */
export interface ModuleLock {
    readonly format: 1;
    readonly packages: Readonly<
        Record<
            string,
            {
                readonly ontology?: string;
                readonly version?: string;
                readonly resolution?: string;
                readonly egress?: ReleaseNode["egress"];
                readonly imports: Readonly<Record<string, string>>;
            }
        >
    >;
}
export function lockfile(input: ReleaseGraph): ModuleLock {
    const graph = verifyGraph(input);
    return immutableDefinition({
        format: 1,
        packages: Object.fromEntries(
            Object.keys(graph.nodes)
                .sort()
                .map((id) => {
                    const node = graph.nodes[id]!;
                    const ontology = nodeOntology(graph, node).id;
                    return [
                        id,
                        {
                            ...(ontology && { ontology }),
                            ...(id !== graph.root && {
                                ...(node.version && { version: node.version }),
                                resolution: fingerprint(node),
                            }),
                            ...(node.egress && { egress: node.egress }),
                            imports: Object.fromEntries(
                                Object.entries(node.imports)
                                    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                                    .map(([slot, edge]) => [slot, edge.target])
                            ),
                        },
                    ];
                })
        ),
    });
}

export const encodeGraph = (graph: ReleaseGraph) => encodeValue(verifyGraph(graph));
export const decodeGraph = (text: string, expectedId?: string) => verifyGraph(decodeValue(text), expectedId);

/** Dispatch by decoded structure, then validate the full artifact and the
 * requested digest before the deploy target or its loader is evaluated. */
export function decodeDeployment(text: string, expectedId?: string) {
    const value = decodeValue(text);
    return typeof value === "object" && value !== null && Object.hasOwn(value, "nodes")
        ? verifyGraph(value, expectedId)
        : verifyRelease(value, expectedId);
}
