import { BackendError, classifyBackendFailure } from "@party-stack/ontology-backend";
import { collectActionAttachments, collectAttachments } from "@party-stack/ontology-storage/blobs";
import { Effect } from "effect";
import type { BlobManagerService } from "./manager.js";
import type { AttachmentUpload as OntologyAttachmentUpload } from "@party-stack/ontology-backend";
import type { OntologyIR } from "@party-stack/ontology-spec";

const failure = (cause: unknown) => {
    const error = classifyBackendFailure("attachment.prepare", cause);
    return new BackendError({
        operation: "attachment.prepare",
        kind: error.kind,
        message: "Attachment bytes could not be prepared.",
        retryable: error.retryable,
        retryAfterMs: error.retryAfterMs,
        actionOutcome: "not-committed",
    });
};

/** Extra send time for attachment bytes, assuming at least about 100 KB/s. */
const UPLOAD_ALLOWANCE_MS_PER_MB = 10_000;
/** For a staged file whose size was never recorded. */
const UPLOAD_ALLOWANCE_MS_UNKNOWN_SIZE = 30_000;

/** How much longer than the outbox timeout sending this action may take, for the staged bytes
 * it still has to upload. Nothing for attachments already uploaded. */
export const uploadAllowanceMs = Effect.fn("Ontology.uploadAllowanceMs")(function* (opts: {
    ir: OntologyIR;
    actionTypeName: string;
    parameters: Record<string, unknown>;
    blobManager?: Pick<BlobManagerService, "storage">;
}) {
    const manager = opts.blobManager;
    if (!manager) return 0;
    let allowance = 0;
    for (const entry of collectActionAttachments(opts.ir, opts.actionTypeName, opts.parameters)) {
        const record = yield* manager.storage
            .metadata(entry.attachment.id)
            .pipe(Effect.orElseSucceed(() => undefined));
        if (record?.state !== "staged" || record.remoteId) continue;
        allowance +=
            record.size === undefined
                ? UPLOAD_ALLOWANCE_MS_UNKNOWN_SIZE
                : (record.size / 1_000_000) * UPLOAD_ALLOWANCE_MS_PER_MB;
    }
    return Math.ceil(allowance);
});

/** Collect only locally staged bytes. Provider upload/rewriting belongs to applyAction;
 * cached remote handles must not trigger downloads just because an action reuses them.
 */
export const prepareActionParameters = Effect.fn("Ontology.prepareActionParameters")(function* (opts: {
    ir: OntologyIR;
    actionTypeName: string;
    parameters: Record<string, unknown>;
    blobManager?: Pick<BlobManagerService, "storage" | "source">;
}) {
    const attachments = collectActionAttachments(opts.ir, opts.actionTypeName, opts.parameters);
    if (!attachments.length) return { parameters: opts.parameters, attachmentUploads: [] };
    const manager = opts.blobManager;
    // Without local byte storage this replica can only reuse remote handles.
    if (!manager) return { parameters: opts.parameters, attachmentUploads: [] };
    const storage = manager.storage;
    const uploads: OntologyAttachmentUpload[] = [];
    for (const entry of attachments) {
        const record = yield* storage.metadata(entry.attachment.id).pipe(Effect.mapError(failure));
        if (record?.state !== "staged" || record.remoteId) continue;
        const blob = yield* manager.source(entry.attachment.id).pipe(Effect.mapError(failure));
        uploads.push({ ...entry, blob });
    }
    return { parameters: opts.parameters, attachmentUploads: uploads };
});

/** A function call's locally staged attachment bytes, sent with it the way an action's are, so
 * its source can read attachments the caller just created. Remote handles are never downloaded. */
export const prepareFunctionUploads = Effect.fn("Ontology.prepareFunctionUploads")(function* (opts: {
    ir: OntologyIR;
    functionName: string;
    parameters: Record<string, unknown>;
    blobManager?: Pick<BlobManagerService, "storage" | "source">;
}) {
    const fn = opts.ir.functions.find((candidate) => candidate.name === opts.functionName);
    const manager = opts.blobManager;
    if (!fn || !manager) return [];
    const entries = fn.parameters.flatMap((parameter) =>
        collectAttachments(opts.ir, parameter.type, opts.parameters[parameter.name])
    );
    const uploads: OntologyAttachmentUpload[] = [];
    for (const entry of new Map(entries.map((entry) => [entry.attachment.id, entry])).values()) {
        const record = yield* manager.storage.metadata(entry.attachment.id).pipe(Effect.mapError(failure));
        if (record?.state !== "staged" || record.remoteId) continue;
        const blob = yield* manager.source(entry.attachment.id).pipe(Effect.mapError(failure));
        uploads.push({ ...entry, blob });
    }
    return uploads;
});
