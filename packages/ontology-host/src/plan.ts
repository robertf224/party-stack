import { immutableDefinition, declaredEgress, type FunctionEgress } from "@party-stack/ontology-spec";
import {
    moduleSubscriptions,
    operationOwner,
    nodeOntology,
    type ReleaseGraph,
    type ReleaseNode,
} from "@party-stack/ontology-storage/module";
import { identity, type Deployment } from "./deployments.js";
import type { StorageLayout, OwnedHistory } from "@party-stack/ontology-spec";

export interface PlannedModule {
    /** Stable node in the release graph. A reference edge describes all future instances. */
    readonly id: string;
    readonly ontology: string;
    readonly version?: string;
    readonly implementation:
        | "owned"
        | "adapter"
        | "export"
        | "proxy"
        | "cachedProxy"
        | "replica"
        | "composed"
        | "parentObject";
    readonly adapter?:
        | { readonly name: string; readonly version: string }
        | { readonly artifact: string; readonly export: string };
    readonly storage?: StorageLayout;
    readonly history?: OwnedHistory;
    readonly egress?: ReleaseNode["egress"];
    readonly functionEgress?: FunctionEgress;
    readonly operations?: readonly {
        readonly actionType: string;
        readonly mode: "atomic" | "effect";
        readonly artifact: string;
        readonly export: string;
        readonly owner: string;
        readonly runAs?: string | number;
        readonly egress: readonly string[];
    }[];
    readonly revision?: string;
    readonly subscriptions?: readonly {
        readonly objectType: string;
        readonly key: string | number;
        readonly property: string;
        readonly kind: "onEnter" | "onChange" | "onExit" | "onSchedule";
    }[];
    readonly deferredActions?: readonly string[];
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
        if (impl.kind === "adapter")
            return "artifact" in impl
                ? { artifact: impl.artifact, export: impl.export }
                : { name: impl.name, version: deployment.adapters![impl.name]! };
    };
    const targets = (node: ReleaseNode, deployment: Deployment) =>
        Object.values(node.egress ?? {}).map((edge) => deployment.egress?.[edge.destination]);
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
        const manifest = impl.kind === "owned" ? source.releases[impl.release]!.manifest : undefined;
        const permissions = manifest ? declaredEgress(manifest.implementation.functions) : {};
        const rules = manifest ? moduleSubscriptions(manifest) : [];
        const operations = manifest
            ? Object.entries(manifest.implementation.actionTypes ?? {}).flatMap(([actionType, binding]) => {
                  if (binding.kind !== "operation") return [];
                  const { kind: _, ...spec } = binding;
                  return [
                      {
                          actionType,
                          ...spec,
                          egress: binding.egress ?? [],
                          owner: operationOwner(manifest, { actionType }).id,
                      },
                  ];
              })
            : [];
        const deferredActions = Object.entries(manifest?.implementation.actionTypes ?? {})
            .filter(([, action]) => action.kind === "program")
            .map(([name]) => name)
            .sort();
        nodes.push({
            ...(operations.length && { operations }),
            ...(deferredActions.length > 0 && { deferredActions }),
            ...(rules.length && {
                subscriptions: rules.map(({ definition, ...slot }) => ({ ...slot, kind: definition.kind })),
            }),
            ...(Object.keys(permissions).length > 0 && { functionEgress: permissions }),
            id,
            ontology: nodeOntology(source, node).id!,
            change,
            implementation: impl.kind === "upstream" ? impl.mode : impl.kind,
            ...(node.version && { version: node.version }),
            ...(adapter && { adapter }),
            ...(node.egress && { egress: node.egress }),
            ...(impl.kind === "owned" && {
                storage: impl.storage ?? "isolated",
                ...(impl.storage === "memory"
                    ? { history: { maxCommits: 0 } }
                    : impl.history && { history: impl.history }),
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
