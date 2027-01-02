import {
    immutableDefinition,
    type FunctionBinding,
    type ActionBinding,
    usesActionState,
} from "@party-stack/ontology-spec";
import { derivedEgress } from "@party-stack/ontology-spec/utils";
import {
    moduleSubscriptions,
    stateOwner,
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
    readonly dynamic?: true;
    readonly parameters?: ReleaseNode["parameters"];
    readonly constants?: ReleaseNode["constants"];
    readonly adapter?:
        | { readonly name: string; readonly version: string }
        | { readonly artifact: string; readonly export: string };
    readonly storage?: StorageLayout;
    readonly history?: OwnedHistory;
    /** Only executable action programs are listed. Policy controls who can invoke them. */
    readonly egress?: Readonly<
        Record<
            string,
            NonNullable<ReleaseNode["egress"]>[string] & {
                readonly issuedBy?: readonly string[];
            }
        >
    >;
    readonly router?: ReleaseNode["router"];
    readonly functions?: Readonly<Record<string, FunctionBinding>>;
    /** The same binding as the release, plus the resolved private state owner. */
    readonly actionTypes?: Readonly<Record<string, ActionBinding & { readonly owner?: string }>>;
    readonly revision?: string;
    readonly subscriptions?: readonly {
        readonly objectType: string;
        readonly key: string | number;
        readonly property: string;
        readonly kind: import("@party-stack/ontology-spec").SubscriptionDefinition["kind"];
    }[];
    readonly imports: Readonly<
        Record<
            string,
            {
                readonly node: string;
                readonly via: "reference" | "import" | "lexical";
                readonly module?: ReleaseNode["imports"][string]["module"];
                readonly source?: ReleaseNode["imports"][string]["source"];
                readonly output?: string | undefined;
            }
        >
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
    previous: Deployment | undefined,
    old: ReleaseGraph | undefined,
    remote: (
        name: string,
        version: string
    ) => import("@party-stack/ontology-spec").ReleaseManifest | undefined
): DeploymentPlan {
    const driver = (node: ReleaseNode, deployment: Deployment) => {
        const impl = node.implementation;
        if (impl.kind === "adapter")
            return "artifact" in impl
                ? { artifact: impl.artifact, export: impl.export }
                : { name: impl.name, version: deployment.adapters![impl.name]! };
    };
    const targets = (node: ReleaseNode, deployment: Deployment) => node.egress && deployment.egress;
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
        const manifest =
            impl.kind === "owned"
                ? source.releases[impl.release]!.manifest
                : adapter?.name !== undefined
                  ? remote(adapter.name, adapter.version)
                  : undefined;
        const ir = nodeOntology(source, node);
        const issuers = new Map<string, string[]>();
        if (manifest && node.egress)
            for (const action of ir.actionTypes) {
                for (const slot of derivedEgress(action.program)) {
                    const entries = issuers.get(slot) ?? [];
                    entries.push(action.name);
                    issuers.set(slot, entries);
                }
            }
        const functions = manifest?.implementation?.functions;
        const rules = manifest ? moduleSubscriptions(manifest) : [];
        const actions = manifest?.implementation?.actionTypes;
        const actionTypes =
            manifest &&
            actions &&
            Object.fromEntries(
                Object.entries(actions).map(([actionType, binding]) => [
                    actionType,
                    usesActionState(binding)
                        ? { ...binding, owner: stateOwner(manifest, { actionType }).id }
                        : binding,
                ])
            );
        nodes.push({
            ...(actionTypes && { actionTypes }),
            ...(rules.length && {
                subscriptions: rules.map(({ definition, ...slot }) => ({ ...slot, kind: definition.kind })),
            }),
            ...(functions && Object.keys(functions).length && { functions }),
            id,
            ontology: ir.id!,
            change,
            implementation: impl.kind === "upstream" ? impl.mode : impl.kind,
            ...(node.version && { version: node.version }),
            ...(adapter && { adapter }),
            ...(impl.kind === "adapter" && impl.dynamic && { dynamic: true as const }),
            ...(node.parameters && { parameters: node.parameters }),
            ...(node.constants && { constants: node.constants }),
            ...(node.egress && {
                egress: Object.fromEntries(
                    Object.entries(node.egress).map(([slot, binding]) => [
                        slot,
                        issuers.has(slot) ? { ...binding, issuedBy: issuers.get(slot)! } : binding,
                    ])
                ),
            }),
            ...(node.router && { router: node.router }),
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
                        ...(link.source && { source: link.source }),
                        ...(link.module && { module: link.module, output: link.output }),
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
