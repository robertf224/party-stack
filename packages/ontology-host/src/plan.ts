import { immutableDefinition } from "@party-stack/ontology-spec";
import { nodeOntology, type ReleaseGraph, type ReleaseNode } from "@party-stack/ontology-storage/module";
import { identity, type Deployment } from "./deployments.js";
import type { StorageLayout } from "@party-stack/ontology-spec";

export interface PlannedModule {
    /** Stable node in the release graph. A reference edge describes all future instances. */
    readonly id: string;
    readonly ontology: string;
    readonly version?: string;
    readonly implementation:
        | "owned"
        | "adapter"
        | "proxy"
        | "cachedProxy"
        | "replica"
        | "composed"
        | "parentObject";
    readonly adapter?: { readonly name: string; readonly version: string };
    readonly storage?: StorageLayout;
    readonly networks?: ReleaseNode["networks"];
    readonly revision?: string;
    readonly imports: Readonly<
        Record<string, { readonly node: string; readonly via: "reference" | "import" | "lexical" }>
    >;
    readonly change: "add" | "update" | "keep" | "remove";
}

/** Serializable inspection result. No executable sources or target credentials. */
export interface DeploymentPlan extends Deployment {
    readonly expected: number | null;
    readonly changed: boolean;
    readonly nodes: readonly PlannedModule[];
}

export function describePlan(
    target: Deployment & { readonly changed: boolean },
    graph: ReleaseGraph,
    previous?: Deployment,
    old?: ReleaseGraph
): DeploymentPlan {
    const driver = (node: ReleaseNode, deployment: Deployment) => {
        const impl = node.implementation;
        if (impl.kind === "adapter") return { name: impl.name, version: deployment.adapters![impl.name]! };
    };
    const targets = (node: ReleaseNode, deployment: Deployment) =>
        Object.values(node.networks ?? {}).map((edge) => deployment.networks?.[edge.network]);
    const nodes: PlannedModule[] = [];
    const ids = new Set([...Object.keys(graph.nodes), ...Object.keys(old?.nodes ?? {})]);
    for (const id of [...ids].sort()) {
        const before = old?.nodes[id];
        const after = graph.nodes[id];
        const node = after ?? before!;
        const source = after ? graph : old!;
        const adapter = driver(node, after ? target : previous!);
        const impl = node.implementation;
        const change = !after
            ? "remove"
            : !before
              ? "add"
              : identity([before, driver(before, previous!), targets(before, previous!)]) ===
                  identity([node, adapter, targets(node, target)])
                ? "keep"
                : "update";
        nodes.push({
            id,
            ontology: nodeOntology(source, node).id!,
            change,
            implementation: impl.kind === "upstream" ? impl.mode : impl.kind,
            ...(node.version && { version: node.version }),
            ...(adapter && { adapter }),
            ...(node.networks && { networks: node.networks }),
            ...(impl.kind === "owned" && {
                storage: impl.storage ?? "isolated",
                revision: source.releases[impl.release]!.manifest.revision,
            }),
            imports: Object.fromEntries(
                Object.entries(node.imports).map(([name, link]) => [
                    name,
                    {
                        node: link.target,
                        via: link.scope
                            ? ("lexical" as const)
                            : link.reference
                              ? ("reference" as const)
                              : ("import" as const),
                    },
                ])
            ),
        });
    }
    return immutableDefinition({ ...target, expected: previous?.generation ?? null, nodes });
}
