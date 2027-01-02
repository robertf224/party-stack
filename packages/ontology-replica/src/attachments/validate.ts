import { BackendError } from "@party-stack/ontology-backend";
import { attachmentConstraintFailure } from "@party-stack/ontology-storage/blobs";
import { Effect } from "effect";
import type { AttachmentTypeDef } from "@party-stack/ontology-spec";
import type { ByteSource } from "@party-stack/ontology-storage/blobs";

export const invalidAttachment = (message: string) =>
    new BackendError({
        operation: "attachment.create",
        kind: "InvalidRequest",
        message,
        retryable: false,
        actionOutcome: "not-committed",
    });
export const validateAttachmentSource = Effect.fnUntraced(function* (
    source: ByteSource,
    target?: AttachmentTypeDef
) {
    const failure = attachmentConstraintFailure(source, target, true);
    if (failure) return yield* invalidAttachment(failure);
});
