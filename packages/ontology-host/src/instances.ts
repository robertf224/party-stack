import { MemoryRuntime, Platform, RuntimePartition, type RuntimeService } from "@party-stack/runtime";
import { Effect, Exit, Scope, Semaphore } from "effect";
import { failure, protect, type Deployment } from "./deployments.js";
import { makeInstancePool } from "./pool.js";
import type { BoundOntology, FollowReference } from "./binding.js";
import type { BackendError, OntologyBackendService } from "@party-stack/ontology-backend";
import type { OntologyIR, StorageLayout } from "@party-stack/ontology-spec";

interface Instance {
    readonly backend: OntologyBackendService;
    readonly ir: OntologyIR;
    readonly instanceInputs?: import("./parameters.js").ReadInputs;
    readonly dispatchHttp?: import("./egress.js").DispatchHttp;
    readonly outputs?: import("./subscriptions.js").ModuleOutputs;
    /** A cached read can skip the provider, but can never skip its access check. */
    readonly check?: Effect.Effect<void, BackendError>;
    readonly follow?: FollowReference;
    readonly egress?: BoundOntology["egress"];
}
type Start = (runtime: RuntimeService) => Effect.Effect<Instance, BackendError, Scope.Scope>;

/** One runtime per durable address. A rollout must retire the prior scheduler
 * registrations before opening the replacement under the same storage owner. */
export const makeInstances = Effect.fnUntraced(function* (idleRetentionMs: number) {
    const platform = yield* Platform;
    const slots = yield* makeInstancePool(
        Effect.fnUntraced(function* ({
            partition,
            memory,
            store,
        }: {
            partition: RuntimePartition["Service"];
            memory: boolean;
            store: string | undefined;
        }) {
            const acquire =
                store === undefined ? platform.acquire.bind(platform) : platform.stores?.get(store);
            if (!acquire) return yield* failure("InvalidConfiguration", "Missing storage for " + store + ".");
            const persistent = memory ? undefined : yield* protect(acquire(partition));
            const owner = yield* Effect.scope;
            const gate = yield* Semaphore.make(1);
            let active: { scope: Scope.Closeable; generation: number; instance: Instance } | undefined;
            return (deployment: Deployment, start: Start) =>
                gate.withPermit(
                    Effect.uninterruptibleMask((restore) =>
                        Effect.gen(function* () {
                            if (active?.generation === deployment.generation) return active.instance;
                            if (active) {
                                if (active.generation > deployment.generation)
                                    return yield* failure("ViewReplaced", "The activation is obsolete.");
                                yield* Scope.close(active.scope, Exit.void);
                                active = undefined;
                            }
                            const scope = yield* Scope.fork(owner);
                            const instance = yield* restore(
                                Scope.provide(
                                    Effect.gen(function* () {
                                        // A memory-only module shares one activation. It never opens a
                                        // persistent store and cannot recover on another process.
                                        const runtime =
                                            persistent ??
                                            (yield* MemoryRuntime.make().pipe(
                                                Effect.provideService(RuntimePartition, partition)
                                            ));
                                        const opened = yield* start(runtime);
                                        yield* protect(runtime.scheduler.start);
                                        return opened;
                                    }),
                                    scope
                                )
                            ).pipe(
                                Effect.onExit((exit) =>
                                    Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void
                                )
                            );
                            active = { scope, generation: deployment.generation, instance };
                            return instance;
                        })
                    )
                );
        }),
        { idleRetentionMs }
    );
    return Effect.fnUntraced(function* (
        deployment: Deployment,
        partition: RuntimePartition["Service"],
        start: Start,
        storage?: StorageLayout
    ) {
        const activate = yield* slots.get({
            partition,
            memory: storage === "memory",
            store: typeof storage === "object" ? storage.store : undefined,
        });
        return yield* activate(deployment, start);
    });
});
