import { classifyBackendFailure } from "@party-stack/ontology-backend";
import { makeOntologyWorkerClient } from "@party-stack/ontology-server/rpc/worker";
import { Effect } from "effect";
import { withWorkerPlatform, type ExpoWorkerPort } from "./platform.js";

export { withWorkerPlatform, workerRunner, type ExpoWorkerPort } from "./platform.js";

/** A factory gives the view ownership of a dedicated worker. Pass an existing port when its
 * session is already scoped by the application, for example to multiplex another RPC service. */
export const workerClient = Effect.fnUntraced(function* (
    source: ExpoWorkerPort | (() => Promise<{ readonly port: ExpoWorkerPort; close(): Promise<void> }>),
    options?: Parameters<typeof makeOntologyWorkerClient>[0]
) {
    const port =
        typeof source === "function"
            ? (yield* Effect.acquireRelease(
                  Effect.tryPromise({
                      try: source,
                      catch: (cause) => classifyBackendFailure("expo.worker.start", cause),
                  }),
                  (session) => Effect.promise(() => session.close())
              )).port
            : source;
    return yield* withWorkerPlatform(makeOntologyWorkerClient(options), port);
});
