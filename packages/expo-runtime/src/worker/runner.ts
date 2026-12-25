import { runExpoWorker } from "@party-stack/expo-worker/runner";
import { serveOntologyWorker as serveRpc } from "@party-stack/ontology-server/rpc/worker";
import { Effect, Fiber, Layer } from "effect";
import { WorkerRunner } from "effect/workers";
import { workerRunner, type ExpoWorkerPort } from "./platform.js";
import type { OntologyServer } from "@party-stack/ontology-server";
import type { Platform, PlatformLayer } from "@party-stack/runtime";
import type { Scope } from "effect";

interface ReplicaOwner<C> {
    /** Stable identity of the durable data, shared by all hosts that can open it. */
    readonly owner: (config: C) => string;
    /** Stable application namespace for the ownership lease. */
    readonly namespace?: string;
}

/** Advanced entry point for workers serving several protocols from one durable owner. */
export function runExpoReplicaWorker<C>(
    options: ReplicaOwner<C> & {
        readonly run: (
            config: C,
            port: ExpoWorkerPort,
            ready: () => void
        ) => Effect.Effect<void, unknown, Scope.Scope>;
    }
) {
    runExpoWorker<C>((config, port, signal, ready) =>
        Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const [{ hashStorageName }, { openSqliteClient }] = yield* Effect.promise(() =>
                        Promise.all([import("../hashStorageName.js"), import("../internal/sqlite.js")])
                    );
                    const hash = yield* Effect.promise(() => hashStorageName(options.owner(config)));
                    const lease = yield* openSqliteClient(
                        `${options.namespace ?? "party-stack"}-worker-owner-${hash}.db`
                    );
                    yield* lease`PRAGMA busy_timeout = 0`;
                    yield* lease`BEGIN IMMEDIATE`;
                    // Release the application's server and partitions before closing the lease connection.
                    yield* options.run(config, port, ready);
                })
            ),
            { signal }
        )
    );
}

/** Install a dedicated worker handler that owns the persistent Expo runtime and ontology RPC server. */
export function serveOntologyWorker<C>(
    options: ReplicaOwner<C> & {
        readonly open: (config: C) => Effect.Effect<OntologyServer, unknown, Scope.Scope | Platform>;
        readonly platform?: PlatformLayer;
    }
) {
    runExpoReplicaWorker<C>({
        ...options,
        run: (config, port, ready) =>
            Effect.gen(function* () {
                const server = yield* options.open(config);
                const rpc = yield* serveRpc(server).pipe(
                    Effect.provideService(WorkerRunner.WorkerRunnerPlatform, workerRunner(port))
                );
                ready();
                yield* Fiber.join(rpc);
            }).pipe(
                Effect.provide(
                    options.platform ??
                        Layer.unwrap(
                            Effect.promise(async () =>
                                (await import("../createExpoRuntime.js")).expoPlatform({ geolocation: false })
                            )
                        )
                )
            ),
    });
}
