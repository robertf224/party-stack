import { BackendError, classifyBackendFailure } from "@party-stack/ontology-backend";
import { immutableDefinition } from "@party-stack/ontology-spec";
import {
    compositionPlan,
    supportedRevision,
    compileUpgradePlan,
    moduleIdentity,
    moduleFingerprint as identity,
    moduleLineage,
    decodeGraph,
    encodeGraph,
    nodeOntology,
    verifyGraph,
    type ReleaseGraph,
    type ReleaseNode,
} from "@party-stack/ontology-storage/module";
import { Table, type TablesService, type Transaction } from "@party-stack/ontology-storage/tables";
import { Effect, Redacted } from "effect";

export function failure(kind: BackendError["kind"], message: string, cause?: unknown) {
    return new BackendError({
        operation: "host",
        kind,
        message,
        retryable: false,
        actionOutcome: "not-committed",
        ...(cause !== undefined && { cause: Redacted.make(cause) }),
    });
}
export const attempt = <A>(work: () => A, message: string) =>
    Effect.try({ try: work, catch: (cause) => failure("InvalidConfiguration", message, cause) });
export const protect = <A, E, R>(work: Effect.Effect<A, E, R>) =>
    work.pipe(
        Effect.mapError((cause) =>
            cause instanceof BackendError ? cause : classifyBackendFailure("host", cause)
        )
    );

/** A customer package is installed into one exact consuming application.
 * A new release or generation cannot inherit its predecessor's grants. */
export interface InstallationTarget {
    readonly deployment: string;
}
export interface InstallationApproval extends InstallationTarget {
    readonly release: string;
    readonly generation: number;
    readonly bindings: Readonly<Record<string, { readonly slot: string; readonly node: string }>>;
}
export interface Deployment {
    readonly for?: InstallationApproval;
    readonly name: string;
    readonly generation: number;
    readonly release: string;
    /** The authenticated installer. Never a bearer token or a snapshot of claims. */
    readonly installedBy?: import("@party-stack/ontology-spec/utils").UserId;
    /** BackendAdapter versions belong to the installation and are pinned across host restarts. */
    readonly adapters?: Readonly<Record<string, string>>;
    /** The release already pins all origins and grants. Also pin transport behavior. */
    readonly egress?: string;
    /** Current approvals, keyed by the exact node, slot and outbound binding.
     * Removing and later restoring a binding must start a new approval. */
    readonly egressRoots?: Readonly<Record<string, string>>;
}
// A partition can sleep through any number of deployments. Every admitted owned
// revision needs a path to the current one until an explicit retirement proves otherwise.
interface History {
    readonly key: string;
    readonly revisions: readonly string[];
    readonly identities: Readonly<Record<string, string>>;
}
const histories = Table.make<History>({ name: "ontology-host.history" });
const graphs = Table.make<string>({ name: "ontology-host.releases" });
const heads = Table.make<Deployment>({ name: "ontology-host.deployments" });
export { identity };
/** Changing a direct dependency can redirect a signer without changing its
 * code. Graph verification only permits one level of direct handler imports. */
export function egressRootKey(id: string, node: ReleaseNode, slot: string) {
    const edge = node.egress![slot]!;
    const imports = edge.handler?.imports?.map((name) => node.egress![name]);
    return identity(imports?.length ? [id, slot, edge, imports] : [id, slot, edge]);
}
const stale = () => failure("ViewReplaced", "The deployment changed. Resolve the binding again.");

/** Persistent, exact-digest release registry and deployment heads on the host's bootstrap store.
 * Publication never executes code. Only trusted control-plane callers receive these operations. */
export function makeDeployments(tables: TablesService) {
    const recent = new Map<string, ReleaseGraph>();
    const remember = (graph: ReleaseGraph) => {
        if (recent.size >= 32) recent.delete(recent.keys().next().value!);
        recent.set(graph.id, graph);
        return graph;
    };
    const inspect = Effect.fn("Deployment.inspect")(function* (input: ReleaseGraph) {
        const graph = yield* attempt(() => verifyGraph(input), "Invalid release graph.");
        for (const node of Object.values(graph.nodes))
            if (!nodeOntology(graph, node).id?.trim())
                return yield* failure(
                    "InvalidConfiguration",
                    "Every published module requires an ontology ID."
                );
        return graph;
    });
    const publish = Effect.fn("Deployment.publish")(function* (input: ReleaseGraph) {
        const graph = yield* inspect(input);
        const encoded = yield* attempt(() => encodeGraph(graph), "Invalid release encoding.");
        yield* protect(tables.insert(graphs, graph.id, encoded));
        remember(graph);
        return graph.id;
    });
    const resolve = Effect.fn("Deployment.resolve")(function* (id: string) {
        const loaded = recent.get(id);
        if (loaded) return loaded;
        const encoded = yield* protect(tables.get(graphs, id));
        if (!encoded) return yield* failure("NotFound", "Unknown module release.");
        return remember(yield* attempt(() => decodeGraph(encoded, id), "Invalid stored release."));
    });
    const current = Effect.fnUntraced(function* (name: string): Effect.fn.Return<Deployment, BackendError> {
        const head = yield* protect(tables.get(heads, name));
        if (!head) return yield* failure("NotFound", "Unknown deployment.");
        return immutableDefinition(head);
    });
    // An installation can itself consume another customer package. All the
    // approvals belong to the same installer and pin exact generations. Check
    // them on detached work too, where there is no caller to follow upstream.
    const checkApprovals = Effect.fnUntraced(function* (
        tx: Transaction,
        name: string,
        approval: InstallationApproval,
        installedBy: Deployment["installedBy"],
        forUpdate: boolean
    ) {
        const seen = new Set([name]);
        let link: InstallationApproval | undefined = approval;
        while (link) {
            if (seen.has(link.deployment)) return yield* stale();
            seen.add(link.deployment);
            const consumer: Deployment | undefined = yield* tx.get(heads, link.deployment, { forUpdate });
            if (!consumer || consumer.generation !== link.generation || consumer.release !== link.release)
                return yield* stale();
            if (installedBy === undefined || consumer.installedBy !== installedBy)
                return yield* failure("Forbidden", "Only the application installer can approve an ontology.");
            link = consumer.for;
        }
    });
    const check = Effect.fnUntraced(function* (deployment: Deployment) {
        const head = yield* current(deployment.name);
        if (head.generation !== deployment.generation || head.release !== deployment.release)
            return yield* stale();
        if (head.for) yield* protect(checkApprovals(tables, head.name, head.for, head.installedBy, false));
    });
    // Planning and activation run the same lineage and migration checks.
    // Only activation writes history, together with the new deployment head.
    const transition = Effect.fn("Deployment.transition")(function* (
        apply: boolean,
        name: string,
        graph: ReleaseGraph,
        expected?: number | null,
        adapters?: Readonly<Record<string, string>>,
        egress?: Deployment["egress"],
        installedBy?: Deployment["installedBy"],
        approval?: InstallationApproval
    ) {
        if (!name.trim()) return yield* failure("InvalidConfiguration", "Expected a deployment name.");
        const release = graph.id;
        const roots = Object.entries(graph.nodes).flatMap(([id, node]) =>
            Object.entries(node.egress ?? {}).flatMap(([slot, binding]) =>
                binding.reference ? [egressRootKey(id, node, slot)] : []
            )
        );
        const shapes = Object.entries(graph.nodes).map(([id, node]) => {
            const ir = nodeOntology(graph, node);
            const { implementation: impl } = node;
            const manifest = impl.kind === "owned" ? graph.releases[impl.release]!.manifest : undefined;
            const identities = new Map(manifest && moduleLineage(manifest));
            if (impl.kind === "composed") {
                // A slot rename selects a different physical store even when
                // both versions satisfy the same structural contract.
                const plan = compositionPlan(node);
                for (const kind of ["objects", "actions", "functions"] as const)
                    for (const [member, slot] of Object.entries(plan[kind])) {
                        const target = node.imports[slot]!.target;
                        const original = plan.originals[kind];
                        identities.set(
                            "composition:" + kind + ":" + member,
                            Object.hasOwn(original, member) ? identity([target, original[member]]) : target
                        );
                    }
            }
            return {
                id,
                key: identity([
                    ir.id,
                    impl.kind,
                    undefined,
                    [], // Preserve the original unpartitioned storage lineage.
                    {},
                    ...(impl.kind === "owned" && impl.storage ? [impl.storage] : []),
                    ...(impl.kind === "owned" && impl.history?.maxCommits === 0 ? ["watch-only"] : []),
                    ...(impl.kind === "upstream" ? [impl.mode] : []),
                    // Updating the implementation in place keeps the instance address.
                    ...(impl.kind === "adapter" ? ["name" in impl ? impl.name : null] : []),
                ]),
                manifest,
                identities,
            };
        });
        return yield* protect(
            tables.transaction((tx) =>
                Effect.gen(function* () {
                    if (approval) yield* checkApprovals(tx, name, approval, installedBy, apply);
                    const previous = yield* tx.get(heads, name, { forUpdate: apply });
                    if (
                        previous &&
                        (previous.for?.deployment !== approval?.deployment ||
                            identity(previous.for?.bindings ?? {}) !== identity(approval?.bindings ?? {}))
                    )
                        return yield* failure("Conflict", "A deployment cannot change installation targets.");
                    if (expected !== undefined && expected !== (previous?.generation ?? null))
                        return yield* failure("Conflict", "Deployment generation changed.");
                    if (previous?.installedBy !== undefined && previous.installedBy !== installedBy)
                        return yield* failure("Forbidden", "Only the installer can change this deployment.");
                    if (
                        previous?.release === release &&
                        roots.every((key) => previous.egressRoots?.[key]) &&
                        previous.installedBy === installedBy &&
                        identity([previous.adapters, previous.egress, previous.for]) ===
                            identity([adapters, egress, approval])
                    )
                        return { previous, result: { ...previous, changed: false } };
                    for (const { id, key, manifest, identities } of shapes) {
                        const path = JSON.stringify([name, id]);
                        const history = yield* tx.get(histories, path, { forUpdate: apply });
                        if (history && history.key !== key)
                            return yield* failure(
                                "Conflict",
                                "Changing an installed identity or instance key requires an explicit move."
                            );
                        const revisions = new Set(history?.revisions);
                        const recorded = { ...history?.identities };
                        if (manifest) {
                            for (const prior of revisions) {
                                const key = "revision:" + prior;
                                if (identities.has(key)) continue;
                                // Each dormant tenant can be on a different
                                // composition. Validate only installed paths.
                                const priorDefinition = yield* Effect.try({
                                    try: () => {
                                        const from = supportedRevision(manifest, prior);
                                        if (!from) throw new TypeError("Unknown revision.");
                                        compileUpgradePlan(manifest, from);
                                        return moduleIdentity(from).definition;
                                    },
                                    catch: (cause) =>
                                        failure(
                                            "SchemaMismatch",
                                            "Missing migration from an installed revision of " + id,
                                            cause
                                        ),
                                });
                                identities.set(key, priorDefinition);
                            }
                            revisions.add(manifest.revision);
                        }
                        for (const [entry, value] of identities) {
                            if (Object.hasOwn(recorded, entry) && recorded[entry] !== value)
                                return yield* failure(
                                    "Conflict",
                                    entry.startsWith("composition:")
                                        ? "Changing a composed member’s owner requires an explicit move."
                                        : "An immutable module identity changed at " + id
                                );
                            recorded[entry] = value;
                        }
                        if (apply)
                            yield* tx.put(histories, path, {
                                key,
                                revisions: [...revisions],
                                identities: recorded,
                            });
                    }
                    const generation = (previous?.generation ?? 0) + 1;
                    const next = {
                        name,
                        release,
                        generation,
                        ...(installedBy !== undefined && { installedBy }),
                        ...(approval && { for: approval }),
                        ...(adapters && { adapters }),
                        ...(egress && { egress }),
                        ...(roots.length && {
                            egressRoots: Object.fromEntries(
                                roots.map((key) => [
                                    key,
                                    previous?.egressRoots?.[key] ?? identity([name, key, generation]),
                                ])
                            ),
                        }),
                    };
                    if (apply) {
                        if (previous) yield* tx.put(heads, name, next);
                        else if (!(yield* tx.insert(heads, name, next)))
                            return yield* failure("Conflict", "Deployment already exists.");
                    }
                    return { previous, result: { ...next, changed: true } };
                })
            )
        );
    });
    const activate = Effect.fn("Deployment.activate")(function* (
        name: string,
        release: string,
        expected?: number | null,
        adapters?: Deployment["adapters"],
        egress?: Deployment["egress"],
        installedBy?: Deployment["installedBy"],
        approval?: InstallationApproval
    ) {
        const graph = yield* resolve(release);
        return (yield* transition(true, name, graph, expected, adapters, egress, installedBy, approval))
            .result;
    });
    const preview = (
        name: string,
        graph: ReleaseGraph,
        pins?: Deployment["adapters"],
        egress?: Deployment["egress"],
        installedBy?: Deployment["installedBy"],
        approval?: InstallationApproval
    ) => transition(false, name, graph, undefined, pins, egress, installedBy, approval);
    return { inspect, publish, resolve, current, check, activate, preview };
}
export type Deployments = ReturnType<typeof makeDeployments>;
