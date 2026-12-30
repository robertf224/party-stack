import { BackendError, liveQueryHandler, type OntologyBackendService } from "@party-stack/ontology-backend";
import { replicaSessions } from "@party-stack/ontology-replica/infrastructure";
import { Effect, Stream } from "effect";
import type { ReplicaService } from "@party-stack/ontology-replica";
/** Ordinary provider capabilities of a replica server; speculative state remains a separate extension. */
export const replicaBackend = (
    replica: ReplicaService,
    backend: OntologyBackendService,
    ir = replica.ir
): OntologyBackendService => {
    const committed: OntologyBackendService = {
        ...backend,
        speculative: undefined,
        // Local staged/cached attachments still belong to this server.
        attachments: {
            stage: (value, bytes) =>
                replica.attachments
                    .create(bytes, { id: value.id })
                    .pipe(Effect.map((created) => created.attachment)),
            read: (value, range) => replica.attachments.open(value, { range }),
            metadata: (value, settings) =>
                replica.attachments.metadata(value, settings).pipe(
                    Effect.map(({ name, dimensions, ...rest }) => ({
                        ...rest,
                        name: name ?? undefined,
                        dimensions: dimensions ?? undefined,
                    }))
                ),
        },
        // Reusable handles may have been staged here. Keep call-supplied uploads transient.
        executeFunction: (...call) => replica.executeFunction(...call),
        streamFunction: (...call) => replica.streamFunction(...call),
        applyAction: (invocation) =>
            Effect.gen(function* () {
                for (const upload of invocation.attachmentUploads ?? [])
                    yield* replica.attachments.create(upload.blob, { id: upload.attachment.id });
                return yield* replica.actions.apply(
                    { ...invocation, attachmentUploads: undefined },
                    { optimistic: true }
                );
            }),
    };
    // Projected endpoints retain their existing upstream identity across upgrades.
    // Only peers with access to raw sessions bind to the replica's identity.
    if (ir.policy) return committed;
    const sessions = replicaSessions(replica);
    return {
        ...committed,
        sourceId: replica.sourceId,
        networks: sessions.networks,
        speculative: sessions.speculative,
        acknowledgeDelivery: {
            committed: backend.acknowledgeDelivery?.committed,
            speculative: sessions.acknowledgeDelivery.speculative,
        },
        liveQuery: liveQueryHandler(backend.liveQuery, (query, settings) => {
            if (settings.delivery.client) return sessions.liveQuery(query, settings);
            if (!backend.liveQuery || !backend.acknowledgeDelivery?.committed)
                return Effect.fail(
                    new BackendError({
                        operation: "liveQuery",
                        kind: "NotImplemented",
                        retryable: false,
                        message: "This upstream cannot retain committed query results.",
                    })
                );
            // Check the upstream identity before publishing committed frames
            // under the same identity as the replica's client sessions.
            return Effect.map(backend.liveQuery(query, settings), (delivery) => ({
                ...delivery,
                frames: delivery.frames.pipe(
                    Stream.mapEffect((frame) => {
                        if (!frame.metadata) return Effect.succeed(frame);
                        if (frame.metadata.sourceId !== backend.sourceId)
                            return Effect.fail(
                                new BackendError({
                                    operation: "delivery",
                                    kind: "SourceMismatch",
                                    retryable: false,
                                    message: "The committed delivery source changed.",
                                })
                            );
                        return Effect.succeed({
                            ...frame,
                            metadata: { ...frame.metadata, sourceId: replica.sourceId },
                        });
                    })
                ),
            }));
        }),
    };
};
export { makeReplicaHost, type ManagedReplica, type ReplicaHost } from "./managed.js";
export { makeAddressMatcher, type AddressParams } from "./address.js";
export type { StoredReplicaPartition, RegisteredReplica } from "@party-stack/ontology-replica/registry";
