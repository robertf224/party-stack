import { moduleInput } from "@party-stack/ontology-spec/utils";
import {
    instanceParameters,
    matchesModuleInputs,
    matchesOntology,
    nodeContract,
    moduleObjects,
    moduleFingerprint,
    type ReleaseGraph,
    type ReleaseNode,
} from "@party-stack/ontology-storage/module";
import { Effect, Schema } from "effect";
import {
    attempt,
    failure,
    type InstallationTarget,
    type Deployment,
    type Deployments,
} from "./deployments.js";
import { requiresPersistence } from "./subscriptions.js";
import type { ModuleField, ModuleInterface } from "@party-stack/ontology-spec";

const denied = () => failure("NotFound", "Ontology installation unavailable.");
const pin = Schema.Struct({ name: Schema.String, release: Schema.String, generation: Schema.Int });
// Index unresolved imports by their verified path. Only the parent can
// resolve these pins. The selected module receives its own inputs alone.
interface Import {
    readonly ontology: string;
    readonly name: string;
    readonly target: ModuleField;
    readonly signature: ModuleInterface;
}
const unresolved = new WeakMap<ReleaseGraph, Map<string, Import>>();
function imports(graph: ReleaseGraph) {
    const known = unresolved.get(graph);
    if (known) return known;
    const slots = new Map<string, Import>();
    for (const node of Object.values(graph.nodes))
        for (const edge of Object.values(node.imports)) {
            if (!edge.module) continue;
            const output = edge.module.exports?.find((entry) => entry.name === edge.output);
            if (output?.type.kind !== "ontologyReference" || !output.type.value.ontology)
                throw new TypeError("Invalid module export.");
            slots.set(edge.target, {
                ontology: output.type.value.ontology,
                name: output.name,
                target: output,
                signature: edge.module,
            });
        }
    unresolved.set(graph, slots);
    return slots;
}

function packaged(graph: ReleaseGraph, id: string) {
    const root = graph.nodes[id]!;
    const impl = root.implementation;
    if (
        root.exports ||
        root.router ||
        Object.keys(root.imports).length ||
        Object.keys(root.egress ?? {}).length
    )
        throw new TypeError("Install a standalone ontology with only instance inputs.");
    if (impl.kind === "adapter" && "artifact" in impl) return root;
    // A separately reviewed package must not acquire the installing user's
    // identity, persistent background access, or ambient host capabilities.
    if (impl.kind === "owned") {
        const { manifest } = graph.releases[impl.release]!;
        const { functions, actionTypes } = manifest.implementation ?? {};
        if (
            (!impl.storage || impl.storage === "memory") &&
            !requiresPersistence(manifest) &&
            !moduleObjects(manifest).length &&
            Object.values(functions ?? {}).every((f) => !f.external) &&
            Object.values(actionTypes ?? {}).every((a) => a.kind !== "external" && !("runAs" in a))
        )
            return root;
    }
    throw new TypeError("Only self-contained ontology implementations can be installed.");
}

// An installation supplies a whole signature to a single owning ontology.
// Grants on different owners must never be combined to satisfy a package.
function matchExports(parent: ReleaseGraph, graph: ReleaseGraph) {
    const slots = imports(parent);
    const outputs = new Map(
        Object.entries(graph.outputs ?? { ontology: graph.root }).map(([name, node]) => {
            const output = packaged(graph, node);
            return [
                name,
                {
                    node,
                    contract: nodeContract(graph, node),
                    parameters: output.parameters,
                },
            ] as const;
        })
    );
    if (outputs.size !== Object.keys(graph.nodes).length)
        throw new TypeError("Unexpected module implementation.");
    type Binding = { slot: string; node: string };
    const matches: Record<string, Binding>[] = [];
    for (const owner of Object.values(parent.nodes)) {
        if (owner.implementation.kind !== "owned") continue;
        const groups = new Map<string, Map<string, Binding>>();
        for (const { modules } of instanceParameters(parent, owner).values()) {
            for (const slot of modules.values()) {
                const entry = slots.get(slot)!;
                // A bare implementation has no export name. Its ID still has
                // to match the declared slot. Named bundles must match every name.
                const output = outputs.get(graph.outputs ? entry.name : "ontology");
                if (
                    !output ||
                    entry.signature.exports?.length !== outputs.size ||
                    !matchesOntology(entry.target, output.contract.ontology.id, output.contract.id) ||
                    !matchesModuleInputs(entry.signature, output.parameters)
                )
                    continue;
                const signature = moduleFingerprint(entry.signature);
                const group = groups.get(signature) ?? new Map<string, Binding>();
                if (group.has(entry.name)) throw new TypeError("Ambiguous module output.");
                group.set(entry.name, { slot, node: output.node });
                groups.set(signature, group);
            }
        }
        for (const group of groups.values())
            if (group.size === outputs.size) matches.push(Object.fromEntries(group));
    }
    if (matches.length !== 1) throw new TypeError("Expected one matching module.");
    return matches[0]!;
}

export function moduleBindings(catalog: Deployments, isolated: boolean) {
    const approve = Effect.fnUntraced(function* (
        graph: ReleaseGraph,
        target?: InstallationTarget,
        user?: Deployment["installedBy"]
    ) {
        const node = graph.nodes[graph.root]!;
        if (!target) {
            if (
                graph.outputs ||
                node.parameters ||
                (node.implementation.kind === "adapter" && node.implementation.dynamic)
            )
                return yield* failure(
                    "InvalidConfiguration",
                    "Choose the consuming deployment for this installation."
                );
            return;
        }
        if (!isolated)
            return yield* failure("InvalidConfiguration", "Customer packages require an isolated executor.");
        if (user === undefined) return yield* failure("Unauthenticated", "Sign in to install an ontology.");
        const consumer = yield* catalog.current(target.deployment);
        if (consumer.for || consumer.installedBy !== user)
            return yield* failure("Forbidden", "Only the application installer can approve an ontology.");
        const parent = yield* catalog.resolve(consumer.release);
        return yield* attempt(() => {
            const bindings = matchExports(parent, graph);
            return {
                deployment: consumer.name,
                release: consumer.release,
                generation: consumer.generation,
                bindings,
            };
        }, "The installed module must match one application's exports, contracts and permissions.");
    });
    const resolve = Effect.fnUntraced(function* (parent: Deployment, node: string, selection: unknown) {
        const selected = yield* Schema.decodeUnknownEffect(pin, { onExcessProperty: "error" })(
            selection
        ).pipe(Effect.mapError(denied));
        const provider = yield* catalog.current(selected.name).pipe(Effect.mapError(denied));
        const approval = provider.for;
        const binding = approval && Object.values(approval.bindings).find((entry) => entry.slot === node);
        if (
            !isolated ||
            !approval ||
            provider.release !== selected.release ||
            provider.generation !== selected.generation ||
            provider.installedBy === undefined ||
            provider.installedBy !== parent.installedBy ||
            approval.deployment !== parent.name ||
            approval.release !== parent.release ||
            approval.generation !== parent.generation ||
            !binding
        )
            return yield* denied();
        return { deployment: provider, node: binding.node };
    });
    const parameters = (deployment: Deployment, graph: ReleaseGraph, node: ReleaseNode) =>
        new Map(
            Array.from(
                instanceParameters(graph, node),
                ([id, { inputs, modules }]) =>
                    [
                        id,
                        {
                            inputs,
                            ...(modules.size && {
                                check: (values: Readonly<Record<string, unknown>>) =>
                                    Effect.forEach(
                                        modules,
                                        ([name, target]) => resolve(deployment, target, values[name]),
                                        { discard: true }
                                    ),
                            }),
                        },
                    ] as const
            )
        );
    const load = Effect.fnUntraced(function* (
        deployment: Deployment,
        parent: ReleaseGraph,
        node: string,
        values?: Readonly<Record<string, unknown>>
    ) {
        const slot = imports(parent).get(node);
        if (!slot || !values) return yield* denied();
        const provider = yield* resolve(deployment, node, values[moduleInput(slot.ontology)]);
        const graph = yield* catalog.resolve(provider.deployment.release);
        return { graph, ...provider };
    });
    return { approve, parameters, load };
}
