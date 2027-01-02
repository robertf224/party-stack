import {
    Type,
    type InlineActionSource,
    type InlineFunctionSource,
    type FunctionSource,
    type HandlerSlots,
    type ActionSource,
    handlerSlots,
    resolveFieldType,
    httpMethods,
    egress,
    exportedOntology,
    immutableDefinition,
    moduleSlots,
    packageExport,
    router,
    validate,
} from "@party-stack/ontology-spec";
import { TypeDefSchema, OntologyIRSchema, QueryDocumentSchema } from "@party-stack/ontology-spec/effect";
import {
    referenceTargets,
    egressTargets,
    handleTypes,
    resolveType,
    moduleInput,
    moduleReferenceType,
} from "@party-stack/ontology-spec/utils";
import { Schema } from "effect";
import { decodeValue, encodeValue } from "../storage/values.js";
import { artifactSchema, contentId } from "./artifact.js";
import {
    planComposition,
    verifyParentObject,
    type CompositionPlan,
    type ReferenceOrigin,
} from "./composition.js";
import { sameType } from "./fields.js";
import { fingerprint } from "./identity.js";
import {
    describeModule,
    instanceFields,
    moduleInterfaceSchema,
    moduleOutputs,
    openContractId,
    declaredOutput,
} from "./interface.js";
import { stateOwner } from "./operation.js";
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
import type {
    ModuleNode,
    NamedPackage,
    ModuleInterface,
    ModuleField,
    NamedTypeDef,
    TypeDef,
    ModuleRelease,
    OntologyIR,
    StorageLayout,
    OwnedHistory,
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
const httpInput = Schema.Union([
    Schema.Literal("url"),
    Schema.Struct({ path: text }),
    Schema.Struct({ query: text }),
    Schema.Struct({ header: text }),
    Schema.Struct({ body: names }),
]);
const endpoint = {
    method: Schema.optionalKey(Schema.Literals(["GET", "POST", "PATCH", "PUT", "DELETE"])),
    parameters: Schema.optionalKey(Schema.Record(text, httpInput)),
};
const httpRouter = Schema.Struct({
    ontology: text,
    routes: Schema.Record(
        text,
        Schema.Union([
            Schema.Struct({ ...endpoint, actionType: text, idempotencyKey: Schema.optionalKey(httpInput) }),
            Schema.Struct({
                ...endpoint,
                function: text,
                stream: Schema.optionalKey(Schema.Literals(["ndjson", "webSocket"])),
            }),
        ])
    ),
});
const instance = Schema.Struct({
    router: Schema.optionalKey(httpRouter),
    parameters: Schema.optionalKey(moduleInterfaceSchema),
    // Public configuration belongs to the installed instance. A release
    // can be installed with different data without repackaging its code.
    constants: Schema.optionalKey(
        Schema.Struct({
            signature: moduleInterfaceSchema,
            values: Schema.Record(text, Schema.Unknown),
        })
    ),
    implementation: Schema.Union([
        Schema.Struct({
            kind: Schema.Literal("owned"),
            release: text,
            history: Schema.optional(
                Schema.Struct({
                    maxCommits: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
                    maxAgeMs: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
                })
            ),
            storage: Schema.optional(
                Schema.Union([
                    Schema.Literals(["pooled", "memory"]),
                    Schema.Struct({ store: text, layout: Schema.Literals(["isolated", "pooled"]) }),
                ])
            ),
        }),
        Schema.Struct({
            kind: Schema.Literal("composed"),
            ontology: OntologyIRSchema,
            aliases: Schema.optional(
                Schema.Record(
                    text,
                    Schema.Struct({
                        objectTypes: Schema.optional(Schema.Record(text, text)),
                        actionTypes: Schema.optional(Schema.Record(text, text)),
                        functions: Schema.optional(Schema.Record(text, text)),
                    })
                )
            ),
        }),
        Schema.Struct({
            kind: Schema.Literal("adapter"),
            dynamic: Schema.optionalKey(Schema.Literal(true)),
            name: text,
            ontology: OntologyIRSchema,
        }),
        Schema.Struct({
            kind: Schema.Literal("adapter"),
            dynamic: Schema.optionalKey(Schema.Literal(true)),
            artifact: text,
            export: text,
            ontology: OntologyIRSchema,
        }),
        Schema.Struct({
            kind: Schema.Literal("upstream"),
            mode: Schema.Literals(["proxy", "cachedProxy", "replica", "parentObject", "export"]),
            ontology: OntologyIRSchema,
        }),
    ]),
    exports: Schema.optional(surface),
    version: Schema.optional(packageVersion),
    egress: Schema.optional(
        Schema.Record(
            text,
            Schema.Struct({
                origin: text,
                requestHeaders: Schema.optionalKey(names),
                handler: Schema.optionalKey(
                    Schema.Struct({
                        artifact: text,
                        export: text,
                        imports: Schema.optionalKey(names),
                        runAs: Schema.optionalKey(Schema.Union([text, Schema.Int])),
                        additionalObjects: Schema.optionalKey(QueryDocumentSchema),
                        source: Schema.optionalKey(Schema.Struct({ objectType: text, property: text })),
                    })
                ),
                pathPrefix: text,
                methods: Schema.Array(Schema.Literals(httpMethods)),
                webSocket: Schema.optional(Schema.Literal(true)),
                // A preview graph with reference: true depended on separate
                // function grants. Require a rebuild before changing its authority.
                reference: Schema.optional(Schema.Literal("policy")),
            })
        )
    ),
    locals: Schema.optional(Schema.Record(text, text)),
    imports: Schema.Record(
        text,
        Schema.Struct({
            target: text,
            source: Schema.optionalKey(
                Schema.Struct({
                    objectType: text,
                    primaryKey: Schema.Union([Schema.String, Schema.Int]),
                    path: Schema.NonEmptyArray(text),
                    type: Schema.optionalKey(TypeDefSchema),
                })
            ),
            scope: Schema.optional(text),
            contract: text,
            version: Schema.optional(versionRange),
            reference: Schema.optional(Schema.Literal(true)),
            // A module supplied at instance creation occupies an import
            // edge. It contributes no implementation node to this release.
            module: Schema.optionalKey(moduleInterfaceSchema),
            output: Schema.optionalKey(text),
        })
    ),
});
const graphSchema = Schema.Struct({
    id: text,
    root: text,
    outputs: Schema.optionalKey(Schema.Record(text, text)),
    nodes: Schema.Record(text, instance),
    releases: Schema.Record(text, Schema.Unknown),
    artifacts: Schema.optionalKey(Schema.Record(text, artifactSchema)),
});
const decode = Schema.decodeUnknownSync(graphSchema, { onExcessProperty: "error" });
export type ReleaseNode = typeof instance.Type;
export interface ReleaseGraph {
    readonly id: string;
    readonly root: string;
    /** Named package entries are independent roots. Only their importer can open them. */
    readonly outputs?: Readonly<Record<string, string>>;
    readonly nodes: Readonly<Record<string, ReleaseNode>>;
    readonly releases: Readonly<Record<string, ModuleRelease>>;
    readonly artifacts?: ModuleRelease["artifacts"];
}
const plans = new WeakMap<ReleaseNode, CompositionPlan>();
export function compositionPlan(node: ReleaseNode): CompositionPlan {
    const plan = plans.get(node);
    if (!plan) throw new TypeError("Expected a verified composition.");
    return plan;
}

/** A selected object's public type fixes the issuer slot. The value of
 * the property, and the caller's right to use it, are resolved on use. */
function checkProperty(
    surface: OntologyIR,
    source: NonNullable<ReleaseNode["imports"][string]["source"]>,
    slot: string
) {
    const {
        objectType,
        primaryKey,
        path: [property, ...rest],
    } = source;
    const object = surface.objectTypes.find((o) => o.name === objectType);
    const key = object?.properties.find((p) => p.name === object.primaryKey);
    const field = object?.properties.find((p) => p.name === property);
    const type =
        field && resolveFieldType(field.type, rest, new Map(surface.types.map((t) => [t.name, t.type])));
    const grant = type?.kind === "optional" ? resolveType(surface, type.value.type) : type;
    if (
        !key ||
        !grant ||
        (resolveType(surface, key.type).kind === "integer") !== (typeof primaryKey === "number")
    )
        throw new TypeError("Expected a public " + (source.type ? "" : "egress ") + "property for " + slot);
    if (source.type) {
        if (grant.kind === "egressReference" || !sameType(surface, surface, grant, source.type))
            throw new TypeError("Incompatible public property for " + slot);
        return;
    }
    if (grant.kind !== "egressReference")
        throw new TypeError("Expected a public egress property for " + slot);
    return grant.value.egress;
}

/** A property selector can reach an issuer behind a projection. Follow
 * only the selected object's owner so unrelated edits won't strand work. */
export function egressPropertyIssuer(graph: ReleaseGraph, owner: string, name: string) {
    const edge = graph.nodes[owner]?.imports[name];
    if (!edge?.source) return;
    const source = edge.source;
    const slot = checkProperty(nodeContract(graph, edge.target).ontology, source, name);
    if (slot === undefined) return;
    let id = edge.target;
    let object = source.objectType;
    const seen = new Set<string>();
    while (!seen.has(id)) {
        seen.add(id);
        const node = graph.nodes[id];
        if (!node) break;
        const impl = node.implementation;
        if (impl.kind === "owned" || impl.kind === "adapter")
            return node.egress && Object.hasOwn(node.egress, slot) ? { id, node, slot } : undefined;
        let provider = "upstream";
        if (impl.kind === "composed") {
            const plan = compositionPlan(node);
            provider = plan.objects[object]!;
            if (Object.hasOwn(plan.originals.objects, object)) object = plan.originals.objects[object]!;
        }
        const next = node.imports[provider];
        if (!next || next.module || next.reference) break;
        id = next.target;
    }
}

const root = JSON.stringify(["root"]);
const outputPath = (name: string) => ["exports", name];
function packageEntries(names: readonly string[]) {
    if (!names.length || names.some((name) => !name || name.trim() !== name))
        throw new TypeError("A package must export at least one named ontology.");
    return [...names].sort();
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
    readonly id: string;
};
// A forwarding node transparently inherits its source's shape. Keep
// discovery distinct from promising a real, statically empty definition.
function surfaceContract(node: ReleaseNode, ir: OntologyIR): Contract {
    const ontology = exportedOntology(ir, node.exports);
    const impl = node.implementation;
    const open =
        (impl.kind === "adapter" && impl.dynamic) ||
        (impl.kind === "upstream" &&
            impl.mode !== "export" &&
            impl.mode !== "parentObject" &&
            ir.id &&
            node.imports.upstream?.contract === openContractId(ir.id));
    if (open) {
        if (
            !ir.id ||
            node.exports ||
            ir.policy ||
            ir.user ||
            ir.context ||
            ir.types.length ||
            ir.linkTypes.length ||
            ir.objectTypes.length ||
            ir.actionTypes.length ||
            ir.functions.length
        )
            throw new TypeError("Only an unprojected reference can discover its own ontology.");
        return { ontology, id: openContractId(ir.id) };
    }
    return { ontology, id: contractId(ontology) };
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
    return surfaceContract(node, nodeOntology(graph, node));
}

// Separate the reference namespace from every possible string import name.
// A stored handle cannot be redirected by renaming a dependency slot.
type NodePath = (string | null)[];
const localPath = (parent: NodePath, name: string): NodePath => [...parent, null, null, name];
const referencePath = (parent: NodePath, id: string): NodePath => [...parent, null, id];

const idOf = (graph: Omit<ReleaseGraph, "id">) =>
    fingerprint({
        root: graph.root,
        ...(graph.outputs && { outputs: graph.outputs }),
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
    const roots = decoded.outputs
        ? packageEntries(Object.keys(decoded.outputs)).map((name) => {
              const id = JSON.stringify(outputPath(name));
              if (decoded.outputs?.[name] !== id) throw new TypeError("Invalid module export path.");
              return id;
          })
        : [root];
    if (decoded.root !== roots[0] || (expectedId !== undefined && expectedId !== decoded.id))
        throw new TypeError("Unexpected graph root or identity.");
    const releases = Object.fromEntries(
        Object.entries(decoded.releases).map(([id, bundle]) => [id, verifyRelease(bundle, id)])
    );
    const graph = immutableDefinition({ ...decoded, releases });
    const used = new Set<string>();
    const referenced = new Set<string>();
    const done = new Map<string, Contract>();
    const active = new Set<string>();
    // Retained caches reopen their upstream after the original caller has
    // gone. Verify each upstream without any outer grants, even when its
    // canonical binding is visited before the cache that borrows it.
    const detachedRoots = new Set<string>();
    const owners = new Map<string, ReferenceOrigin | undefined>();
    const usedLocals = new Set<string>();
    for (const node of Object.values(graph.nodes)) {
        const impl = node.implementation;
        if (impl.kind === "upstream" && (impl.mode === "replica" || impl.mode === "cachedProxy")) {
            const edge = node.imports.upstream;
            if (!edge) throw new TypeError("Expected one matching upstream.");
            if (edge.scope === edge.target) throw new TypeError("A cache cannot retain its lexical scope.");
            if (!edge.module) detachedRoots.add(edge.target);
        }
    }
    let packaged = !!graph.outputs;
    function verify(id: string, origin?: ReferenceOrigin, scopes: readonly string[] = []): string {
        if (active.has(id)) throw new TypeError("Cyclic module import " + id);
        owners.set(id, origin);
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
        if (node.router) {
            if (node.router.ontology !== contract.ontology.id)
                throw new TypeError("The HTTP router must match its ontology.");
            // Validate after export projection, including when loading a
            // customer-supplied graph without the original source builder.
            router(contract.ontology, node.router.routes);
        }
        if (
            impl.kind === "upstream" &&
            impl.mode !== "parentObject" &&
            (Object.keys(node.imports).length !== 1 ||
                !node.imports.upstream ||
                (impl.mode === "export"
                    ? !ir.id || node.imports.upstream.reference || ir.policy
                    : node.imports.upstream.contract !== (node.exports ? contractId(ir) : contract.id)))
        )
            throw new TypeError("Expected one matching upstream.");
        if (impl.kind === "upstream" && impl.mode === "replica" && (node.exports || ir.policy))
            throw new TypeError(
                "An intermediate replica requires an already authorized upstream with the same public contract."
            );
        // A package can close over private implementations. Only its public
        // arguments may bring authority in from the installing deployment.
        if (!origin && (node.parameters || (impl.kind === "adapter" && impl.dynamic))) {
            if (impl.kind === "adapter" && !("artifact" in impl))
                throw new TypeError("Instance inputs require an ontology reference or a packaged adapter.");
            packaged = true;
        }
        if (node.parameters) {
            if (
                (impl.kind !== "owned" && impl.kind !== "adapter") ||
                node.parameters.exports ||
                !node.parameters.imports.length
            )
                throw new TypeError("Instance inputs require an ontology reference.");
            for (const { name } of instanceFields(node.parameters).fields) {
                if (Object.hasOwn(node.imports, name) || Object.hasOwn(node.egress ?? {}, name))
                    throw new TypeError("Ambiguous instance input " + name + ".");
            }
        }
        if (impl.kind === "adapter") {
            if ("artifact" in impl) {
                const source =
                    graph.artifacts &&
                    Object.hasOwn(graph.artifacts, impl.artifact) &&
                    graph.artifacts[impl.artifact];
                if (
                    !impl.export.trim() ||
                    !source ||
                    (!referenced.has(impl.artifact) && contentId(source) !== impl.artifact)
                )
                    throw new TypeError("Missing or invalid adapter artifact.");
                referenced.add(impl.artifact);
            } else if (!impl.name.trim()) throw new TypeError("Missing adapter name.");
        }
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
        if (impl.kind === "owned" && impl.storage === "memory" && impl.history)
            throw new TypeError("Memory instances do not retain change history.");
        const path = JSON.parse(id) as NodePath;
        const expected =
            impl.kind === "upstream" || impl.kind === "composed" ? new Set<string>() : referenceTargets(ir);
        const manifest = impl.kind === "owned" ? releases[impl.release]!.manifest : undefined;
        if (manifest && node.version !== manifest.version) throw new TypeError("Mismatched module version.");
        for (const [name, target] of Object.entries(node.locals ?? {})) {
            if (target !== JSON.stringify(localPath(path, name)))
                throw new TypeError("Invalid private dependency path.");
            verify(target, origin, [...scopes, id]);
        }
        const requirements = new Map(Object.entries(manifest?.imports ?? {}));
        const egressProperties =
            impl.kind === "owned" || impl.kind === "adapter" ? egressTargets(ir) : new Set<string>();
        const destinations = handlerSlots(manifest?.implementation ?? {});
        for (const edge of Object.values(node.egress ?? {}))
            for (const slot of edge.handler?.imports ?? []) {
                if (destinations.has(slot) && destinations.get(slot)?.kind !== "egressReference")
                    throw new TypeError("Invalid egress handler input " + slot);
                destinations.set(slot, Type.egressReference({ egress: slot }));
            }
        if (node.constants) {
            const { signature, values } = node.constants;
            if (
                (impl.kind !== "owned" && impl.kind !== "adapter") ||
                signature.exports ||
                !signature.imports.length
            )
                throw new TypeError("Expected constants on a handler or adapter.");
            const types = new Map(signature.types.map(({ name, type }) => [name, type]));
            const fields = instanceFields(signature);
            for (const { name, type } of fields.fields) {
                if (
                    !Object.hasOwn(values, name) ||
                    Object.hasOwn(node.imports, name) ||
                    Object.hasOwn(node.egress ?? {}, name) ||
                    node.parameters?.imports.some((p) => p.name === name) ||
                    !("value" in type) ||
                    !handleTypes(type, types).next().done
                )
                    throw new TypeError("Invalid constant input " + name + ".");
            }
            fields.bind(values, () => {
                throw new TypeError("A constant cannot supply a capability.");
            });
        }
        if (manifest) {
            for (const { name, type } of [
                ...(node.parameters?.imports ?? []),
                ...(node.constants?.signature.imports ?? []),
            ])
                if (
                    !destinations.has(name) ||
                    (type.kind === "egressReference"
                        ? destinations.get(name)?.kind !== "egressReference"
                        : fingerprint(type) !== fingerprint(destinations.get(name))) ||
                    egressProperties.has(name) ||
                    expected.has(name) ||
                    !destinations.delete(name)
                )
                    throw new TypeError("Expected a declared handler input " + name + ".");
        }
        for (const [slot, binding] of Object.entries(node.egress ?? {})) {
            const byRow = egressProperties.delete(slot);
            const checked = egress(binding.origin, binding);
            if (binding.handler) {
                const { source, artifact, runAs, imports } = binding.handler;
                if (
                    !manifest ||
                    impl.kind !== "owned" ||
                    byRow !== !!source ||
                    (runAs !== undefined && (!manifest.ontology.policy || !manifest.ontology.user))
                )
                    throw new TypeError("An egress handler requires an owned issuer and a valid principal.");
                stateOwner(manifest, source);
                // An issuer can package several exports in one file. Its
                // release has already authenticated those bytes.
                if (!Object.hasOwn(releases[impl.release]!.artifacts, artifact)) {
                    const code =
                        graph.artifacts &&
                        Object.hasOwn(graph.artifacts, artifact) &&
                        graph.artifacts[artifact];
                    if (!code || (!referenced.has(artifact) && contentId(code) !== artifact))
                        throw new TypeError("Missing or invalid egress artifact.");
                    referenced.add(artifact);
                }
                for (const dependency of imports ?? []) {
                    const edge = Object.hasOwn(node.egress!, dependency) && node.egress![dependency];
                    if (!edge || edge.handler || edge.reference)
                        throw new TypeError("Handlers can only import fixed, direct egress.");
                }
            } else if (binding.requestHeaders?.length && byRow)
                throw new TypeError("A stored raw grant cannot accept custom request headers.");
            if (
                (impl.kind !== "owned" && impl.kind !== "adapter") ||
                Object.hasOwn(node.imports, slot) ||
                expected.has(slot) ||
                byRow !== !!binding.reference ||
                (!byRow &&
                    !!manifest &&
                    (destinations.get(slot)?.kind !== "egressReference" || !destinations.delete(slot))) ||
                checked.origin !== binding.origin ||
                checked.methods.some((method, i) => method !== binding.methods[i])
            )
                throw new TypeError("Invalid egress binding " + slot + ".");
        }
        for (const [slot, edge] of Object.entries(node.imports)) {
            if (
                edge.source &&
                ((impl.kind !== "owned" && impl.kind !== "adapter") ||
                    edge.version !== undefined ||
                    edge.reference ||
                    edge.module ||
                    edge.target === id ||
                    requirements.has(slot) ||
                    expected.has(slot) ||
                    egressProperties.has(slot) ||
                    (manifest &&
                        ((edge.source.type
                            ? fingerprint(destinations.get(slot)) !== fingerprint(edge.source.type)
                            : destinations.get(slot)?.kind !== "egressReference") ||
                            !destinations.delete(slot))))
            )
                throw new TypeError("Unexpected property dependency " + slot);
            const ref = expected.delete(slot);
            if (ref !== !!edge.reference) throw new TypeError("Incorrect access to import " + slot);
            const requirement = requirements.get(slot);
            if (
                manifest &&
                !edge.source &&
                ((!ref && !requirement) ||
                    (requirement && requirement.contract !== edge.contract) ||
                    requirement?.version !== edge.version)
            )
                throw new TypeError("Import does not match its release at " + slot);
            requirements.delete(slot);
            if ((edge.output !== undefined) !== (edge.module !== undefined))
                throw new TypeError("A module import must select a named export.");
            if (edge.module) {
                // Caller inputs exist only after crossing an authorized reference.
                // Proxies and replicas can forward those inputs to their upstream.
                const wrapper =
                    impl.kind === "upstream" &&
                    (impl.mode === "replica" || impl.mode === "proxy" || impl.mode === "cachedProxy");
                const target = ref ? slot : ir.id;
                if (
                    !target ||
                    (!ref && (!origin || !wrapper)) ||
                    edge.scope ||
                    edge.version ||
                    edge.target !== JSON.stringify(ref ? referencePath(path, slot) : [...path, slot])
                )
                    throw new TypeError("Expected a module import below a reference.");
                const output = moduleOutputs(edge.module).get(edge.output!);
                if (
                    !output ||
                    output.type.value.ontology !== target ||
                    (output.contract ?? openContractId(target)) !== edge.contract ||
                    (requirement?.type && requirement.type.value.ontology !== target)
                )
                    throw new TypeError("Incompatible module export for " + slot + " at " + id);
                continue;
            }
            if (edge.scope !== undefined) {
                // A lexical edge names the enclosing node or a *fixed* direct
                // dependency of that node. Never follow a reference by ID alone.
                const local = edge.scope === id;
                const parent = graph.nodes[edge.scope];
                const dependency = parent && Object.values(parent.locals ?? {}).includes(edge.target);
                if (dependency) usedLocals.add(edge.target);
                const sibling =
                    parent &&
                    Object.values(parent.imports).some(
                        (e) => e.target === edge.target && !e.reference && !e.scope && !e.module
                    );
                if (
                    ref ||
                    (!local && !scopes.includes(edge.scope)) ||
                    (edge.scope === edge.target ? local : !sibling && !dependency)
                )
                    throw new TypeError("Invalid lexical scope for " + slot + " at " + id);
                // Its owner verifies the canonical edge. Self can point back
                // into a node we are still linking, so compare its public IR now.
                if (nodeContract(graph, edge.target).id !== edge.contract)
                    throw new TypeError("Incompatible lexical contract for " + slot + " at " + id);
            } else {
                if (edge.target !== JSON.stringify(ref ? referencePath(path, slot) : [...path, slot]))
                    throw new TypeError("Invalid module instance path for " + slot);
                const enclosing = ref ? { node: id, ontology: contract.ontology, target: slot } : origin;
                if (verify(edge.target, enclosing, [...scopes, id]) !== edge.contract)
                    throw new TypeError("Incompatible module contract for " + slot + " at " + id);
                if (ref && done.get(edge.target)!.ontology.id !== slot)
                    throw new TypeError("Unexpected reference target " + slot);
            }
            if (
                requirement?.type &&
                nodeContract(graph, edge.target).ontology.id !== requirement.type.value.ontology
            )
                throw new TypeError("Mismatched ontology ID for " + slot + " at " + id);
            if (edge.source) checkProperty(nodeContract(graph, edge.target).ontology, edge.source, slot);
            const version = graph.nodes[edge.target]!.version;
            if (!satisfiesModuleVersion(version, edge.version))
                throw new TypeError("Unsatisfied version " + edge.version + " for " + slot + " at " + id);
        }
        if (egressProperties.size || destinations.size)
            throw new TypeError("Missing egress binding at " + id);
        if (expected.size || requirements.size) throw new TypeError("Missing module import at " + id);
        if (impl.kind === "composed") {
            const inputs = Object.entries(node.imports).map(([name, edge]) => {
                const input = done.get(edge.target) ?? nodeContract(graph, edge.target);
                return [name, input.ontology] as const;
            });
            plans.set(node, planComposition(ir, inputs, impl.aliases));
        }
        active.delete(id);
        done.set(id, contract);
        return contract.id;
    }
    const exported = new Set<string>();
    for (const id of roots) {
        verify(id);
        if (!graph.outputs) continue;
        const target = done.get(id)!.ontology.id;
        if (!target || exported.has(target))
            throw new TypeError("A package needs distinct ontology IDs for its exports.");
        exported.add(target);
    }
    for (const node of Object.values(graph.nodes)) instanceParameters(graph, node);
    // A retained upstream can be a projection or composition over a fixed
    // sibling. Both have the same instance address. Reopen such dependencies
    // from their own roots too, so a second hop cannot smuggle in self, a
    // parent row or the authority of another reference. Set iteration visits
    // each newly discovered root once, independently of declaration order.
    for (const start of detachedRoots) {
        const walk = (id: string) => {
            const node = graph.nodes[id]!;
            active.add(id);
            for (const target of Object.values(node.locals ?? {})) walk(target);
            for (const edge of Object.values(node.imports)) {
                if (edge.module) continue;
                if (!edge.scope) walk(edge.target);
                else if (!active.has(edge.scope)) {
                    if (
                        edge.scope === edge.target ||
                        owners.get(id) !== owners.get(start) ||
                        owners.get(edge.target) !== owners.get(start)
                    )
                        throw new TypeError("A cache cannot retain an external lexical scope.");
                    detachedRoots.add(edge.target);
                }
            }
            active.delete(id);
        };
        walk(start);
    }
    for (const node of Object.values(graph.nodes))
        for (const target of Object.values(node.locals ?? {}))
            if (!usedLocals.has(target)) throw new TypeError("Unused private dependency.");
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
            for (const edge of Object.values(node.imports))
                if (!edge.reference && !edge.module) activation(edge.target);
        active.delete(id);
        ready.add(id);
    }
    for (const id of done.keys()) activation(id);
    if (done.size !== Object.keys(graph.nodes).length || used.size !== Object.keys(releases).length)
        throw new TypeError("Unreachable node or release.");
    if (graph.artifacts && (!referenced.size || referenced.size !== Object.keys(graph.artifacts).length))
        throw new TypeError("Unreferenced adapter artifact.");
    if (idOf(graph) !== graph.id) throw new TypeError("Release graph digest mismatch.");
    if (packaged) checkInstallable(graph);
    verified.set(graph, done);
    return graph;
}

/** An ordinary binding owns its stable path. Lexical aliases point to that path.
 * Identical executable bundles are stored once regardless of the number of instances. */
export function build(
    module: ModuleNode | ModuleRelease | NamedPackage,
    options?: { readonly lock: ModuleLock }
): ReleaseGraph {
    const nodes = new Map<string, ReleaseNode>();
    const drivers = new Map<string, ModuleRelease["artifacts"][string]>();
    const surfaces = new Map<string, Contract>();
    const releases = new Map<string, ModuleRelease>();
    const active = new Set<ModuleNode>();
    function owned(
        input: ModuleRelease,
        storage?: StorageLayout,
        history?: OwnedHistory
    ): ReleaseNode["implementation"] {
        const release = verifyRelease(input);
        releases.set(release.id, release);
        return {
            kind: "owned",
            release: release.id,
            ...(storage !== undefined && storage !== "isolated" && { storage }),
            ...(history && { history }),
        };
    }
    const lexical = new Map<symbol, NodePath>();
    function visit(value: ModuleNode | ModuleRelease, current: NodePath): string {
        const id = JSON.stringify(current);
        if ("signature" in value) throw new TypeError("A module signature requires a provider.");
        const definition: ModuleNode = "manifest" in value ? { release: value } : value;
        if (active.has(definition)) throw new TypeError("Cyclic module import " + id);
        active.add(definition);
        const {
            imports,
            bindings,
            scopes,
            locals,
            version,
            exports: selection,
            router: routes,
            storage,
            history,
            parameters,
            ...source
        } = definition as ModuleNode & {
            storage?: StorageLayout;
            history?: OwnedHistory;
            parameters?: import("@party-stack/ontology-spec").AdapterModule["parameters"];
        };
        for (const scope of scopes ?? []) {
            if (typeof scope !== "symbol" || lexical.has(scope)) throw new TypeError("Invalid module scope.");
            lexical.set(scope, current);
        }
        const localNodes =
            locals &&
            Object.fromEntries(
                Object.keys(locals)
                    .sort()
                    .map((name) => [name, visit(locals[name]!, localPath(current, name))])
            );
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
            implementation = owned(bundle, storage, history);
        } else if ("compose" in source) {
            if (
                history !== undefined ||
                storage !== undefined ||
                Object.keys(source).some((k) => k !== "ontology" && k !== "compose" && k !== "aliases") ||
                source.compose !== true
            )
                throw new TypeError("Unexpected options for a composition.");
            implementation = {
                kind: "composed",
                ontology: source.ontology,
                ...(source.aliases && { aliases: source.aliases }),
            };
        } else if ("adapter" in source || "upstream" in source) {
            const kind = "adapter" in source ? "adapter" : "upstream";
            if (
                history !== undefined ||
                storage !== undefined ||
                Object.keys(source).some(
                    (k) => k !== "ontology" && k !== kind && !(kind === "adapter" && k === "dynamic")
                )
            )
                throw new TypeError("Unexpected implementation options for " + kind);
            if ("adapter" in source) {
                const driver = source.adapter;
                const dynamic = source.dynamic === undefined ? {} : { dynamic: source.dynamic };
                if (typeof driver === "function")
                    throw new TypeError("Bundle inline adapters with bundleDeployment.");
                if (typeof driver === "string")
                    implementation = { kind: "adapter", ...dynamic, name: driver, ontology: source.ontology };
                else {
                    if (Object.keys(driver).some((k) => k !== "javascript" && k !== "export"))
                        throw new TypeError("Unexpected adapter options.");
                    const artifact = contentId(driver.javascript);
                    drivers.set(artifact, driver.javascript);
                    implementation = {
                        kind: "adapter",
                        ...dynamic,
                        artifact,
                        export: driver.export ?? "default",
                        ontology: source.ontology,
                    };
                }
            } else implementation = { kind: "upstream", mode: source.upstream, ontology: source.ontology };
        } else {
            const { functions, actionTypes, ...data } = source;
            const packaged = <A>(
                kind: string,
                record: Readonly<
                    Record<
                        string,
                        A | InlineActionSource | InlineFunctionSource | ((...args: never[]) => unknown)
                    >
                >
            ) =>
                Object.fromEntries(
                    Object.entries(record).map(([name, value]) => {
                        if (
                            typeof value === "function" ||
                            (value && typeof value === "object" && "run" in value)
                        )
                            throw new TypeError(
                                "Bundle inline " + kind + " " + name + " before building a release."
                            );
                        return [name, value as A] as const;
                    })
                );
            bundle = buildModule({
                ...data,
                ...(functions && {
                    functions: packaged<FunctionSource & HandlerSlots>("function", functions),
                }),
                ...(actionTypes && { actionTypes: packaged<ActionSource>("action", actionTypes) }),
                ...(version !== undefined && { version }),
                ...(imports && { imports }),
            });
            implementation = owned(bundle, storage, history);
        }
        const propertySlots = new Set(
            [...egress].filter((slot) => {
                const value = bindings && Object.hasOwn(bindings, slot) && bindings[slot];
                return value && "provider" in value;
            })
        );
        const egressBindings = [...egress]
            .filter((slot) => !propertySlots.has(slot))
            .sort()
            .map((slot) => {
                const binding = Object.hasOwn(bindings ?? {}, slot) && bindings?.[slot];
                if (!binding || !("origin" in binding))
                    throw new TypeError("Missing egress binding " + slot + ".");
                const { handler, delegation, ...destination } = binding as typeof binding & {
                    delegation?: true;
                };
                if (properties.has(slot) !== (delegation === true))
                    throw new TypeError("Expected explicit authority for issuing property " + slot);
                const reference = properties.has(slot) ? { reference: "policy" as const } : {};
                if (!handler) return [slot, { ...destination, ...reference }] as const;
                if (!("javascript" in handler))
                    throw new TypeError("Bundle inline egress handlers with bundleDeployment.");
                const { javascript, ...options } = handler;
                const artifact = contentId(javascript);
                if (!bundle || !Object.hasOwn(bundle.artifacts, artifact)) drivers.set(artifact, javascript);
                return [slot, { ...destination, ...reference, handler: { ...options, artifact } }] as const;
            });
        const constants = [...slots].sort().flatMap((slot) => {
            const binding = bindings?.[slot];
            return binding && "constant" in binding ? [[slot, binding] as const] : [];
        });
        const fixed = new Set(constants.map(([slot]) => slot));
        const edges = [...slots]
            .filter((slot) => !fixed.has(slot) && (!egress.has(slot) || propertySlots.has(slot)))
            .sort()
            .map((slot) => {
                const input = Object.hasOwn(bindings ?? {}, slot) && bindings?.[slot];
                const selection = input && "provider" in input ? input : undefined;
                const child = input && "provider" in input ? input.provider : input;
                if (!child || "origin" in child || "constant" in child)
                    throw new TypeError("Missing module import " + [...current, slot].join("."));
                const ref = targets.has(slot);
                const declared = imports && Object.hasOwn(imports, slot) ? imports[slot] : undefined;
                const required =
                    bundle?.manifest.imports && Object.hasOwn(bundle.manifest.imports, slot)
                        ? bundle.manifest.imports[slot]
                        : undefined;
                if ("signature" in child) {
                    if (!child.output) throw new TypeError("Select a named module export for " + slot + ".");
                    const expected = declaredOutput(child);
                    const contract = expected.contract ?? openContractId(expected.type.value.ontology);
                    if (declared && expected.contract && contractId(declared) !== contract)
                        throw new TypeError("Incompatible module signature for " + slot + ".");
                    return [
                        slot,
                        {
                            target: JSON.stringify(ref ? referencePath(current, slot) : [...current, slot]),
                            contract,
                            ...(ref && { reference: true as const }),
                            module: child.signature,
                            output: child.output,
                        },
                    ] as const;
                }
                let provider = child;
                if ("lexical" in child && child.parentObject) {
                    const object = required?.object ?? (declared && objectSelection(declared)?.object);
                    if (!object)
                        throw new TypeError("Expected a single read-only object import for " + slot + ".");
                    const { context: _context, user: _user, ...parent } = child.ontology;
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
                        ? JSON.stringify(
                              provider.local !== undefined
                                  ? localPath(scope!, provider.local)
                                  : provider.slot === undefined
                                    ? scope
                                    : [...scope!, provider.slot]
                          )
                        : visit(provider, ref ? referencePath(current, slot) : [...current, slot]);
                const range =
                    required?.version ?? (declared && "ontology" in declared ? declared.range : undefined);
                const contract =
                    required?.contract ??
                    ("lexical" in child
                        ? contractId(declared ?? child.ontology)
                        : declared && implementation.kind !== "upstream"
                          ? contractId(declared)
                          : surfaces.get(target)!.id);
                return [
                    slot,
                    {
                        target,
                        ...(scope && { scope: JSON.stringify(scope) }),
                        ...(selection && { source: selection.source }),
                        contract,
                        ...(range !== undefined && { version: range }),
                        ...(ref && { reference: true as const }),
                    },
                ] as const;
            });
        const semver = bundle?.manifest.version ?? version;
        const node: ReleaseNode = {
            implementation,
            ...(routes !== undefined && { router: routes }),
            ...(constants.length && {
                constants: {
                    signature: describeModule(
                        Object.fromEntries(constants.map(([slot, { field }]) => [slot, field]))
                    ),
                    values: Object.fromEntries(constants.map(([slot, { constant }]) => [slot, constant])),
                },
            }),
            ...(parameters && Object.keys(parameters).length && { parameters: describeModule(parameters) }),
            ...(semver !== undefined && { version: semver }),
            imports: Object.fromEntries(edges),
            ...(localNodes && { locals: localNodes }),
            ...(egressBindings.length && { egress: Object.fromEntries(egressBindings) }),
            ...(selection && {
                exports: Schema.decodeUnknownSync(surface, { onExcessProperty: "error" })(selection),
            }),
        };
        active.delete(definition);
        for (const scope of scopes ?? []) lexical.delete(scope);
        surfaces.set(
            id,
            surfaceContract(
                node,
                implementation.kind === "owned"
                    ? releases.get(implementation.release)!.manifest.ontology
                    : implementation.ontology
            )
        );
        nodes.set(id, node);
        return id;
    }
    if ("signature" in module) throw new TypeError("A module signature requires a provider.");
    let entries: { root: string; outputs?: Readonly<Record<string, string>> };
    if ("ontology" in module || "release" in module || "manifest" in module) {
        entries = { root: visit(module, ["root"]) };
    } else {
        if ("adapter" in module) throw new TypeError("A dynamic adapter needs an ID or a named export.");
        if (Object.keys(module).some((key) => key !== "exports"))
            throw new TypeError("A named package accepts only its exported implementations.");
        const names = packageEntries(Object.keys(module.exports));
        const outputs = Object.fromEntries(
            names.map((name) => [name, visit(packageExport(name, module.exports[name]!), outputPath(name))])
        );
        entries = { root: outputs[names[0]!]!, outputs };
    }
    const graph = {
        ...entries,
        nodes: Object.fromEntries(nodes),
        releases: Object.fromEntries(releases),
        ...(drivers.size && { artifacts: Object.fromEntries(drivers) }),
    };
    const resolved = verifyGraph({ ...graph, id: idOf(graph) });
    if (options && fingerprint(options.lock) !== fingerprint(lockfile(resolved)))
        throw new TypeError("Module lockfile does not match resolved dependencies.");
    return resolved;
}

/** A JSON lockfile pins every dependency, including private transitive
 * imports and shared instances. A package pins every named output. Only
 * the local application root may be edited without updating its lock. */
export interface ModuleLock {
    readonly format: 1;
    readonly outputs?: ReleaseGraph["outputs"];
    readonly packages: Readonly<
        Record<
            string,
            {
                readonly ontology?: string;
                readonly version?: string;
                readonly resolution?: string;
                readonly egress?: ReleaseNode["egress"];
                readonly router?: ReleaseNode["router"];
                readonly constants?: string;
                readonly properties?: Readonly<
                    Record<string, NonNullable<ReleaseNode["imports"][string]["source"]>>
                >;
                readonly imports: Readonly<Record<string, string>>;
                readonly modules?: Readonly<
                    Record<string, { readonly output: string; readonly signature: ModuleInterface }>
                >;
            }
        >
    >;
}
export function lockfile(input: ReleaseGraph): ModuleLock {
    const graph = verifyGraph(input);
    return immutableDefinition({
        format: 1,
        ...(graph.outputs && { outputs: graph.outputs }),
        packages: Object.fromEntries(
            Object.keys(graph.nodes)
                .sort()
                .map((id) => {
                    const node = graph.nodes[id]!;
                    const ontology = nodeOntology(graph, node).id;
                    const properties = Object.entries(node.imports).flatMap(([slot, edge]) =>
                        edge.source ? [[slot, edge.source] as const] : []
                    );
                    const modules = Object.entries(node.imports).flatMap(([slot, edge]) =>
                        edge.module ? [[slot, { output: edge.output!, signature: edge.module }] as const] : []
                    );
                    return [
                        id,
                        {
                            ...(ontology && { ontology }),
                            ...((graph.outputs || id !== graph.root) && {
                                ...(node.version && { version: node.version }),
                                resolution: fingerprint(node),
                            }),
                            ...(node.egress && { egress: node.egress }),
                            ...(node.router && { router: node.router }),
                            ...(node.constants && { constants: fingerprint(node.constants) }),
                            ...(modules.length && { modules: Object.fromEntries(modules) }),
                            ...(properties.length && { properties: Object.fromEntries(properties) }),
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

/** All dependencies are verified before admission, even for unselected
 * exports. A package cannot assign itself a host driver or a network root. */
function checkInstallable(graph: ReleaseGraph) {
    for (const node of Object.values(graph.nodes)) {
        const impl = node.implementation;
        if (impl.kind === "adapter" && !("artifact" in impl))
            throw new TypeError("An installed package cannot select a host adapter.");
        if (Object.keys(node.egress ?? {}).length)
            throw new TypeError("An installed package must receive egress as an input.");
    }
    for (const id of graph.outputs ? Object.values(graph.outputs) : [graph.root])
        implementationInputs(graph, id);
}

export function validateInstallable(graph: ReleaseGraph): void {
    checkInstallable(verifyGraph(graph));
}

/** A parameter on a private dependency is an input to the whole instance.
 * A child reference establishes a new input boundary of its own. */
export function implementationInputs(graph: ReleaseGraph, id: string): ModuleInterface | undefined {
    return collectInputs(graph, id)?.inputs;
}

function collectInputs(graph: ReleaseGraph, root: string | ReleaseNode["imports"][string]) {
    const fields = new Map<string, ModuleField>();
    const types = new Map<string, NamedTypeDef>();
    const keys = new Map<string, TypeDef>();
    function merge<T>(out: Map<string, T>, name: string, item: T) {
        if (out.has(name) && fingerprint(out.get(name)) !== fingerprint(item))
            throw new TypeError("Conflicting instance inputs for " + name + ".");
        out.set(name, item);
    }
    const modules = new Map<string, string>();
    const visited = new Set<string>();
    function parameters(spec: ModuleInterface) {
        for (const field of spec.imports) {
            if (modules.has(field.name)) throw new TypeError("Conflicting module input.");
            merge(fields, field.name, field);
        }
        for (const type of spec.types) merge(types, type.name, type);
        for (const [name, key] of Object.entries(spec.objectKeys)) merge(keys, name, key);
    }
    function collect(edge: ReleaseNode["imports"][string]) {
        if (!edge.module) return visit(edge.target);
        const output = edge.module.exports?.find((entry) => entry.name === edge.output)?.type;
        if (output?.kind !== "ontologyReference" || !output.value.ontology)
            throw new TypeError("Missing module export.");
        const id = output.value.ontology;
        const name = moduleInput(id);
        parameters(edge.module);
        if (fields.has(name)) throw new TypeError("Conflicting module input.");
        fields.set(name, { name, displayName: id, type: moduleReferenceType() });
        modules.set(name, edge.target);
    }
    function visit(id: string) {
        if (visited.has(id)) return;
        visited.add(id);
        const node = graph.nodes[id];
        if (!node) throw new TypeError("Unknown package implementation.");
        if (node.parameters) parameters(node.parameters);
        for (const local of Object.values(node.locals ?? {})) visit(local);
        for (const item of Object.values(node.imports)) if (!item.scope && !item.reference) collect(item);
    }
    if (typeof root === "string") visit(root);
    else collect(root);
    if (!fields.size) return;
    const spec = {
        imports: [...fields.values()].sort((a, b) => (a.name < b.name ? -1 : 1)),
        types: [...types.values()],
        objectKeys: Object.fromEntries(keys),
    };
    instanceFields(spec);
    return { inputs: spec, modules };
}

/** Each crossed reference introduces a new set of parameters. Only fixed
 * resources constructed inside that boundary inherit its inputs. */
export function instanceParameters(graph: ReleaseGraph, owner: ReleaseNode) {
    const result = new Map<string, { inputs: ModuleInterface; modules: ReadonlyMap<string, string> }>();
    for (const [target, edge] of Object.entries(owner.imports)) {
        if (!edge.reference) continue;
        const entry = collectInputs(graph, edge);
        if (!entry) continue;
        if (owner.implementation.kind !== "owned")
            throw new TypeError("Only an owned action can allocate a parameterized instance.");
        for (const field of entry.inputs.imports) {
            if (field.type.kind !== "ontologyReference") continue;
            const name = field.type.value.ontology;
            // Dynamic inputs are checked against the actual sourced handle on allocation and open.
            if (name === undefined) continue;
            const binding = Object.hasOwn(owner.imports, name) && owner.imports[name];
            if (
                !binding ||
                !binding.reference ||
                (field.contract && field.contract !== binding.contract) ||
                !satisfiesModuleVersion(graph.nodes[binding.target]?.version, field.range)
            )
                throw new TypeError("Incompatible instance reference input " + field.name + ".");
        }
        result.set(target, entry);
    }
    return result;
}
