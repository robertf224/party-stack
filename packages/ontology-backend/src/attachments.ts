import { mapSources } from "@party-stack/ontology-storage";
import {
    attachmentConstraintFailure,
    readableByteSource,
    byteSource,
    collectAttachments,
    collectByteBlob,
    scopedByteSource,
} from "@party-stack/ontology-storage/blobs";
import {
    type attachmentCreateCommand,
    moduleFingerprint,
    attachmentRequest,
    fileHandle,
} from "@party-stack/ontology-storage/module";
import { Effect, Fiber, Schema, Scope, Stream } from "effect";
import { BackendError, classifyBackendFailure } from "./errors.js";
import type { BackendAttachments } from "./index.js";
import type { InvocationRead } from "./invocation.js";
import type { OwnedStorageService, OwnedStorageTransaction } from "./owned.js";
import type {
    AttachmentReader,
    AttachmentRead,
    AttachmentOpen,
    AttachmentSelect,
    EffectAttachmentReader,
    TypeDef,
    OntologyIR,
} from "@party-stack/ontology-spec";
import type { attachment } from "@party-stack/ontology-spec/values";

const hidden = () =>
    new BackendError({
        operation: "attachment.read",
        kind: "NotFound",
        retryable: false,
        message: "Attachment unavailable.",
    });
const invalid = () =>
    new BackendError({
        operation: "attachment.read",
        kind: "InvalidRequest",
        retryable: false,
        message: "Invalid attachment request.",
    });
const parse = Schema.decodeUnknownEffect(fileHandle);
export function guardedAttachments(
    files: EffectAttachmentReader<BackendError>,
    borrow: Borrow
): EffectAttachmentReader<BackendError> {
    return Object.freeze({
        metadata: (file, settings) => borrow(files.metadata(file, settings)),
        open: (file, settings) => borrow(files.open(file, settings)),
        blob: (file, settings) => borrow(files.blob(file, settings)),
    } satisfies EffectAttachmentReader<BackendError>);
}
type Borrow = <A, R>(effect: Effect.Effect<A, BackendError, R>) => Effect.Effect<A, BackendError, R>;

/** For an owned handler the reference must still be present in the
 * effective user's source property. A child view checks its own handles.
 * An upload handle has no row yet and belongs only to its creating action. */
export const sourcedAttachment = (
    ir: OntologyIR,
    read: InvocationRead,
    owned?: ReadonlySet<string>,
    staged?: Pick<ReadonlySet<string>, "has">
) =>
    Effect.fnUntraced(function* (value: attachment) {
        if (!value.source && staged?.has(value.id)) return yield* read(() => Effect.void);
        const source = value.source;
        if (!source || (owned && !owned.has(source.objectType))) return yield* hidden();
        const type = ir.objectTypes.find((t) => t.name === source.objectType);
        const field = type?.properties.find((p) => p.name === source.property);
        if (!field) return yield* hidden();
        yield* read(
            Effect.fnUntraced(function* (tx) {
                const row = yield* (
                    tx.referenceRow?.(source.objectType, source.primaryKey) ??
                    tx.get(source.objectType, source.primaryKey)
                );
                if (
                    !row ||
                    !collectAttachments(ir, field.type, row[source.property]).some(
                        (ref) => ref.attachment.id === value.id
                    )
                )
                    return yield* hidden();
            })
        );
    });

/** No database transaction is held while the handler consumes bytes. The
 * invocation and the consumer scope both bound the returned stream. */
export function attachmentReader(
    files: BackendAttachments | undefined,
    owner: Scope.Scope,
    allow?: (value: attachment) => Effect.Effect<void, BackendError>
): EffectAttachmentReader<BackendError> {
    const resolve = Effect.fnUntraced(function* (value: attachment) {
        if (!files || owner.state._tag === "Closed") return yield* hidden();
        const file = yield* parse(value).pipe(Effect.mapError(invalid));
        if (allow) yield* allow(file);
        return { files, file };
    });
    const metadata = (value: attachment, settings?: AttachmentSelect) =>
        Effect.gen(function* () {
            const { files, file } = yield* resolve(value);
            return yield* files.metadata(file, settings);
        });
    const open = (value: AttachmentRead, settings?: AttachmentOpen) =>
        Effect.gen(function* () {
            const request = yield* Effect.try({
                try: () => attachmentRequest(value, settings),
                catch: invalid,
            });
            const { files, file } = yield* resolve(request.file);
            const range = request.range && { ...request.range };
            const source = yield* scopedByteSource(
                files.read(file, range).pipe(Effect.map(byteSource)),
                owner
            );
            return {
                ...source,
                stream: Stream.unwrap(
                    Effect.gen(function* () {
                        if (owner.state._tag === "Closed") return yield* hidden();
                        if (allow) yield* allow(file);
                        return source.stream;
                    })
                ),
            };
        });
    const blob = (value: AttachmentRead, settings?: AttachmentOpen) =>
        Effect.scoped(
            open(value, settings).pipe(
                Effect.flatMap((source) =>
                    collectByteBlob(source).pipe(
                        Effect.mapError((cause) => classifyBackendFailure("attachment.blob", cause))
                    )
                )
            )
        );
    return Object.freeze({ metadata, open, blob });
}
export function promiseAttachments(
    files: EffectAttachmentReader<BackendError>,
    run: <T>(effect: Effect.Effect<T, BackendError, Scope.Scope>) => Promise<T>
): AttachmentReader {
    return Object.freeze({
        metadata: (v, settings) => run(files.metadata(v, settings)),
        open: (v, settings) => run(files.open(v, settings)),
        blob: (v, settings) => run(files.blob(v, settings)),
    } satisfies AttachmentReader);
}

/** Only bytes staged by this invocation may be newly linked. Their temporary
 * root spans the gap between the upload and any subsequent transactions.
 * Claiming a file and retaining its object happen inside the same commit. */
export function actionAttachments(
    storage: OwnedStorageService,
    ir: OntologyIR,
    objects: ReadonlySet<string>,
    inspect: InvocationRead,
    owner: Scope.Scope,
    denied: () => BackendError
) {
    const staged = new Map<
        string,
        import("@party-stack/ontology-spec").AttachmentInfo & { type: string; size: number }
    >();
    const reader = attachmentReader(
        storage.attachments,
        owner,
        sourcedAttachment(ir, inspect, objects, staged)
    );
    const create = Effect.fnUntraced(function* (
        request: typeof attachmentCreateCommand.Type,
        upload: ReadableStream<Uint8Array>
    ) {
        const files = storage.attachments;
        if (!files || !storage.stageAttachment || owner.state._tag === "Closed") return yield* denied();
        yield* inspect(() => Effect.void);
        const id = globalThis.crypto.randomUUID();
        const { type, size, name } = request;
        const stage = storage.stageAttachment(id, readableByteSource(upload, { type, size, name }));
        yield* Effect.flatMap(Effect.forkIn(Scope.provide(stage, owner), owner), Fiber.join);
        const info = yield* files.metadata({ id }, { select: ["size", "type", "name", "dimensions"] });
        if (info.size === undefined || info.type !== type || (size !== undefined && info.size !== size))
            return yield* denied();
        staged.set(id, { ...info, type, size: info.size });
        return { id, type };
    });
    const retain = Effect.fnUntraced(function* (
        tx: OwnedStorageTransaction,
        type: TypeDef,
        value: unknown,
        previous: unknown
    ) {
        const old = collectAttachments(ir, type, previous);
        for (const ref of collectAttachments(ir, type, value)) {
            const { id, type: mediaType } = ref.attachment;
            const info = staged.get(id);
            if (!info) {
                // An edit to other members of a list or struct may keep an existing
                // attachment under the same constraints. A handle is never a grant
                // to share the bytes on a different object.
                if (
                    !old.some(
                        (item) =>
                            item.attachment.id === id &&
                            item.attachment.type === mediaType &&
                            moduleFingerprint(item.target) === moduleFingerprint(ref.target)
                    )
                )
                    return yield* denied();
                continue;
            }
            if (mediaType !== info.type || !tx.claimAttachment) return yield* denied();
            const error = attachmentConstraintFailure(info, ref.target);
            if (error)
                return yield* new BackendError({
                    kind: "ValidationFailed",
                    operation: "attachment.create",
                    message: error,
                    retryable: false,
                });
            yield* tx.claimAttachment(id);
        }
        return mapSources(ir, type, value);
    });
    return { reader, create, retain };
}
