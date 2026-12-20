import { queryHandler, liveQueryHandler } from "@party-stack/ontology-backend";
import { BackendError, classifyBackendFailure } from "@party-stack/ontology-backend";
import { sliceByteSource } from "@party-stack/ontology-storage/blobs";
import { Effect, Stream } from "effect";
import { acquireRpcWatch } from "./rpcWatch.js";
import type { OntologyOperationsClient } from "./operations.js";
import type { OntologyDescription, OntologyRpcClient } from "./rpc.js";
import type { OntologyBackendService } from "@party-stack/ontology-backend";

/** Committed-data/finite-operation facet shared by every RPC transport. */
export function makeRpcBackend(
    client: OntologyRpcClient,
    description: OntologyDescription,
    operations: OntologyOperationsClient
): OntologyBackendService {
    const acknowledge =
        (kind: "committed" | "speculative") =>
        (position: import("@party-stack/ontology-backend/delivery").DeliveryPosition) =>
            client
                .AckDelivery({ kind, position })
                .pipe(Effect.mapError((cause) => classifyBackendFailure("remote.delivery", cause)));
    const acknowledgeDelivery = {
        committed: description.delivery ? acknowledge("committed") : undefined,
        speculative: description.speculative?.delivery ? acknowledge("speculative") : undefined,
    };
    const unexpected = () =>
        new BackendError({
            operation: "LiveQuery",
            kind: "InvalidResponse",
            retryable: false,
            message: "The source answered a different live query mode.",
        });
    // One stream represents one attempt, like every other adapter. Replica watch
    // supervision must see EOF/errors to invalidate coverage and apply retry policy.
    return {
        attachments: description.attachments
            ? {
                  stage: description.attachments.stage
                      ? (value, bytes) =>
                            operations.attachments
                                .create(bytes, {
                                    id: value.id,
                                    eager: !description.speculative,
                                })
                                .pipe(Effect.map((created) => created.attachment))
                      : undefined,
                  read: (value, range) =>
                      operations.attachments
                          .source(value)
                          .pipe(
                              Effect.map((source) =>
                                  range ? sliceByteSource(source, range.offset ?? 0, range.length) : source
                              )
                          ),
                  metadata: (value, settings) =>
                      client
                          .AttachmentMetadata({ attachment: value, select: settings?.select })
                          .pipe(
                              Effect.mapError((cause) =>
                                  classifyBackendFailure("remote.attachment.metadata", cause)
                              )
                          ),
              }
            : undefined,
        encrypted: description.encrypted
            ? {
                  decrypt: (value) =>
                      client
                          .Decrypt({ value })
                          .pipe(Effect.mapError((cause) => classifyBackendFailure("remote.decrypt", cause))),
              }
            : undefined,
        name: "protocol",
        sourceId: description.sourceId,
        supportsIdempotency: description.supportsIdempotency,
        readLimits: description.readLimits,
        actionCapabilities: description.actionCapabilities,

        resolveActionParameters: description.resolveActionParameters
            ? operations.resolveActionParameters
            : undefined,
        changes: description.changes
            ? {
                  mode: description.changes.mode,
                  objectTypes: description.changes.objectTypes,
                  pull: (request) =>
                      client
                          .PullChanges(request)
                          .pipe(
                              Effect.mapError((cause) => classifyBackendFailure("remote.pullChanges", cause))
                          ),
                  watch: description.changes.watch
                      ? acquireRpcWatch(
                            client
                                .WatchChanges()
                                .pipe(
                                    Stream.mapError((cause) =>
                                        classifyBackendFailure("remote.changes", cause)
                                    )
                                ),
                            "invalidate",
                            "remote.changes"
                        ).pipe(Effect.map((stream) => stream.pipe(Stream.as(undefined))))
                      : undefined,
              }
            : undefined,
        watch: description.watch
            ? (document) =>
                  acquireRpcWatch(
                      client
                          .Watch(document)
                          .pipe(Stream.mapError((cause) => classifyBackendFailure("remote.watch", cause))),
                      "reset",
                      "remote.watch"
                  ).pipe(
                      Effect.map((stream) =>
                          stream.pipe(
                              Stream.map((event) => (event === "reset" ? ("reset" as const) : undefined))
                          )
                      )
                  )
            : undefined,
        // Native plans and invalidation-backed plans both run at the server.
        // Never infer that a result batch can be installed as object coverage.
        liveQuery: liveQueryHandler(
            (document, settings) =>
                client
                    .LiveQuery({
                        kind: "result",
                        document,
                        inputs: settings?.inputs,
                        readLimits: settings?.readLimits,
                    })
                    .pipe(
                        Stream.mapError((cause) => classifyBackendFailure("remote.liveQuery", cause)),
                        Stream.mapEffect((batch) =>
                            "roots" in batch ? Effect.succeed(batch) : Effect.fail(unexpected())
                        )
                    ),
            (document, { delivery: { client: session, resume } }) => {
                const ack = session ? acknowledgeDelivery.speculative : acknowledgeDelivery.committed;
                if (!ack)
                    return Effect.fail(
                        new BackendError({
                            operation: "LiveQuery",
                            kind: "NotImplemented",
                            retryable: false,
                            message: "Retained delivery is not available on this endpoint.",
                        })
                    );
                return Effect.succeed({
                    frames: client.LiveQuery({ kind: "retained", document, client: session, resume }).pipe(
                        Stream.mapError((cause) => classifyBackendFailure("remote.delivery", cause)),
                        Stream.mapEffect((frame) =>
                            "streamId" in frame ? Effect.succeed(frame) : Effect.fail(unexpected())
                        )
                    ),
                    acknowledge: ack,
                });
            }
        ),
        acknowledgeDelivery,
        query: queryHandler(
            (document, settings) => operations.query(document, settings?.inputs, settings?.readLimits),
            (subset, settings) =>
                client
                    .Query({ selection: subset, readLimits: settings?.readLimits })
                    .pipe(
                        Effect.flatMap((answer) =>
                            "snapshot" in answer
                                ? Effect.succeed(answer.snapshot)
                                : Effect.fail(
                                      new BackendError({
                                          operation: "Query",
                                          kind: "InvalidResponse",
                                          message: "Expected entity coverage.",
                                          retryable: false,
                                      })
                                  )
                        )
                    )
                    .pipe(Effect.mapError((cause) => classifyBackendFailure("remote.request", cause)))
        ),
        applyAction: Effect.fn("OntologyBackend.invokeRemote")(function* (invocation) {
            for (const upload of invocation.attachmentUploads ?? []) {
                const { attachment: staged } = yield* operations.attachments.create(upload.blob, {
                    id: upload.attachment.id,
                });
                // Local storage parents preserve handles. HTTP multipart remains the
                // atomic provider path when uploads require parameter canonicalization.
                if (staged.id !== upload.attachment.id)
                    return yield* new BackendError({
                        operation: "applyAction.upload",
                        kind: "NotImplemented",
                        retryable: false,
                        actionOutcome: "not-committed",
                        message: "This transport requires attachment staging to preserve its handle.",
                    });
            }
            return yield* client
                .ApplyAction({ ...invocation, attachmentUploads: undefined })
                .pipe(Effect.mapError((cause) => classifyBackendFailure("remote.applyAction", cause)));
        }),
        executeFunction: operations.executeFunction,
        validateAction: (name, parameters, settings) =>
            client
                .ValidateAction({ name, parameters, knownParameters: settings?.knownParameters })
                .pipe(Effect.mapError((cause) => classifyBackendFailure("remote.request", cause))),
    };
}
