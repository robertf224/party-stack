import { layer, nodePlatform } from "@party-stack/node-runtime";
import { deploy } from "@party-stack/ontology-backend/owned";
import {
    hostingOntology,
    makeHost,
    openHosting,
    type HostOptions,
    type InstallationPolicy,
    type InstallationTarget,
} from "@party-stack/ontology-host";
import { requirements } from "@party-stack/ontology-spec";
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
    readonly host: HostOptions<C> & { readonly installation: InstallationPolicy<C> };
    /** Read when the command runs, outside of release and plan serialization. */
    readonly credential: Effect.Effect<C, unknown, Scope.Scope>;
};

function hostedTarget<C>(options: Hosted<C>): Required<Pick<OntologyTarget, "review" | "deploy">> {
    const platform = nodePlatform({ dataDirectory: options.dataDirectory });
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
        // The host catalog persists. The CLI's own replica and its action
        // outbox must never survive this authenticated command.
        const client = yield* makeOntologyReplica<typeof hostingOntology.Type>({
            ir: hostingOntology,
            backend,
        }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)));
        return { host, client };
    });
    const target = { name: options.deployment, ...(options.for && { for: options.for }) };
    const invalid = () => Effect.fail(new Error("A hosted target requires a linked release graph."));
    return {
        review: (release) =>
            Effect.gen(function* () {
                if (!("nodes" in release)) return yield* invalid();
                const { host, client } = yield* open;
                const id = yield* host.publish(release);
                return yield* client.functions.plan({ ...target, release: id });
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
