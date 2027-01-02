/** Server composition adapters; authorization belongs to the enclosing server. */
import {
    BackendError,
    liveQueryHandler,
    requestBudget,
    type OntologyBackendService,
} from "@party-stack/ontology-backend";
import { Effect, Stream } from "effect";
import { guardBackend } from "./guardBackend.js";
import { replicaController } from "./internal.js";
export { pendingActionCommand } from "./systemOntology.js";
export { replicaUpstream } from "./internal.js";
import { kernelSessions } from "./parent.js";
import { makeCachedProxy as cachedProxy } from "./proxy.js";
import type { ReplicaService } from "./service.js";
/** Only the enclosing server should grant a peer access to a replica's lease. */
export function replicaSessions(replica: ReplicaService) {
    const sessions = kernelSessions(replicaController(replica));
    return { ...sessions, speculative: { ...sessions.speculative, outbox: replica.outbox } };
}
export const makeCachedProxy = (
    options: Omit<Parameters<typeof cachedProxy>[0], "replica" | "context"> & {
        readonly replica: ReplicaService;
    }
) =>
    cachedProxy({
        ...options,
        context: options.replica.context,
        replica: replicaController(options.replica),
    });

/** Ordinary provider capabilities of a replica server; speculative state remains a separate extension. */
export const replicaBackend = (
    replica: ReplicaService,
    backend: OntologyBackendService,
    ir = replica.ir
): OntologyBackendService => {
    const committed: OntologyBackendService = {
        // Finite pass-through reads go to the connection queue. Function
        // calls already enter that queue through the replica. New submissions
        // hand off to the local outbox and must not reserve its upstream slot.
        ...guardBackend(backend),
        requestBudget: requestBudget(),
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

        liveQuery: liveQueryHandler(backend.liveQuery, {
            acknowledge: {
                committed: backend.liveQuery?.acknowledge?.committed,
                speculative: sessions.liveQuery.acknowledge?.speculative,
            },
            open: (query, settings) => {
                if (settings.delivery.client) return sessions.liveQuery(query, settings);
                if (!backend.liveQuery || !backend.liveQuery?.acknowledge?.committed)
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
            },
        }),
    };
};
