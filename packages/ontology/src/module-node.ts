import { layer, nodePlatform } from "@party-stack/node-runtime";
import { deploy } from "@party-stack/ontology-backend/owned";
import { makeHost, type HostOptions } from "@party-stack/ontology-host";
import { requirements } from "@party-stack/ontology-spec";
import { RuntimePartition } from "@party-stack/runtime";
import { Effect } from "effect";
import type { OntologyTarget } from "./OntologyPullConfig.js";
import type { FunctionResolvers } from "@party-stack/ontology-backend/owned";

export { loadTrustedJavaScript } from "@party-stack/ontology-host/node";
/** A leaf installs into a single partition. A linked graph needs an
 * installation name and a host to resolve its partitions on demand. */
export function localTarget(
    options: { readonly dataDirectory?: string } & (
        | ({ readonly owner: string; readonly namespace: string } & FunctionResolvers)
        | { readonly deployment: string; readonly host?: HostOptions }
    )
): Required<Pick<OntologyTarget, "deploy">> {
    return {
        deploy: (release) => {
            if ("deployment" in options && "nodes" in release)
                return Effect.gen(function* () {
                    const host = yield* makeHost(options.host);
                    const installed = yield* host.deploy(options.deployment, release);
                    return { id: installed.release, changed: installed.changed };
                }).pipe(Effect.provide(nodePlatform({ dataDirectory: options.dataDirectory })));
            if ("deployment" in options || "nodes" in release)
                return Effect.fail(
                    new Error(
                        "A linked application requires a deployment target. A single module requires an owner and namespace."
                    )
                );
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
    };
}

export { bundleModule, bundleDeployment } from "./bundle.js";
