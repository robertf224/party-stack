import { BackendError, classifyBackendFailure } from "@party-stack/ontology-backend";
import { getTargetValueType } from "@party-stack/ontology-spec/utils";
import { attachmentConstraintFailure, attachmentCheckFields } from "@party-stack/ontology-storage/blobs";
import { attachmentByteSource, digestBytes } from "@party-stack/ontology-storage/blobs";
import { Effect, Fiber } from "effect";
import { invalidAttachment as invalid, validateAttachmentSource } from "./validate.js";
import type { BlobManagerService } from "./manager.js";
import type { BlobMetadataField, PartialBlobMetadata } from "./types.js";
import type { BackendAttachments } from "@party-stack/ontology-backend";
import type { AttachmentSlice, OntologyIR } from "@party-stack/ontology-spec";
import type { OntologyAttachmentCreateTarget } from "@party-stack/ontology-spec/utils";
import type { attachment } from "@party-stack/ontology-spec/values";
import type {
    ByteInput,
    ByteSource,
    ByteRange,
    ReadableByteInput,
} from "@party-stack/ontology-storage/blobs";
import type { Scope } from "effect";

export interface AttachmentCreateOptions {
    readonly id?: string;
    readonly target?: OntologyAttachmentCreateTarget;
    readonly eager?: boolean;
}
export interface AttachmentCreation {
    readonly attachment: attachment;
    /** Already running in the replica Scope; observing it does not start another upload. */
    readonly isMaterialized?: Effect.Effect<void, BackendError>;
}
export interface ReplicaAttachments {
    readonly create: (
        input: ByteInput | ReadableByteInput,
        options?: AttachmentCreateOptions
    ) => Effect.Effect<AttachmentCreation, BackendError>;
    /** The caller Scope owns this read, including cold-cache fill before consumption. */
    readonly open: (
        value: attachment | AttachmentSlice,
        options?: { readonly signal?: AbortSignal; readonly range?: ByteRange }
    ) => Effect.Effect<ByteSource, BackendError, Scope.Scope>;
    readonly blob: (value: attachment | AttachmentSlice) => Effect.Effect<Blob, BackendError>;
    readonly metadata: (
        value: attachment,
        options?: { readonly select?: readonly BlobMetadataField[] }
    ) => Effect.Effect<attachment & PartialBlobMetadata, BackendError>;
}
const missing = () =>
    new BackendError({
        operation: "attachment",
        kind: "NotImplemented",
        message: "Local attachment storage is unavailable.",
        retryable: false,
    });

/** Replica-owned lifecycle and IO; the SDK only infers target types and unwraps Effects. */
export const makeReplicaAttachments = Effect.fnUntraced(function* (options: {
    readonly ir: OntologyIR;
    readonly manager?: BlobManagerService;
    readonly stage?: BackendAttachments["stage"];
}): Effect.fn.Return<ReplicaAttachments, never, Scope.Scope> {
    const owner = yield* Effect.scope;
    const requireManager = () => (options.manager ? Effect.succeed(options.manager) : Effect.fail(missing()));
    return {
        create: Effect.fn("Replica.attachments.create")(function* (input, settings) {
            const manager = yield* requireManager();
            const source = yield* Effect.try({
                try: () => attachmentByteSource(input),
                catch: () => invalid("Invalid attachment byte source."),
            });
            const type = yield* Effect.try({
                try: () => (settings?.target ? getTargetValueType(options.ir, settings.target) : undefined),
                catch: () => invalid("Invalid attachment target."),
            });
            if (type && type.kind !== "attachment") return yield* invalid("Target is not an attachment.");
            const target = type?.kind === "attachment" ? type.value : undefined;
            yield* validateAttachmentSource(source, type?.kind === "attachment" ? type.value : undefined);
            const id = settings?.id ?? crypto.randomUUID();
            const existing = settings?.id
                ? yield* Effect.scoped(
                      Effect.gen(function* () {
                          const bytes = yield* manager.storage
                              .readScoped(id)
                              .pipe(
                                  Effect.mapError((cause) =>
                                      classifyBackendFailure("attachment.create", cause)
                                  )
                              );
                          if (!bytes) return false;
                          const hashes = yield* Effect.all([digestBytes(bytes), digestBytes(source)], {
                              concurrency: 2,
                          }).pipe(
                              Effect.mapError((cause) => classifyBackendFailure("attachment.create", cause))
                          );
                          if (
                              hashes[0] !== hashes[1] ||
                              bytes.type !== source.type ||
                              bytes.name !== source.name
                          )
                              return yield* new BackendError({
                                  operation: "attachment.create",
                                  kind: "Conflict",
                                  retryable: false,
                                  actionOutcome: "not-committed",
                                  message: "Attachment ID was reused with different bytes or metadata.",
                              });
                          return true;
                      })
                  )
                : false;
            if (!existing) yield* manager.stage(id, source);
            if (target?.checks?.length) {
                const select = attachmentCheckFields(target).filter(
                    (k) => k === "dimensions" || source[k] === undefined
                );
                if (select.length) {
                    const metadata = yield* manager.metadata(id, { select });
                    const failure = attachmentConstraintFailure({ ...source, ...metadata }, target);
                    if (failure) return yield* invalid(failure);
                }
            }
            const value: attachment = { id, type: source.type };
            if (!settings?.eager || !options.stage) return { attachment: value };
            const fiber = yield* Effect.forkIn(
                Effect.gen(function* () {
                    const bytes = yield* manager.open(id);
                    const materialized = yield* options.stage!(value, bytes, {
                        target: type?.kind === "attachment" ? type.value : undefined,
                    });
                    if (materialized.id !== id) yield* manager.bindRemoteId(id, materialized.id);
                    Object.assign(value, materialized);
                }).pipe(Effect.scoped),
                owner
            );
            return { attachment: value, isMaterialized: Fiber.join(fiber) };
        }),
        open: (input, settings) =>
            Effect.flatMap(requireManager(), (manager) => {
                const value = "attachment" in input ? input.attachment : input;
                if ("attachment" in input && settings?.range)
                    return Effect.fail(invalid("A slice already specifies a range."));
                return manager.open(value.id, {
                    signal: settings?.signal,
                    range: "attachment" in input ? input.range : settings?.range,
                    meta: { attachment: value },
                });
            }),
        blob: (input) =>
            Effect.flatMap(requireManager(), (manager) => {
                const value = "attachment" in input ? input.attachment : input;
                return manager.read(value.id, {
                    range: "attachment" in input ? input.range : undefined,
                    meta: { attachment: value },
                });
            }),
        metadata: Effect.fn("Replica.attachments.metadata")(function* (value, settings) {
            const manager = yield* requireManager();
            const select = settings?.select ?? ["size", "type", "name"];
            const resolved = yield* manager.metadata(value.id, { meta: { attachment: value }, select });
            if (select.includes("dimensions") && resolved.dimensions === null)
                return yield* new BackendError({
                    operation: "attachment.metadata",
                    kind: "NotImplemented",
                    message: `Dimensions are unavailable for attachment "${value.id}".`,
                    retryable: false,
                });
            const { name, ...metadata } = resolved;
            return { ...value, ...metadata, ...(typeof name === "string" ? { name } : {}) };
        }),
    };
});
