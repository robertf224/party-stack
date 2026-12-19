import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { Effect, Stream } from "effect";
import type { ReplicaService } from "./engine.js";
import type { ReplicaService as PublicReplica } from "./service.js";
import type { BackendError } from "@party-stack/ontology-backend";
import type { ObjectSubset } from "@party-stack/ontology-spec/query/ir";
/** Infrastructure composition only; never serialized or used as an authorization boundary. */
export const kernel = Symbol("Replica.kernel");
/** The backend the replica's current engine syncs with. */
export const upstream = Symbol("Replica.upstream");
// Follow a close/reopen without handing the old kernel to the new definition.
export const followKernel = Symbol("Replica.followKernel");
export interface ReplicaHandle {
    readonly [followKernel]?: <A>(
        read: (engine: ReplicaService) => Stream.Stream<A, BackendError>
    ) => Stream.Stream<A, BackendError>;
    readonly [kernel]: ReplicaService;
}

export const replicaController = (replica: PublicReplica): ReplicaService =>
    (replica as unknown as ReplicaHandle)[kernel];

function observeKernel<A>(
    replica: PublicReplica,
    read: (engine: ReplicaService) => Stream.Stream<A, BackendError>
) {
    const follow = (replica as unknown as ReplicaHandle)[followKernel];
    return follow ? follow(read) : read(replicaController(replica));
}

/** Physical readers (collection mirrors and definition followers) need revisions
 * even on commits where none of their rows changed. This acquires no demand. */
export const observeReplicaRows = (replica: PublicReplica, subset: ObjectSubset) =>
    observeKernel(replica, (engine) =>
        Stream.unwrap(
            Effect.map(compileObjectSubset(engine.ir, subset, replica.context), (scan) =>
                engine.observeRows(scan.objectType, scan.query)
            )
        )
    );

/** Only the local editor needs complete entries (arguments, errors, replay
 * metadata). The system ontology and remote readers get safe columns. */
export const inspectOutbox = (replica: PublicReplica) => {
    const inspect = (engine: ReplicaService) =>
        Stream.unwrap(
            Effect.gen(function* () {
                yield* engine.retainActions();
                const updates = yield* engine.subscribeChanges;
                return Stream.concat(Stream.make(undefined), updates).pipe(
                    Stream.mapEffect(() => engine.pendingActions)
                );
            })
        );
    return observeKernel(replica, inspect);
};

/** The backend the replica's current engine syncs with, when it has one. A replica that
 * follows its definition may build a new backend for each definition. */
export const replicaBackend = (replica: PublicReplica) =>
    (
        replica as unknown as {
            readonly [upstream]?: import("@party-stack/ontology-backend").OntologyBackendService;
        }
    )[upstream];
