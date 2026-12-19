import { queryHandler } from "@party-stack/ontology-backend";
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
        actionCapabilities: description.actionCapabilities,

        resolveActionParameters: description.resolveActionParameters
            ? operations.resolveActionParameters
            : undefined,
        changes: description.changes
            ? {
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
        subscribe: description.subscribe
            ? (query, _policy, resume) =>
                  Effect.succeed({
                      frames: client
                          .Subscribe({ query, resume })
                          .pipe(Stream.mapError((cause) => classifyBackendFailure("remote.delivery", cause))),
                      acknowledge: (position) =>
                          client
                              .AckDelivery({ kind: "committed", position })
                              .pipe(
                                  Effect.mapError((cause) => classifyBackendFailure("remote.delivery", cause))
                              ),
                  })
            : undefined,
        acknowledgeDelivery: description.subscribe
            ? (position) =>
                  client
                      .AckDelivery({ kind: "committed", position })
                      .pipe(Effect.mapError((cause) => classifyBackendFailure("remote.delivery", cause)))
            : undefined,
        query:
            description.query === false
                ? () =>
                      Effect.fail(
                          new BackendError({
                              operation: "Query",
                              kind: "NotImplemented",
                              retryable: false,
                              message: "This endpoint only serves replica sessions.",
                          })
                      )
                : queryHandler(
                      (document, settings) => operations.query(document, settings?.inputs),
                      (subset) =>
                          client
                              .Query({ selection: subset })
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
                              .pipe(
                                  Effect.mapError((cause) => classifyBackendFailure("remote.request", cause))
                              )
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
