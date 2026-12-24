import { Buffer } from "node:buffer";
import { layer } from "@party-stack/node-runtime";
import { BackendError } from "@party-stack/ontology-backend";
import { deploy } from "@party-stack/ontology-backend/owned";
import { RuntimePartition } from "@party-stack/runtime";
import { Effect, Redacted } from "effect";
import type { OntologyTarget } from "./OntologyPullConfig.js";
import type { FunctionResolvers } from "@party-stack/ontology-backend/owned";

/** Only for trusted, bundled ESM. Runs in the current Node process with all of
 * its privileges. Do not supply this loader for untrusted or remote authors. */
export const loadTrustedJavaScript: NonNullable<FunctionResolvers["loadJavaScript"]> = ({ source }) =>
    Effect.tryPromise({
        try: async () => {
            const url = "data:text/javascript;base64," + Buffer.from(source, "utf8").toString("base64");
            return (await import(/* @vite-ignore */ url)) as Record<string, unknown>;
        },
        catch: (cause) =>
            new BackendError({
                operation: "deploy",
                kind: "InvalidConfiguration",
                retryable: false,
                message: "The JavaScript artifact could not be loaded.",
                cause: Redacted.make(cause),
            }),
    });

/** Bind deployment to one SQLite-backed Node runtime. Loading code requires
 * an explicit loader even on a local target. A deployment never starts a server. */
export function localTarget(
    options: {
        readonly owner: string;
        readonly namespace: string;
        readonly dataDirectory?: string;
    } & FunctionResolvers
): Required<Pick<OntologyTarget, "deploy">> {
    const { owner, namespace, dataDirectory, ...bindings } = options;
    return {
        deploy: (release) =>
            deploy(release, bindings).pipe(
                Effect.provide(layer({ dataDirectory })),
                Effect.provideService(RuntimePartition, { owner, namespace }),
                Effect.map(({ id, changed }) => ({ id, changed }))
            ),
    };
}

export { bundleModule } from "./bundle.js";
