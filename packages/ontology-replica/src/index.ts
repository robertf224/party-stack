import { Context, Effect, Layer } from "effect";
import { makeReplica } from "./make.js";
import { ReplicaUpstream } from "./upstream.js";
import type { ReplicaService } from "./service.js";
export type {
    ReplicaAttachments,
    AttachmentCreateOptions,
    AttachmentCreation,
} from "./attachments/service.js";
export {
    type LiveQueryBatch,
    type LiveQueryChange,
    queryMaterializer,
    querySnapshots,
    materializeQuery,
} from "@party-stack/ontology-backend/query";
export { type QueryProgress, satisfiesQuery } from "@party-stack/ontology-backend/query";
export { dehydrateReplica } from "./hydration.js";
export { QueryDemandObserver } from "./queryRows.js";
export type { LiveQueryOptions as ReplicaLiveQueryOptions } from "./liveQuery.js";
export { makeReplica } from "./make.js";
export type { DefinitionChange } from "./upgrade.js";
export type { ReplicaOptions, ReplicaBackendFactory } from "./make.js";
export type {
    ReplicaService,
    ReplicaConfiguration,
    ReplicaDefinition,
    StaticReplicaDefinition,
    DynamicReplicaDefinition,
    ReplicaDefinitionState,
    ReplicaReads,
    ReplicaOutbox,
    ReplicaActionStatus,
    ReplicaOutboxPolicy,
} from "./service.js";
import type { ReplicaOptions } from "./make.js";
export { ReplicaStatusSchema, ReplicaUsageSchema, makeReplicaMonitor } from "./status.js";
export type { ReplicaStatus, ReplicaUsage, ReplicaLoad, ReplicaMonitor } from "./status.js";
export {
    pinOntology,
    pinMutators,
    pinRecordKey,
    pinDefinitionKey,
    REPLICA_STATUS_ID,
    replicaStatusObjectType,
    systemOntology,
    REPLICA_USAGE_QUERY,
} from "./systemOntology.js";
export type {
    PinWrite,
    PinRecord,
    PinUpdate,
    ReplicaStatusRecord,
    PendingActionRecord,
} from "./systemOntology.js";
export type { ReplicaPins } from "./systemControl.js";
export type { DemandPolicy, DemandRefreshPolicy } from "./demandCache.js";
export { ReplicaUpstream } from "./upstream.js";
export type { ReplicaUpstreamService } from "./upstream.js";
export type {
    ActionWaitOptions,
    ObjectCacheSweepOptions,
    ObjectCacheGcPolicy,
    ObjectCachePolicy,
} from "./policies.js";
export type { PendingAction } from "@party-stack/ontology-backend/protocol";
export class Replica extends Context.Service<Replica, ReplicaService>()(
    "@party-stack/ontology-replica/Replica"
) {
    static readonly layer = (options: Omit<ReplicaOptions, "backend" | "authentication">) =>
        Layer.effect(
            Replica,
            Effect.gen(function* () {
                const upstream = yield* ReplicaUpstream;
                return yield* makeReplica({
                    ...options,
                    backend: upstream.backend,
                    authentication: upstream.authentication,
                });
            })
        );
}
export { reconcilePin, followPin, type PinSelection, type DownloadState } from "./joinedPin.js";
