import { moduleInput } from "@party-stack/ontology-spec/utils";
import {
    instanceParameters,
    matchesModuleInputs,
    nodeContract,
    moduleObjects,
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

const denied = () => failure("NotFound", "Ontology installation unavailable.");
const pin = Schema.Struct({ name: Schema.String, release: Schema.String, generation: Schema.Int });
// Index unresolved imports by their verified path. Only the parent can
// resolve these pins. The selected module receives its own inputs alone.
const unresolved = new WeakMap<
    ReleaseGraph,
    Map<string, { ontology: string; edge: ReleaseNode["imports"][string] }>
>();
function imports(graph: ReleaseGraph) {
    const known = unresolved.get(graph);
    if (known) return known;
    const slots = new Map<string, { ontology: string; edge: ReleaseNode["imports"][string] }>();
    for (const node of Object.values(graph.nodes))
        for (const edge of Object.values(node.imports)) {
            const output = edge.module?.exports?.[0]?.type;
            if (output?.kind === "ontologyReference")
                slots.set(edge.target, { ontology: output.value.ontology, edge });
        }
    unresolved.set(graph, slots);
    return slots;
}

function packaged(graph: ReleaseGraph) {
    const root = graph.nodes[graph.root]!;
    const impl = root.implementation;
    if (
        Object.keys(graph.nodes).length !== 1 ||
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

export function moduleBindings(catalog: Deployments, isolated: boolean) {
    const approve = Effect.fnUntraced(function* (
        graph: ReleaseGraph,
        target?: InstallationTarget,
        user?: Deployment["installedBy"]
    ) {
        const node = graph.nodes[graph.root]!;
        if (!target) {
            if (node.parameters || (node.implementation.kind === "adapter" && node.implementation.dynamic))
                return yield* failure(
                    "InvalidConfiguration",
                    "Choose the consuming deployment and ontology for this installation."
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
            const root = packaged(graph);
            const slots = [...imports(parent).values()].filter((s) => s.ontology === target.ontology);
            const edge = slots[0]?.edge;
            const dynamic = root.implementation.kind === "adapter" && !!root.implementation.dynamic;
            if (
                slots.length !== 1 ||
                !edge?.module ||
                edge.contract !== nodeContract(graph).id ||
                (edge.module.exports?.[0]?.contract === undefined) !== dynamic ||
                !matchesModuleInputs(edge.module, root.parameters)
            )
                throw new TypeError("Mismatched ontology contract or permissions.");
            return {
                deployment: consumer.name,
                release: consumer.release,
                generation: consumer.generation,
                ontology: target.ontology,
                slot: edge.target,
            };
        }, "The installed ontology must match a unique slot, contract and set of permissions.");
    });
    const resolve = Effect.fnUntraced(function* (parent: Deployment, node: string, selection: unknown) {
        const selected = yield* Schema.decodeUnknownEffect(pin, { onExcessProperty: "error" })(
            selection
        ).pipe(Effect.mapError(denied));
        const provider = yield* catalog.current(selected.name).pipe(Effect.mapError(denied));
        const approval = provider.for;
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
            approval.slot !== node
        )
            return yield* denied();
        return provider;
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
        const graph = yield* catalog.resolve(provider.release);
        return { graph, deployment: provider };
    });
    return { approve, parameters, load };
}
