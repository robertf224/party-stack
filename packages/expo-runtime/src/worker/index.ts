import { classifyBackendFailure } from "@party-stack/ontology-backend";
import { makeOntologyWorkerClient } from "@party-stack/ontology-server/rpc/worker";
import { Effect } from "effect";
import { withWorkerPlatform, type ExpoWorkerPort } from "./platform.js";

export { runExpoReplicaWorker, serveOntologyWorker } from "./runner.js";
export { withWorkerPlatform, workerRunner, type ExpoWorkerPort } from "./platform.js";

interface WorkerSession {
    readonly port: ExpoWorkerPort;
    readonly ready?: Promise<void>;
    close(): Promise<void>;
}

/** A factory gives the view ownership of a dedicated worker. Pass an existing port when its
 * session is already scoped by the application, for example to multiplex another RPC service. */
export const workerClient = Effect.fnUntraced(function* (
    source: ExpoWorkerPort | (() => WorkerSession | Promise<WorkerSession>),
    options?: Parameters<typeof makeOntologyWorkerClient>[0]
) {
    const startupError = (cause: unknown) => classifyBackendFailure("expo.worker.start", cause);
    const port =
        typeof source === "function"
            ? (yield* Effect.acquireRelease(
                  Effect.tryPromise({
                      try: async () => source(),
                      catch: startupError,
                  }),
                  (session) => Effect.promise(() => session.close())
              ).pipe(
                  Effect.tap((worker) =>
                      worker.ready
                          ? Effect.tryPromise({ try: () => worker.ready!, catch: startupError })
                          : Effect.void
                  )
              )).port
            : source;
    return yield* withWorkerPlatform(makeOntologyWorkerClient(options), port);
});
