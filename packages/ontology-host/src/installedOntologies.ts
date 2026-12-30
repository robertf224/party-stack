import { ontologyDefinitionContractSignature } from "@party-stack/ontology-storage";
import {
    instanceParameters,
    moduleFingerprint,
    moduleObjects,
    nodeOntology,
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
const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
// The consumer and package must agree on each capability, including
// paths and verbs. The selector itself never enters the guest environment.
const signature = (graph: ReleaseGraph, node: ReleaseNode) => {
    const impl = node.implementation;
    const ontology = nodeOntology(graph, node);
    return moduleFingerprint({
        id: ontology.id,
        contract: ontologyDefinitionContractSignature(ontology),
        dynamic: "dynamic" in impl && !!impl.dynamic,
        imports: (node.parameters?.imports ?? [])
            .filter((f) => impl.kind !== "installed" || f.name !== "deployment")
            .sort(byName),
        types: [...(node.parameters?.types ?? [])].sort(byName),
        keys: node.parameters?.objectKeys ?? {},
    });
};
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

export function installedOntologies(catalog: Deployments, isolated: boolean) {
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
            const slots = Object.entries(parent.nodes).filter(
                ([, n]) =>
                    n.implementation.kind === "installed" && n.implementation.ontology.id === target.ontology
            );
            if (slots.length !== 1 || signature(parent, slots[0]![1]) !== signature(graph, root))
                throw new TypeError("Mismatched ontology contract or permissions.");
            return {
                deployment: consumer.name,
                release: consumer.release,
                generation: consumer.generation,
                ontology: target.ontology,
                node: slots[0]![0],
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
            approval.node !== node
        )
            return yield* denied();
        return provider;
    });
    const parameters = (deployment: Deployment, graph: ReleaseGraph, node: ReleaseNode) =>
        new Map(
            Array.from(
                instanceParameters(graph, node),
                ([id, { inputs, installed }]) =>
                    [
                        id,
                        {
                            inputs,
                            ...(installed && {
                                check: (values: Readonly<Record<string, unknown>>) =>
                                    Effect.asVoid(resolve(deployment, installed, values.deployment)),
                            }),
                        },
                    ] as const
            )
        );
    const load = Effect.fnUntraced(function* (deployment: Deployment, node: string, selection: unknown) {
        const provider = yield* resolve(deployment, node, selection);
        const graph = yield* catalog.resolve(provider.release);
        return { graph, deployment: provider };
    });
    return { approve, parameters, load };
}
