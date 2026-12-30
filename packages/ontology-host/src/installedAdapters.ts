import { ontologyDefinitionContractSignature } from "@party-stack/ontology-storage";
import {
    instanceParameters,
    moduleFingerprint,
    type ReleaseGraph,
    type ReleaseNode,
} from "@party-stack/ontology-storage/module";
import { Effect, Schema } from "effect";
import { attempt, failure, type AdapterTarget, type Deployment, type Deployments } from "./deployments.js";

const denied = () => failure("NotFound", "Adapter installation unavailable.");
const pin = Schema.Struct({ name: Schema.String, release: Schema.String, generation: Schema.Int });
const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
// The consumer and package must agree on each capability, including
// paths and verbs. The selector itself never enters the guest environment.
const signature = (node: ReleaseNode, slot: boolean) => {
    const impl = node.implementation;
    if (impl.kind !== "adapter") throw new TypeError("Expected an adapter.");
    return moduleFingerprint({
        contract: ontologyDefinitionContractSignature(impl.ontology),
        dynamic: !!impl.dynamic,
        imports: (node.parameters?.imports ?? [])
            .filter((f) => !slot || f.name !== "implementation")
            .sort(byName),
        types: [...(node.parameters?.types ?? [])].sort(byName),
        keys: node.parameters?.objectKeys ?? {},
    });
};
function packaged(graph: ReleaseGraph) {
    const root = graph.nodes[graph.root]!;
    const impl = root.implementation;
    if (
        impl.kind !== "adapter" ||
        !("artifact" in impl) ||
        Object.keys(graph.nodes).length !== 1 ||
        root.exports ||
        root.router ||
        Object.keys(root.imports).length ||
        Object.keys(root.egress ?? {}).length
    )
        throw new TypeError("Install a standalone packaged adapter with only instance inputs.");
    return { root, impl };
}

export function installedAdapters(catalog: Deployments, isolated: boolean) {
    const approve = Effect.fnUntraced(function* (
        graph: ReleaseGraph,
        target?: AdapterTarget,
        user?: Deployment["installedBy"]
    ) {
        const node = graph.nodes[graph.root]!;
        if (!target) {
            if (node.implementation.kind === "adapter" && (node.parameters || node.implementation.dynamic))
                return yield* failure(
                    "InvalidConfiguration",
                    "Choose the consuming deployment and adapter for this installation."
                );
            return;
        }
        if (!isolated)
            return yield* failure("InvalidConfiguration", "Customer adapters require an isolated executor.");
        if (user === undefined) return yield* failure("Unauthenticated", "Sign in to install an adapter.");
        const consumer = yield* catalog.current(target.deployment);
        if (consumer.for || consumer.installedBy !== user)
            return yield* failure("Forbidden", "Only the application installer can approve an adapter.");
        const parent = yield* catalog.resolve(consumer.release);
        return yield* attempt(() => {
            const { root } = packaged(graph);
            const slots = Object.entries(parent.nodes).filter(
                ([, n]) =>
                    n.implementation.kind === "adapter" &&
                    "installed" in n.implementation &&
                    n.implementation.ontology.id === target.adapter
            );
            if (slots.length !== 1 || signature(slots[0]![1], true) !== signature(root, false))
                throw new TypeError("Mismatched adapter contract or permissions.");
            return {
                deployment: consumer.name,
                release: consumer.release,
                generation: consumer.generation,
                adapter: target.adapter,
                node: slots[0]![0],
            };
        }, "The installed adapter must match a unique slot, contract and set of permissions.");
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
                ([id, { inputs, adapter }]) =>
                    [
                        id,
                        {
                            inputs,
                            ...(adapter && {
                                check: (values: Readonly<Record<string, unknown>>) =>
                                    Effect.asVoid(resolve(deployment, adapter, values.implementation)),
                            }),
                        },
                    ] as const
            )
        );
    const load = Effect.fnUntraced(function* (deployment: Deployment, node: string, selection: unknown) {
        const provider = yield* resolve(deployment, node, selection);
        const graph = yield* catalog.resolve(provider.release);
        const { impl } = yield* attempt(() => packaged(graph), "Invalid installed adapter.");
        return { graph, impl };
    });
    return { approve, parameters, load };
}
