import { layer, nodePlatform } from "@party-stack/node-runtime";
import { deploy } from "@party-stack/ontology-backend/owned";
import {
    hostingOntology,
    makeHost,
    openHosting,
    openRegistry,
    registryOntology,
    type HostOptions,
    type InstallationPolicy,
    type InstallationTarget,
    type PublicationPolicy,
} from "@party-stack/ontology-host";
import { requirements } from "@party-stack/ontology-spec";
import { encodeGraph } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform, RuntimePartition } from "@party-stack/runtime";
import { Effect, type Scope } from "effect";
import { makeOntologyReplica } from "./live/OntologyReplica.js";
import type { OntologyTarget } from "./OntologyPullConfig.js";
import type { FunctionResolvers } from "@party-stack/ontology-backend/owned";

export { loadTrustedJavaScript } from "@party-stack/ontology-host/node";
type Local = { readonly dataDirectory?: string };
type Single = Local & { readonly owner: string; readonly namespace: string } & FunctionResolvers;
type Hosted<C> = Local & {
    readonly deployment: string;
    readonly for?: InstallationTarget;
    readonly host: HostOptions<C> & {
        readonly installation: InstallationPolicy<C>;
        readonly publication: PublicationPolicy<C>;
    };
    /** Read when the command runs, outside of release and plan serialization. */
    readonly credential: Effect.Effect<C, unknown, Scope.Scope>;
};

function hostedTarget<C>(options: Hosted<C>): Required<Pick<OntologyTarget, "review" | "deploy">> {
    const platform = nodePlatform({ dataDirectory: options.dataDirectory });
    // The catalog persists. The CLI's replicas, uploads and action outboxes
    // must never survive the authenticated command.
    const memory = Platform.layer(MemoryRuntime.layer);
    const open = Effect.gen(function* () {
        if (!options.host?.installation || !Effect.isEffect(options.credential))
            return yield* Effect.fail(
                new Error("A hosted target requires host.installation and a credential effect.")
            );
        const credential = yield* options.credential.pipe(
            Effect.mapError(() => new Error("Could not obtain an installation credential."))
        );
        const host = yield* makeHost(options.host);
        const { backend } = yield* openHosting(host, credential);
        const client = yield* makeOntologyReplica<typeof hostingOntology.Type>({
            ir: hostingOntology,
            backend,
        }).pipe(Effect.provide(memory));
        return { host, credential, client };
    });
    const target = { name: options.deployment, ...(options.for && { for: options.for }) };
    const invalid = () => Effect.fail(new Error("A hosted target requires a linked release graph."));
    return {
        review: (release) =>
            Effect.gen(function* () {
                if (!("nodes" in release)) return yield* invalid();
                const { host, credential, client } = yield* open;
                const { backend } = yield* openRegistry(host, credential);
                const registry = yield* makeOntologyReplica<typeof registryOntology.Type>({
                    ir: registryOntology,
                    backend,
                }).pipe(Effect.provide(memory));
                const graph = yield* Effect.try(
                    () => new Blob([encodeGraph(release)], { type: "application/json" })
                );
                const { result } = yield* registry.actions.publish({ release: release.id, graph });
                return yield* client.functions.plan({ ...target, release: result });
            }).pipe(Effect.provide(platform)),
        deploy: (release, review) =>
            Effect.gen(function* () {
                if (!("nodes" in release)) return yield* invalid();
                if (!review)
                    return yield* Effect.fail(
                        new Error("Supply the digest from ontology plan with --review.")
                    );
                const { client } = yield* open;
                const { result } = yield* client.actions.deploy({ ...target, release: release.id, review });
                return { id: result.release, changed: result.changed };
            }).pipe(Effect.provide(platform)),
    };
}

/** A leaf installs into a single partition. A linked graph requires an
 * authenticated installer and explicit approval of the planned deployment. */
export function localTarget<C>(options: Hosted<C>): Required<Pick<OntologyTarget, "review" | "deploy">>;
export function localTarget(options: Single): Required<Pick<OntologyTarget, "deploy">>;
export function localTarget<C>(options: Hosted<C> | Single) {
    if ("deployment" in options) return hostedTarget(options);
    return {
        deploy: (release) => {
            if ("nodes" in release)
                return Effect.fail(new Error("A linked application requires a deployment target."));
            if (requirements(release).length)
                return Effect.fail(
                    new Error(
                        "Unresolved ontology imports. Supply them with provide and deploy the assembled application."
                    )
                );
            const { owner, namespace, dataDirectory, ...bindings } = options;
            return deploy(release, bindings).pipe(
                Effect.provide(layer({ dataDirectory })),
                Effect.provideService(RuntimePartition, { owner, namespace }),
                Effect.map(({ id, changed }) => ({ id, changed }))
            );
        },
    } satisfies OntologyTarget;
}

export { bundleModule, bundleDeployment } from "./bundle.js";
