import { BackendError, classifyBackendFailure } from "@party-stack/ontology-backend";
import { attachmentSizeBounds } from "@party-stack/ontology-spec";
import {
    byteSource,
    collectActionAttachments,
    collectAttachments,
} from "@party-stack/ontology-storage/blobs";
import { Effect, Stream } from "effect";
import { captureAttachmentInputs } from "./inputs.js";
import { invalidAttachment, validateAttachmentSource } from "./validate.js";
import type { BlobManagerService } from "./manager.js";
import type { AttachmentUpload } from "@party-stack/ontology-backend";
import type { FunctionParameterDef, OntologyIR } from "@party-stack/ontology-spec";
import type { AttachmentReference } from "@party-stack/ontology-storage/blobs";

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

type Manager = Pick<BlobManagerService, "storage" | "open">;

/** Keep all positions of a reused handle until every constraint has been checked. */
function attachmentPositions(
    ir: OntologyIR,
    definitions: readonly FunctionParameterDef[],
    parameters: Record<string, unknown>
) {
    const positions = new Map<string, AttachmentReference[]>();
    for (const parameter of definitions) {
        for (const entry of collectAttachments(ir, parameter.type, parameters[parameter.name])) {
            const existing = positions.get(entry.attachment.id);
            if (existing) existing.push(entry);
            else positions.set(entry.attachment.id, [entry]);
        }
    }
    return positions;
}

const resolveUpload = Effect.fnUntraced(function* (
    positions: readonly AttachmentReference[],
    blob: AttachmentUpload["blob"]
) {
    const source = byteSource(blob);
    let min = 0;
    let max = Infinity;
    for (const entry of positions) {
        yield* validateAttachmentSource(source, entry.target);
        const size = attachmentSizeBounds(entry.target);
        min = Math.max(min, size?.min ?? 0);
        max = Math.min(max, size?.max ?? Infinity);
    }
    const entry = positions[0]!;
    if (source.size !== undefined || positions.every(({ target }) => !target.checks?.length))
        return { ...entry, blob };
    // A recording may have no declared length. Bound it while streaming and reject a
    // short body before the provider sees EOF, without buffering or opening it twice.
    const invalidSize = () => invalidAttachment("Attachment size is outside the allowed range.");
    if (min > max) return yield* invalidSize();
    const stream = Stream.suspend(() => {
        let size = 0;
        return source.stream.pipe(
            Stream.tap((chunk) => {
                size += chunk.byteLength;
                return size > max ? Effect.fail(invalidSize()) : Effect.void;
            }),
            Stream.onEnd(
                Effect.gen(function* () {
                    for (const position of positions)
                        yield* validateAttachmentSource({ ...source, size }, position.target);
                })
            )
        );
    });
    return { ...entry, blob: { ...source, stream } };
});

/** Follow the declared parameters in the served definition. Never trust target metadata
 * supplied with an upload. Keep wire order and leave unfilled positions for local storage. */
const resolveSupplied = Effect.fnUntraced(function* (
    ir: OntologyIR,
    definitions: readonly FunctionParameterDef[],
    parameters: Record<string, unknown>,
    supplied: readonly AttachmentUpload[]
) {
    const positions = yield* Effect.try({
        try: () => attachmentPositions(ir, definitions, parameters),
        catch: () => invalidAttachment("Invalid attachment references."),
    });
    const uploads: AttachmentUpload[] = [];
    for (const upload of supplied) {
        const id = upload.attachment.id;
        const entries = positions.get(id);
        if (!entries) return yield* invalidAttachment("Unexpected or duplicate attachment upload.");
        uploads.push(yield* resolveUpload(entries, upload.blob));
        positions.delete(id);
    }
    return { uploads, positions };
});

/** Validate incoming uploads without staging or reading the streams. */
const resolveReceived = (kind: "actionTypes" | "functions") =>
    Effect.fnUntraced(function* (
        ir: OntologyIR,
        name: string,
        parameters: Record<string, unknown>,
        uploads: readonly AttachmentUpload[]
    ): Effect.fn.Return<readonly AttachmentUpload[], BackendError> {
        const definition = ir[kind].find((candidate) => candidate.name === name);
        if (!definition) return yield* invalidAttachment("Unknown attachment target.");
        return (yield* resolveSupplied(ir, definition.parameters, parameters, uploads)).uploads;
    });

export const resolveFunctionUploads = resolveReceived("functions");
export const resolveActionUploads = resolveReceived("actionTypes");

/** Upload only locally staged bytes, never cached remote bytes. Supplied streams take
 * precedence over storage and must stay in wire order for multipart backpressure. */
const prepareUploads = Effect.fnUntraced(function* (
    ir: OntologyIR,
    definitions: readonly FunctionParameterDef[],
    input: Record<string, unknown>,
    manager: Manager | undefined,
    call: { kind: "action" } | { kind: "function"; uploads?: readonly AttachmentUpload[] }
) {
    const { parameters, files } =
        call.kind === "function"
            ? yield* captureAttachmentInputs(ir, definitions, input, "function")
            : { parameters: input, files: [] };
    const supplied = call.kind === "function" ? [...(call.uploads ?? []), ...files] : [];
    const { positions, uploads } = yield* resolveSupplied(ir, definitions, parameters, supplied);
    if (manager) {
        for (const [id, entries] of positions) {
            const record = yield* manager.storage.metadata(id).pipe(Effect.mapError(failure));
            if (record?.remoteId) {
                // Only the function snapshot owns these handles. Action intent keeps its original IDs.
                if (call.kind === "function" && record.remoteId !== id)
                    for (const { attachment } of entries) attachment.id = record.remoteId;
                continue;
            }
            if (record?.state !== "staged") continue;
            const blob = yield* manager.open(id).pipe(Effect.mapError(failure));
            uploads.push(yield* resolveUpload(entries, blob));
        }
    }
    return { parameters, attachmentUploads: uploads };
});

export const prepareActionParameters = Effect.fn("Ontology.prepareActionParameters")(function* (opts: {
    ir: OntologyIR;
    actionTypeName: string;
    parameters: Record<string, unknown>;
    blobManager?: Manager;
}) {
    const action = opts.ir.actionTypes.find((candidate) => candidate.name === opts.actionTypeName);
    if (!action) return yield* invalidAttachment("Unknown action type.");
    return yield* prepareUploads(opts.ir, action.parameters, opts.parameters, opts.blobManager, {
        kind: "action",
    });
});

export const prepareFunctionParameters = Effect.fn("Ontology.prepareFunctionParameters")(function* (opts: {
    ir: OntologyIR;
    functionName: string;
    parameters: Record<string, unknown>;
    blobManager?: Manager;
    attachmentUploads?: readonly AttachmentUpload[];
}) {
    const fn = opts.ir.functions.find((candidate) => candidate.name === opts.functionName);
    return yield* prepareUploads(opts.ir, fn?.parameters ?? [], opts.parameters, opts.blobManager, {
        kind: "function",
        uploads: opts.attachmentUploads,
    });
});
