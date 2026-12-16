import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
import { contextPartition, setAtPath } from "@party-stack/ontology-spec/utils";
import { ontologyDefinitionContractSignature } from "@party-stack/ontology-storage";
import {
    makeOntologyStorage,
    OntologyStorageError,
    makeStorageModel,
    field,
    lte,
    or,
    indexesForQuery,
} from "@party-stack/ontology-storage";
import {
    byteSource,
    digestBytes,
    makeBlobStorage,
    scopedByteSource,
    sliceByteSource,
} from "@party-stack/ontology-storage/blobs";
import { makeEncryptedValues } from "@party-stack/ontology-storage/encrypted";
import { Table, gt } from "@party-stack/ontology-storage/tables";
import { Runtime, type SchedulerService } from "@party-stack/runtime";
import { Clock, Effect, PubSub, Redacted, Schema, Semaphore, Stream } from "effect";
import { executeAction, resolveReadActionParameters } from "./actions.js";
import { makeDeliveryManager, scanSelectedRows } from "./delivery.js";
import { maintenanceInterval, scheduleMaintenance } from "./maintenance.js";
import { CurrentActionAuthorization, CurrentQueryAuthorization, CurrentExecutionContext } from "./policy.js";
import { executeQuery } from "./query.js";
import { actionReferenceIssues } from "./references.js";
import { compileObjectSubset } from "./subset.js";
import {
    classifyBackendFailure,
    schemaValidationIssues,
    BackendError,
    ActionReceiptSchema,
    BackendCommitSchema,
    makePropertyDecryption,
} from "./index.js";
import type { DeliveryPolicy } from "./delivery.js";
import type {
    ActionRequest,
    ActionReceipt,
    AttachmentUpload,
    BackendCommit,
    ObjectChange,
    OntologyBackendService,
} from "./index.js";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { attachment } from "@party-stack/ontology-spec/values";
import type {
    Index,
    Key,
    Query,
    Field,
    ReadStorageTransaction,
    StorageTransaction,
} from "@party-stack/ontology-storage";
import type { BlobStorageOptions, BlobStorageService, ByteInput } from "@party-stack/ontology-storage/blobs";
import type { EncryptionKeyringService } from "@party-stack/ontology-storage/encrypted";
import type { TablesService } from "@party-stack/ontology-storage/tables";
import type { Scope } from "effect";

export interface OwnedReadTransaction {
    /** Exact grouped-read capability for the finite query executor, when available. */
    readonly loadGroupedSubset?: (
        objectType: string,
        partition: Field,
        query: Query
    ) => Effect.Effect<
        readonly { readonly key: Key; readonly value: Record<string, unknown> }[] | undefined,
        BackendError
    >;
    get(objectType: string, key: Key): Effect.Effect<Record<string, unknown> | undefined, BackendError>;
    loadSubset(
        objectType: string,
        query?: Query
    ): Effect.Effect<readonly { readonly key: Key; readonly value: Record<string, unknown> }[], BackendError>;
}
export interface OwnedTransaction extends OwnedReadTransaction {
    put(objectType: string, value: Record<string, unknown>): Effect.Effect<void, BackendError>;
    /** Update explicit paths without reading or replacing unrelated private fields. */
    patch(
        objectType: string,
        key: Key,
        changes: readonly { readonly path: readonly string[]; readonly value: unknown }[]
    ): Effect.Effect<void, BackendError>;
    delete(objectType: string, key: Key): Effect.Effect<void, BackendError>;
}
/** Trusted persistence access, never exposed by the public backend/RPC contract. */
export interface OwnedStorageTransaction extends OwnedTransaction {
    ensureIndex(objectType: string, index: Index): Effect.Effect<void, BackendError>;
}
export interface OwnedStorageService {
    readonly ir: OntologyIR;
    readonly read: <A, E, R>(
        body: (tx: OwnedReadTransaction) => Effect.Effect<A, E, R>
    ) => Effect.Effect<A, E | BackendError, R>;
    /** Data changes and their journal batch commit in the same native transaction. */
    readonly transaction: <A, E, R>(
        body: (tx: OwnedStorageTransaction) => Effect.Effect<A, E, R>
    ) => Effect.Effect<A, E | BackendError, R>;
}
/** The core's options: rows, actions, journal, receipts and delivery over tables. */
interface OwnedCoreOptions {
    readonly namespace: string;
    readonly ir: OntologyIR;
    readonly tables: TablesService;
    readonly blobs?: import("@party-stack/ontology-storage/blobs").BlobStorageService;
    /** Explicit authority scope; otherwise use the authenticated partition, or system for trusted unbound calls. */
    readonly actionScope?: string;
    readonly delivery?: DeliveryPolicy;
    /** Bounded replay history. Cursors behind this floor require a fresh snapshot. */
    readonly history?: { readonly maxCommits?: number; readonly maxAgeMs?: number };
    /** Infinity retains results indefinitely; finite windows bound idempotency. */
    readonly resultRetentionMs?: number;
    readonly mutators: Readonly<
        Record<
            string,
            (tx: OwnedTransaction, invocation: ActionRequest) => Effect.Effect<unknown, BackendError>
        >
    >;
    readonly functions?: Readonly<
        Record<
            string,
            (
                tx: OwnedReadTransaction,
                parameters: Record<string, unknown>
            ) => Effect.Effect<unknown, BackendError>
        >
    >;
    readonly attachments?: OntologyBackendService["attachments"];
    readonly encrypted?: OntologyBackendService["encrypted"];
    /** Stage external bytes before opening the object transaction; returned metadata work joins its commit. */
    readonly prepareUploads?: (
        invocation: ActionRequest
    ) => Effect.Effect<Effect.Effect<void, BackendError>, BackendError>;
}
interface OwnedCoreService extends OntologyBackendService {
    readonly storage: OwnedStorageService;
}
const selectionIdentity = Table.make<unknown>({ name: "delivery-selection" });
const fault = (operation: string, kind: BackendError["kind"], message: string, cause?: unknown) =>
    new BackendError({
        operation,
        kind,
        message,
        retryable: false,
        cause: cause === undefined ? undefined : Redacted.make(cause),
    });
const boundary = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError((error) => classifyBackendFailure("storage", error)));
const CursorSchema = Schema.Struct({ source: Schema.String, revision: Schema.Int });
const ReceiptSchema = Schema.Struct({
    fingerprint: Schema.String,
    receipt: ActionReceiptSchema,
    completedAt: Schema.Finite,
});
const JournalSchema = Schema.Struct({
    revision: Schema.Int,
    commit: BackendCommitSchema,
    committedAt: Schema.Finite,
});
const stableValue = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stableValue);
    if (value !== null && typeof value === "object")
        return Object.fromEntries(
            Object.entries(value)
                .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                .map(([key, entry]) => [key, stableValue(entry)])
        );
    return value;
};

interface ChangeTarget {
    readonly kind: "put" | "delete";
    readonly objectType: string;
    readonly key: Key;
}

/**
 * The authoritative core: atomic mutation batches, durable receipts and a pull journal over
 * tables. It schedules nothing; `makeOwnedBackend` registers its maintenance.
 */
const makeOwnedCore = Effect.fnUntraced(function* (
    options: OwnedCoreOptions
): Effect.fn.Return<OwnedCoreService, BackendError, Scope.Scope> {
    const schemas = yield* Effect.try({
        try: () => compileEffectSchemas(options.ir),
        catch: (cause) => fault("definition", "InvalidConfiguration", "Invalid ontology definition.", cause),
    });
    // Backend protocols carry portable ontology values; Effect-facing clients may decode them at their boundary.
    const objectSchemas = Object.fromEntries(
        Object.entries(schemas.objectSchemas).map(([name, schema]) => [name, Schema.toEncoded(schema)])
    );
    const model = yield* boundary(
        makeStorageModel({ namespace: options.namespace, ir: options.ir, schemas: objectSchemas })
    );
    const storage = makeOntologyStorage(model, options.tables, { blobs: options.blobs });
    const tables = options.tables;
    const deliveries = yield* makeDeliveryManager({ tables, namespace: options.namespace });
    const definitionSignature = yield* Effect.try({
        try: () => ontologyDefinitionContractSignature(options.ir),
        catch: (cause) => fault("definition", "InvalidConfiguration", "Invalid ontology definition.", cause),
    });
    const schemaHash = yield* boundary(
        digestBytes({
            type: "application/json",
            stream: Stream.make(new TextEncoder().encode(definitionSignature)),
        })
    );
    const maxCommits = options.history?.maxCommits ?? 10_000;
    if ((maxCommits !== Infinity && !Number.isSafeInteger(maxCommits)) || maxCommits < 1)
        return yield* fault(
            "history",
            "InvalidConfiguration",
            "Journal retention requires a positive commit bound."
        );
    const resultRetentionMs = options.resultRetentionMs ?? 7 * 24 * 60 * 60 * 1000;
    if (resultRetentionMs <= 0 || Number.isNaN(resultRetentionMs))
        return yield* fault("retention", "InvalidConfiguration", "Result retention must be positive.");
    if (
        options.history?.maxAgeMs !== undefined &&
        (options.history.maxAgeMs < 0 || Number.isNaN(options.history.maxAgeMs))
    )
        return yield* fault(
            "retention",
            "InvalidConfiguration",
            "Journal retention age must be nonnegative."
        );
    const receiptKey = (id: string, scope?: string, legacy = false) =>
        JSON.stringify([
            options.actionScope ?? (legacy ? "system" : (scope ?? "system")),
            ...(scope === undefined ? [] : [scope]),
            id,
        ]);
    const metadata = Table.make<{ revision: number; source: string; journalFloor?: number }>({
        name: JSON.stringify(["backend", options.namespace, "metadata"]),
    });
    const receipts = Table.make<{ fingerprint: string; receipt: ActionReceipt; completedAt: number }>({
        name: JSON.stringify(["backend", options.namespace, "receipts"]),
        codec: {
            encode: (value) => Schema.encodeSync(ReceiptSchema)(value),
            decode: (value) =>
                Schema.decodeUnknownSync(ReceiptSchema)(value) as {
                    fingerprint: string;
                    receipt: ActionReceipt;
                    completedAt: number;
                },
        },
    });
    const journal = Table.make<{ revision: number; commit: BackendCommit; committedAt: number }>({
        name: JSON.stringify(["backend", options.namespace, "journal"]),
        codec: {
            encode: (value) => Schema.encodeSync(JournalSchema)(value),
            decode: (value) =>
                Schema.decodeUnknownSync(JournalSchema)(value) as {
                    revision: number;
                    commit: BackendCommit;
                    committedAt: number;
                },
        },
    });
    let source = "";
    const cursor = (revision: number) => JSON.stringify({ source, revision });
    const parseCursor = Effect.fnUntraced(function* (encoded: string | undefined, current: number) {
        if (encoded === undefined) return 0;
        const parsed = yield* Effect.try({
            try: () => Schema.decodeUnknownSync(Schema.fromJsonString(CursorSchema))(encoded),
            catch: () => fault("changes", "HistoryExpired", "Invalid backend change cursor."),
        });
        if (parsed.source !== source)
            return yield* fault("changes", "SourceMismatch", "Change cursor belongs to a different source.");
        if (!Number.isSafeInteger(parsed.revision) || parsed.revision < 0 || parsed.revision > current)
            return yield* fault("changes", "HistoryExpired", "Invalid backend change position.");
        return parsed.revision;
    });
    // The head is derived from committed journal rows. Updating one MVCC head
    // row on every action would make independent serializable writers conflict.
    const current = Effect.gen(function* () {
        const last = yield* tables.query(journal, {
            orderBy: [{ field: field("revision"), direction: "desc" }],
            limit: 1,
        });
        return Math.max(last[0]?.value.revision ?? 0, (yield* tables.get(metadata, "head"))?.revision ?? 0);
    });
    let initialRevision = 0;
    const wakes = yield* PubSub.sliding<void>(1);
    yield* Effect.addFinalizer(() => PubSub.shutdown(wakes));
    yield* boundary(
        storage.transaction((native) =>
            Effect.gen(function* () {
                yield* tables.ensureIndex(journal, {
                    name: "revision",
                    field: { _tag: "Field", path: ["revision"] },
                    unique: true,
                });
                for (const object of Object.values(model.objects))
                    yield* native.ensureIndex(object, {
                        name: "primaryKey",
                        field: { _tag: "Field", path: [object.definition.primaryKey] },
                        unique: true,
                    });
                const head = yield* tables.get(metadata, "head");
                source = head?.source ?? `${options.namespace}:${crypto.randomUUID()}`;
                if (!head) yield* tables.put(metadata, "head", { source, revision: 0 });
                initialRevision = yield* current;
            })
        )
    );
    const object = (name: string) => {
        const store = model.objects[name];
        return store
            ? Effect.succeed(store)
            : Effect.fail(fault("object", "InvalidRequest", `Unknown object type ${JSON.stringify(name)}.`));
    };
    const read = (native: ReadStorageTransaction): OwnedReadTransaction => ({
        get: (name, key) => boundary(Effect.flatMap(object(name), (store) => native.get(store, key))),
        loadSubset: (name, query) =>
            boundary(Effect.flatMap(object(name), (store) => native.query(store, query))),
        ...(native.queryGrouped
            ? {
                  loadGroupedSubset: (name: string, partition: Field, query: Query) =>
                      boundary(
                          Effect.flatMap(object(name), (store) =>
                              native.queryGrouped!(store, partition, query)
                          )
                      ),
              }
            : {}),
    });
    const mutation = (native: StorageTransaction) => {
        const changes = new Map<string, ChangeTarget>();
        // This gate belongs only to this transaction. Include patch reads and
        // journal tracking, beyond the lower storage layer's row/retention write.
        const gate = Semaphore.makeUnsafe(1);
        const put = (name: string, value: Record<string, unknown>) =>
            boundary(
                Effect.gen(function* () {
                    const store = yield* object(name);
                    const key = value[store.definition.primaryKey] as Key;
                    changes.set(JSON.stringify([name, key]), {
                        kind: "put",
                        objectType: name,
                        key,
                    });
                    yield* native.put(store, value);
                })
            );
        const tx: OwnedStorageTransaction = {
            ensureIndex: (name, index) =>
                boundary(Effect.flatMap(object(name), (store) => native.ensureIndex(store, index))),
            ...read(native),
            patch: (name, key, patches) =>
                boundary(
                    Effect.gen(function* () {
                        const store = yield* object(name);
                        let value = yield* native.get(store, key);
                        if (!value) return yield* fault("patch", "NotFound", "Object not found.");
                        for (const patch of patches) {
                            if (!patch.path.length)
                                return yield* fault(
                                    "patch",
                                    "InvalidRequest",
                                    "Patch paths cannot be empty."
                                );
                            value = yield* Effect.try({
                                try: () => setAtPath(value!, patch.path, patch.value),
                                catch: (cause) =>
                                    fault("patch", "InvalidRequest", "Invalid patch path.", cause),
                            });
                        }
                        if (value[store.definition.primaryKey] !== key)
                            return yield* fault(
                                "patch",
                                "InvalidRequest",
                                "Patches cannot change an object's identity."
                            );
                        yield* put(name, value);
                    })
                ).pipe(gate.withPermits(1)),
            put: (name, value) => gate.withPermits(1)(put(name, value)),
            delete: (name, key) =>
                boundary(
                    Effect.gen(function* () {
                        const store = yield* object(name);
                        changes.set(JSON.stringify([name, key]), {
                            kind: "delete",
                            objectType: name,
                            key,
                        });
                        yield* native.delete(store, key);
                    })
                ).pipe(gate.withPermits(1)),
        };
        return { tx, changes };
    };
    const append = Effect.fnUntraced(function* (
        native: ReadStorageTransaction,
        changes: ReadonlyMap<string, ChangeTarget>,
        operationId?: string
    ) {
        // Read canonical final values once per touched object. A failed publication
        // read rolls back the transaction rather than being caught inside a write.
        const published: ObjectChange[] = yield* Effect.forEach(changes.values(), (change) =>
            Effect.gen(function* () {
                if (change.kind === "delete") return { ...change, kind: "delete" as const };
                const value = yield* read(native).get(change.objectType, change.key);
                if (value === undefined)
                    return yield* fault(
                        "commit",
                        "Internal",
                        "A written object is unavailable during publication."
                    );
                return { ...change, kind: "put" as const, value };
            })
        );
        const revision = yield* tables.allocateRevision(journal.name, initialRevision);
        if (!Number.isSafeInteger(revision))
            return yield* fault("commit", "Unavailable", "Backend journal revision exhausted.");
        const encodedCursor = cursor(revision);
        const commit: BackendCommit = { cursor: encodedCursor, operationId, changes: published };
        if (
            !(yield* tables.insert(journal, revision, {
                revision,
                commit,
                committedAt: yield* Clock.currentTimeMillis,
            }))
        )
            return yield* fault("commit", "Internal", "Publication revision was already committed.");
        const journalFloor = Math.max(0, Number.isFinite(maxCommits) ? revision - maxCommits : 0);
        if (journalFloor > 0)
            for (const row of yield* tables.query(journal, {
                where: lte(field("revision"), journalFloor),
                orderBy: [{ field: field("revision") }],
                limit: 100,
            }))
                yield* tables.delete(journal, row.key);
        return encodedCursor;
    });
    const trustedStorage: OwnedStorageService = {
        ir: options.ir,
        read: (body) =>
            storage
                .read((native) => body(read(native)))
                .pipe(
                    Effect.mapError((error) =>
                        error instanceof OntologyStorageError
                            ? classifyBackendFailure("storage", error)
                            : error
                    )
                ),
        transaction: (body) =>
            Effect.gen(function* () {
                const result = yield* storage
                    .transaction((native) =>
                        Effect.gen(function* () {
                            const { tx, changes } = mutation(native);
                            const value = yield* body(tx);
                            if (changes.size) yield* append(native, changes);
                            return { value, changed: changes.size > 0 };
                        })
                    )
                    .pipe(
                        Effect.mapError((error) =>
                            error instanceof OntologyStorageError
                                ? classifyBackendFailure("storage", error)
                                : error
                        )
                    );
                if (result.changed) yield* PubSub.publish(wakes, undefined);
                return result.value;
            }),
    };
    const prepare = Effect.fn("OwnedBackend.prepare")(function* (invocation: ActionRequest) {
        const authorization = yield* CurrentActionAuthorization;
        const parameterSchema = authorization
            ? authorization.parameterSchemas[invocation.name]
            : schemas.actionParameterSchemas[invocation.name];
        if (!parameterSchema) return yield* fault("applyAction", "InvalidRequest", "Unknown action type.");
        if (!options.mutators[invocation.name])
            return yield* fault(
                "applyAction",
                "NotImplemented",
                `No action implementation for ${JSON.stringify(invocation.name)}.`
            );
        if (!invocation.id)
            return yield* fault("applyAction", "InvalidRequest", "Actions require a stable invocation ID.");
        const encodedParameters = yield* Schema.encodeEffect(
            Schema.toCodecJson(Schema.toEncoded(parameterSchema))
        )(invocation.parameters).pipe(
            Effect.mapError(
                (error) =>
                    new BackendError({
                        operation: "applyAction",
                        kind: "ValidationFailed",
                        message: "Action parameters do not match their definition.",
                        retryable: false,
                        actionOutcome: "not-committed",
                        issues: schemaValidationIssues(error),
                    })
            )
        );
        const attachmentIdentity = yield* Effect.forEach(invocation.attachmentUploads ?? [], (upload) =>
            digestBytes(upload.blob).pipe(
                Effect.map((digest) => ({
                    id: upload.attachment.id,
                    target: upload.target,
                    type: byteSource(upload.blob).type,
                    size: byteSource(upload.blob).size,
                    digest,
                })),
                Effect.mapError((cause) =>
                    fault("upload", "InvalidRequest", "Cannot identify attachment bytes.", cause)
                )
            )
        );
        // A preflight avoids staging duplicate uploads on ordinary receipt retries. The
        // write transaction below rechecks identity to resolve concurrent invocations.
        const identity = JSON.stringify(
            stableValue([invocation.name, encodedParameters, attachmentIdentity, invocation.replay])
        );
        const key = receiptKey(invocation.id, authorization?.scope);
        const legacyKey = receiptKey(invocation.id, authorization?.scope, true);
        return {
            invocation,
            identity,
            receiptKey: key,
            legacyReceiptKey: key === legacyKey ? undefined : legacyKey,
        };
    });
    const invokeIn = Effect.fnUntraced(function* (
        native: StorageTransaction,
        prepared: {
            invocation: ActionRequest;
            identity: string;
            receiptKey: string;
            legacyReceiptKey?: string;
        },
        commitUploads: Effect.Effect<void, BackendError>
    ) {
        const { invocation } = prepared;
        const action = options.ir.actionTypes.find((candidate) => candidate.name === invocation.name);
        const mutator = options.mutators[invocation.name];
        if (!action || !mutator)
            return yield* fault(
                "applyAction",
                "NotImplemented",
                `No action implementation for ${JSON.stringify(invocation.name)}.`
            );
        if (!invocation.id)
            return yield* fault("applyAction", "InvalidRequest", "Actions require a stable invocation ID.");
        const fingerprint = prepared.identity;
        const previous =
            (yield* tables.get(receipts, prepared.receiptKey, { forUpdate: true })) ??
            (prepared.legacyReceiptKey
                ? yield* tables.get(receipts, prepared.legacyReceiptKey, { forUpdate: true })
                : undefined);
        if (previous && previous.completedAt > (yield* Clock.currentTimeMillis) - resultRetentionMs) {
            if (previous.fingerprint !== fingerprint)
                return yield* fault(
                    "applyAction",
                    "Conflict",
                    "An invocation ID was reused with different parameters."
                );
            return { receipt: previous.receipt, changed: false };
        }
        const authorize = yield* CurrentActionAuthorization;
        const authorization = authorize ? yield* authorize.apply(read(native), invocation) : undefined;
        const permittedRead = authorization?.read ?? read(native);
        const parameters = yield* Schema.decodeUnknownEffect(
            Schema.toEncoded(schemas.actionParameterSchemas[invocation.name]!)
        )(authorization?.parameters ?? invocation.parameters).pipe(
            Effect.mapError(
                (error) =>
                    new BackendError({
                        operation: "applyAction",
                        kind: "ValidationFailed",
                        message: "Action parameters do not match their definition.",
                        retryable: false,
                        actionOutcome: "not-committed",
                        issues: schemaValidationIssues(error),
                    })
            )
        );
        const issues = yield* actionReferenceIssues(options.ir, action.parameters, parameters, permittedRead);
        if (issues.length)
            return yield* new BackendError({
                operation: "applyAction",
                kind: "ValidationFailed",
                message: "Submission failed validation.",
                retryable: false,
                actionOutcome: "not-committed",
                issues,
            });
        const { tx, changes } = mutation(native);
        const returned = yield* mutator({ ...tx, ...permittedRead }, { ...invocation, parameters });
        const resultSchema = schemas.actionReturnSchemas[invocation.name];
        const result = resultSchema
            ? yield* Schema.encodeEffect(Schema.toCodecJson(resultSchema))(returned).pipe(
                  Effect.mapError(
                      (cause) =>
                          new BackendError({
                              operation: "applyAction.result",
                              kind: "InvalidResponse",
                              retryable: false,
                              actionOutcome: "not-committed",
                              message: "Action result does not match its definition.",
                              cause: Redacted.make(cause),
                          })
                  )
              )
            : undefined;
        yield* commitUploads;
        const affected = new Map<string, Set<Key>>();
        for (const change of changes.values()) {
            const keys = affected.get(change.objectType) ?? new Set<Key>();
            keys.add(change.key);
            affected.set(change.objectType, keys);
        }
        const receipt: ActionReceipt = {
            affected: [...affected].map(([objectType, keys]) => ({ objectType, keys: [...keys] })),
            affectedComplete: true,
            operationId: invocation.id,
            outcome: "committed",
            ...(resultSchema ? { result } : {}),
            cursor: yield* append(native, changes, invocation.id),
        };
        yield* tables.put(receipts, prepared.receiptKey, {
            fingerprint,
            receipt,
            completedAt: yield* Clock.currentTimeMillis,
        });
        return {
            receipt,
            changed: true,
        };
    });
    yield* boundary(
        tables.transaction((tx) =>
            Effect.gen(function* () {
                yield* tx.ensureIndex(receipts, { name: "completedAt", field: field("completedAt") });
                yield* tx.ensureIndex(journal, { name: "committedAt", field: field("committedAt") });
            })
        )
    );
    // Empty maintenance must not take predicate locks against active actions.
    // Probe a snapshot first, then recheck all conditions in the write transaction.
    const hasGarbage = tables.read((tx) =>
        Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            if (Number.isFinite(resultRetentionMs)) {
                if (
                    (yield* tx.query(receipts, {
                        where: lte(field("completedAt"), now - resultRetentionMs),
                        limit: 1,
                    })).length
                )
                    return true;
            }
            const floor = Number.isFinite(maxCommits) ? (yield* current) - maxCommits : 0;
            const expired = [lte(field("revision"), floor)];
            if (options.history?.maxAgeMs !== undefined && Number.isFinite(options.history.maxAgeMs))
                expired.push(lte(field("committedAt"), now - options.history.maxAgeMs));
            return (yield* tx.query(journal, { where: or(...expired), limit: 1 })).length > 0;
        })
    );
    const collectGarbage = boundary(
        Effect.flatMap(hasGarbage, (needed) =>
            needed
                ? tables.transaction((tx) =>
                      Effect.gen(function* () {
                          const now = yield* Clock.currentTimeMillis;
                          if (Number.isFinite(resultRetentionMs)) {
                              for (const row of yield* tx.query(receipts, {
                                  where: lte(field("completedAt"), now - resultRetentionMs),
                                  limit: 100,
                              }))
                                  yield* tx.delete(receipts, row.key);
                          }
                          const revision = yield* current;
                          const floor = Number.isFinite(maxCommits) ? revision - maxCommits : 0;
                          const conditions = [lte(field("revision"), floor)];
                          if (
                              options.history?.maxAgeMs !== undefined &&
                              Number.isFinite(options.history.maxAgeMs)
                          )
                              conditions.push(lte(field("committedAt"), now - options.history.maxAgeMs));
                          const expired = yield* tx.query(journal, {
                              where: or(...conditions),
                              orderBy: [{ field: field("revision") }],
                              limit: 100,
                          });
                          const head = yield* tx.get(metadata, "head");
                          if (head && expired.length)
                              yield* tx.put(metadata, "head", {
                                  ...head,
                                  revision,
                                  journalFloor: Math.max(
                                      head.journalFloor ?? 0,
                                      ...expired.map((row) => row.value.revision)
                                  ),
                              });
                          for (const row of expired) yield* tx.delete(journal, row.key);
                      })
                  )
                : Effect.void
        )
    );
    const subscribeSelection: NonNullable<OntologyBackendService["subscribeSelection"]> = Effect.fnUntraced(
        function* (selection, policy, resume) {
            const context = yield* CurrentExecutionContext;
            const subsets = yield* Effect.forEach(selection.subsets, (subset) =>
                compileObjectSubset(options.ir, subset, context)
            );
            return yield* deliveries.open({
                policy: { ...options.delivery, ...policy },
                resume,
                binding: JSON.stringify([source, schemaHash]),
                // Through the value codec: filter values may be dates, bigints or undefined.
                identity: selectionIdentity.encode(selection),
                changes: PubSub.subscribe(wakes).pipe(Effect.map(Stream.fromSubscription)),
                capture: (_tx, emit) =>
                    boundary(
                        Effect.gen(function* () {
                            for (const subset of subsets) {
                                const store = yield* object(subset.objectType);
                                yield* scanSelectedRows(
                                    (query) => boundary(storage.query(store, query)),
                                    subset.query,
                                    (row) => emit({ kind: "base", objectType: subset.objectType, ...row })
                                );
                            }
                            const revision = yield* current;
                            return {
                                sourceId: source,
                                schemaHash,
                                generation: 1,
                                revision: revision + 1,
                                cursor: cursor(revision),
                                coverage: subsets.map((subset) => ({ subset, complete: true })),
                            };
                        })
                    ),
            });
        }
    );
    const maintenance = collectGarbage.pipe(Effect.andThen(deliveries.collectGarbage), Effect.asVoid);
    return {
        name: "owned",
        storage: trustedStorage,
        sourceId: source,
        maintenance,
        supportsIdempotency: true,
        subscribeSelection,
        acknowledgeDelivery: deliveries.acknowledge,
        query: (document, settings) =>
            boundary(
                storage.read((native) =>
                    Effect.gen(function* () {
                        const tx = read(native);
                        return (yield* executeQuery(document, {
                            reader: {
                                ir: options.ir,
                                loadSubset: (type, scan) => tx.loadSubset(type, scan),
                                loadGroupedSubset: tx.loadGroupedSubset,
                            },
                            context: yield* CurrentExecutionContext,
                            inputs: settings?.inputs,
                        })).value;
                    })
                )
            ),
        loadSubset: (request) =>
            boundary(
                Effect.gen(function* () {
                    const subset = yield* compileObjectSubset(
                        options.ir,
                        request,
                        yield* CurrentExecutionContext
                    );
                    const object = model.objects[subset.objectType];
                    if (object)
                        for (const index of indexesForQuery(
                            subset.query ?? {},
                            options.ir,
                            object.definition
                        ))
                            yield* storage.ensureIndex(object, index);
                    return yield* storage.read((native) =>
                        Effect.gen(function* () {
                            const rows = yield* read(native).loadSubset(subset.objectType, subset.query);
                            return { rows, complete: true, cursor: cursor(yield* current) };
                        })
                    );
                })
            ),
        applyAction: Effect.fn("OwnedBackend.applyAction")(function* (invocation: ActionRequest) {
            const prepared = yield* prepare(invocation);
            // Keep retrying retained receipts from older shared owners idempotent.
            // Both addresses include the exact authenticated scope; never probe another principal.
            const prior = yield* boundary(
                Effect.gen(function* () {
                    return (
                        (yield* tables.get(receipts, prepared.receiptKey)) ??
                        (prepared.legacyReceiptKey
                            ? yield* tables.get(receipts, prepared.legacyReceiptKey)
                            : undefined)
                    );
                })
            );
            if (prior && prior.completedAt > (yield* Clock.currentTimeMillis) - resultRetentionMs) {
                if (prior.fingerprint !== prepared.identity)
                    return yield* fault(
                        "applyAction",
                        "Conflict",
                        "An invocation ID was reused with different parameters."
                    );
                return prior.receipt;
            }
            const commitUploads = invocation.attachmentUploads?.length
                ? options.prepareUploads
                    ? yield* options.prepareUploads(invocation)
                    : yield* fault(
                          "applyAction",
                          "NotImplemented",
                          "This owned backend has no attachment upload coordinator."
                      )
                : Effect.void;
            const result = yield* boundary(
                storage.transaction((native) => invokeIn(native, prepared, commitUploads))
            );
            if (result.changed) yield* PubSub.publish(wakes, undefined);
            // Keep cleanup throughput proportional to writes, in addition to idle maintenance.
            // A maintenance failure cannot overwrite a successful commit outcome.
            yield* collectGarbage.pipe(
                Effect.catch((error) =>
                    Effect.logWarning("Ontology maintenance failed", { kind: error.kind })
                )
            );
            return result.receipt;
        }),
        validateAction: (name, parameters, settings) =>
            Effect.gen(function* () {
                const action = options.ir.actionTypes.find((action) => action.name === name);
                if (!action) return yield* fault("validateAction", "InvalidRequest", "Unknown action type.");
                const known = settings?.knownParameters;
                const definition = known
                    ? {
                          ...action,
                          parameters: action.parameters.filter(
                              (parameter) =>
                                  known.includes(parameter.name) || parameters[parameter.name] !== undefined
                          ),
                      }
                    : action;
                const schema =
                    definition === action
                        ? schemas.actionParameterSchemas[name]!
                        : compileEffectSchemas({ ...options.ir, actionTypes: [definition] })
                              .actionParameterSchemas[name]!;
                const result = yield* Effect.result(
                    Schema.decodeUnknownEffect(Schema.toEncoded(schema))(parameters)
                );
                if (result._tag === "Failure")
                    return {
                        certain: true as const,
                        value: { kind: "err" as const, value: schemaValidationIssues(result.failure) },
                    };
                const referenceIssues = yield* boundary(
                    storage.read((native) =>
                        actionReferenceIssues(options.ir, definition.parameters, result.success, read(native))
                    )
                );
                if (referenceIssues.length)
                    return {
                        certain: true as const,
                        value: { kind: "err" as const, value: referenceIssues },
                    };
                // Shape validation cannot execute arbitrary mutator business logic, and
                // successful preflight never promises a later transaction will commit.
                return { certain: false as const };
            }),
        executeFunction: (name, parameters) =>
            boundary(
                storage.read((native) =>
                    Effect.gen(function* () {
                        const handler = options.functions?.[name];
                        const definition = options.ir.functions.find((candidate) => candidate.name === name);
                        if (!definition) return yield* fault("query", "InvalidRequest", "Unknown function.");
                        if (!handler)
                            return yield* fault(
                                "query",
                                "NotImplemented",
                                `No query implementation for ${JSON.stringify(name)}.`
                            );
                        const parsed = yield* Schema.decodeUnknownEffect(
                            Schema.toEncoded(schemas.functionParameterSchemas[name]!)
                        )(parameters).pipe(
                            Effect.mapError(() =>
                                fault(
                                    "query",
                                    "ValidationFailed",
                                    "Query parameters do not match their definition."
                                )
                            )
                        );
                        const authorize = yield* CurrentQueryAuthorization;
                        const permittedRead = authorize
                            ? yield* authorize(read(native), name, parsed)
                            : read(native);
                        const result = yield* handler(permittedRead, parsed);
                        return yield* Schema.decodeUnknownEffect(
                            Schema.toEncoded(schemas.functionReturnSchemas[name]!)
                        )(result).pipe(
                            Effect.mapError(() =>
                                fault("query", "Internal", "Query result does not match its definition.")
                            )
                        );
                    })
                )
            ),
        changes: {
            pull: (request) =>
                boundary(
                    storage.read(() =>
                        Effect.gen(function* () {
                            const head = yield* current;
                            const after = yield* parseCursor(request.cursor, head);
                            const floor = Math.max(
                                (yield* tables.get(metadata, "head"))?.journalFloor ?? 0,
                                Number.isFinite(maxCommits) ? head - maxCommits : 0
                            );
                            if (after < floor)
                                return yield* fault(
                                    "changes",
                                    "HistoryExpired",
                                    "Requested changes were compacted; acquire a fresh coordinated snapshot before resuming."
                                );
                            const limit = request.limit ?? 100;
                            if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
                                return yield* fault(
                                    "changes",
                                    "InvalidRequest",
                                    "Change page limit must be between 1 and 1000."
                                );
                            const rows = yield* tables.query(journal, {
                                where: gt(field("revision"), after),
                                orderBy: [{ field: { _tag: "Field", path: ["revision"] } }],
                                limit: limit + 1,
                            });
                            const page = rows.slice(0, limit);
                            return {
                                commits: page.map((row) => row.value.commit),
                                cursor: cursor(page.at(-1)?.value.revision ?? head),
                                hasMore: rows.length > limit,
                            };
                        })
                    )
                ),
            watch: PubSub.subscribe(wakes).pipe(Effect.map(Stream.fromSubscription)),
        },
        attachments: options.attachments,
        encrypted: options.encrypted,
    };
});

export interface OwnedBackendOptions extends Omit<OwnedCoreOptions, "mutators"> {
    /** Share the host scheduler. Standalone Tables callers get a scoped process alarm. */
    readonly scheduler?: SchedulerService;
    /** Code for actions; actions with declarative logic run without one. */
    readonly mutators?: OwnedCoreOptions["mutators"];
    /** Decrypts encrypted properties for callers the policy lets read them. */
    readonly encryptionKeyring?: EncryptionKeyringService;
    /** The execution context when a caller supplies none, such as a single-user owner's. */
    readonly context?: Record<string, unknown>;
    /**
     * Periodic maintenance, every 60 seconds by default: journal, receipts and delivery state,
     * and, with `blobs`, unreferenced attachment bytes (at most `limit` per pass, after
     * `orphanGraceMs`). Set to false for manual collection only.
     */
    readonly maintenance?:
        | false
        | { readonly intervalMs?: number; readonly orphanGraceMs?: number; readonly limit?: number };
}

export interface OwnedBackendService extends OwnedCoreService {
    /** Attachment storage, when the backend was given one. */
    readonly blobs?: BlobStorageService;
    readonly resolveActionParameters: NonNullable<OntologyBackendService["resolveActionParameters"]>;
    /** One maintenance pass now: rows, receipts, delivery state and attachment bytes. Returns
     * how many attachments it collected. */
    readonly collectGarbage: (options?: {
        readonly orphanGraceMs?: number;
        readonly limit?: number;
    }) => Effect.Effect<number, BackendError>;
}

const ownedFailure = (cause: unknown) => classifyBackendFailure("owned-backend", cause);
const ownedBoundary = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.mapError(ownedFailure));

/**
 * Authoritative backend over tables: atomic mutation batches, durable receipts and a pull
 * journal. With `blobs` it stores attachment bytes, with `encryptionKeyring` it decrypts
 * encrypted properties, and actions with declarative logic run without code.
 */
export const makeOwnedBackend = Effect.fn("OwnedBackend.make")(function* (options: OwnedBackendOptions) {
    const { tables, blobs } = options;
    const maintenancePolicy = options.maintenance;
    const interval = yield* maintenanceInterval(maintenancePolicy);
    const actionScope = yield* Effect.try({
        try: () =>
            options.actionScope ??
            (options.context ? contextPartition(options.ir, options.context) : undefined),
        catch: (cause) =>
            new BackendError({
                operation: "owned-backend",
                kind: "InvalidConfiguration",
                message: "Invalid action identity partition.",
                retryable: false,
                cause: Redacted.make(cause),
            }),
    });
    if (blobs) yield* ownedBoundary(blobs.recover);
    const stage = Effect.fn("OwnedBackend.stageAttachment")(function* (
        blobStorage: BlobStorageService,
        attachment: attachment,
        blob: ByteInput
    ) {
        const stored = yield* ownedBoundary(blobStorage.metadata(attachment.id));
        if (stored?.byteKey) {
            const existing = yield* ownedBoundary(
                Effect.scoped(
                    blobStorage
                        .readScoped(attachment.id)
                        .pipe(
                            Effect.flatMap((source) =>
                                source ? digestBytes(source) : Effect.succeed(undefined)
                            )
                        )
                )
            );
            if (!existing || existing !== (yield* ownedBoundary(digestBytes(blob))))
                return yield* new BackendError({
                    operation: "attachment.stage",
                    kind: "Conflict",
                    message: "An attachment ID was reused for different bytes.",
                    retryable: false,
                });
        } else yield* ownedBoundary(blobStorage.stage(attachment.id, blob));
        return { ...attachment, type: byteSource(blob).type };
    });
    const attachments = (blobStorage: BlobStorageService): OntologyBackendService["attachments"] => ({
        stage: (attachment, blob) => stage(blobStorage, attachment, blob),
        read: (attachment, range) =>
            scopedByteSource(
                ownedBoundary(
                    Effect.gen(function* () {
                        const metadata = yield* blobStorage.metadata(attachment.id);
                        if (!metadata?.byteKey)
                            return yield* new BackendError({
                                operation: "attachment.read",
                                kind: "NotFound",
                                message: "Attachment not found.",
                                retryable: false,
                            });
                        const offset = range?.offset ?? 0;
                        const length = range?.length;
                        if (
                            !Number.isSafeInteger(offset) ||
                            offset < 0 ||
                            (length !== undefined && (!Number.isSafeInteger(length) || length < 0))
                        )
                            return yield* new BackendError({
                                operation: "attachment.read",
                                kind: "InvalidRequest",
                                message: "Invalid attachment range.",
                                retryable: false,
                            });
                        return {
                            type: metadata.type ?? "application/octet-stream",
                            name: metadata.name ?? undefined,
                            size:
                                metadata.size === undefined
                                    ? undefined
                                    : Math.min(Math.max(0, metadata.size - offset), length ?? Infinity),
                            stream: Stream.unwrap(
                                Effect.gen(function* () {
                                    const content = yield* blobStorage.readScoped(attachment.id);
                                    if (!content)
                                        return yield* new BackendError({
                                            operation: "attachment.read",
                                            kind: "NotFound",
                                            message: "Attachment bytes are unavailable.",
                                            retryable: false,
                                        });
                                    return sliceByteSource(content, offset, length).stream;
                                })
                            ),
                        };
                    })
                )
            ),
        metadata: (attachment) =>
            ownedBoundary(
                Effect.gen(function* () {
                    const record = yield* blobStorage.metadata(attachment.id);
                    if (!record || record.size === undefined || record.type === undefined)
                        return yield* new BackendError({
                            operation: "attachment.metadata",
                            kind: "NotFound",
                            message: "Attachment not found.",
                            retryable: false,
                        });
                    return { size: record.size, type: record.type, name: record.name ?? attachment.id };
                })
            ),
    });
    const core: OwnedCoreService = yield* makeOwnedCore({
        namespace: options.namespace,
        delivery: options.delivery,
        history: options.history,
        resultRetentionMs: options.resultRetentionMs,
        ir: options.ir,
        tables,
        blobs,
        encrypted:
            options.encrypted ??
            (options.encryptionKeyring
                ? makePropertyDecryption({
                      ir: options.ir,
                      get: (type, key) => core.storage.read((tx) => tx.get(type, key)),
                      decrypt: (handle) =>
                          makeEncryptedValues(options.namespace, options.encryptionKeyring!)
                              .decrypt(Schema.Unknown, handle)
                              .pipe(
                                  Effect.mapError(
                                      () =>
                                          new BackendError({
                                              operation: "decrypt",
                                              kind: "Unavailable",
                                              retryable: false,
                                              message: "Encrypted value is unavailable.",
                                          })
                                  )
                              ),
                  })
                : undefined),
        actionScope,
        mutators: {
            ...Object.fromEntries(
                options.ir.actionTypes
                    .filter((action) => action.logic.length)
                    .map((action) => [
                        action.name,
                        (tx: OwnedTransaction, invocation: ActionRequest) =>
                            Effect.flatMap(CurrentExecutionContext, (context) =>
                                executeAction({
                                    ir: options.ir,
                                    tx,
                                    request: invocation,
                                    context: context ?? options.context,
                                }).pipe(Effect.map((execution) => execution.result))
                            ),
                    ])
            ),
            ...options.mutators,
        },
        functions: options.functions,
        prepareUploads:
            options.prepareUploads ??
            (blobs
                ? Effect.fn("OwnedBackend.prepareUploads")((invocation) =>
                      Effect.succeed(
                          ownedBoundary(
                              Effect.forEach(
                                  invocation.attachmentUploads ?? [],
                                  (upload) =>
                                      blobs
                                          .in(tables)
                                          .bindRemoteId(upload.attachment.id, upload.attachment.id),
                                  { discard: true }
                              )
                          )
                      )
                  )
                : undefined),
        attachments: options.attachments ?? (blobs ? attachments(blobs) : undefined),
    });

    const bounds = maintenancePolicy === false ? {} : maintenancePolicy;
    const collectAttachments = (pass?: { readonly orphanGraceMs?: number; readonly limit?: number }) =>
        blobs
            ? ownedBoundary(
                  blobs.collectGarbage({
                      olderThanMs: 0,
                      orphanGraceMs: pass?.orphanGraceMs ?? bounds?.orphanGraceMs,
                      limit: pass?.limit ?? bounds?.limit,
                  })
              )
            : Effect.succeed(0);
    const collectGarbage: OwnedBackendService["collectGarbage"] = (pass) =>
        core.maintenance!.pipe(Effect.andThen(collectAttachments(pass)));
    const maintenance = Effect.asVoid(collectGarbage());
    yield* scheduleMaintenance(options, maintenance, interval);
    const service: OwnedBackendService = {
        ...core,
        maintenance,
        query: (document, settings) =>
            Effect.flatMap(CurrentExecutionContext, (context) =>
                core
                    .query(document, settings)
                    .pipe(Effect.provideService(CurrentExecutionContext, context ?? options.context))
            ),
        // Incoming HTTP sources may be one-shot. Owned storage accepts bytes into its final
        // byte store first; fingerprinting and retries reopen that store.
        applyAction: Effect.fn("OwnedBackend.applyAction")(function* (invocation: ActionRequest) {
            if (!blobs || options.prepareUploads || !invocation.attachmentUploads?.length)
                return yield* core.applyAction(invocation);
            const uploads: AttachmentUpload[] = [];
            for (const upload of invocation.attachmentUploads) {
                yield* stage(blobs, upload.attachment, upload.blob);
                uploads.push({ ...upload, blob: yield* core.attachments!.read(upload.attachment) });
            }
            return yield* core.applyAction({ ...invocation, attachmentUploads: uploads });
        }, Effect.scoped),
        resolveActionParameters: Effect.fn("OwnedBackend.resolveParameters")(function* (
            name: string,
            parameters: Record<string, unknown>
        ) {
            const context = (yield* CurrentExecutionContext) ?? options.context;
            return yield* core.storage.read((read) =>
                resolveReadActionParameters({ ir: options.ir, read, name, parameters, context })
            );
        }),
        ...(blobs ? { blobs } : {}),
        collectGarbage,
    };
    return service;
});

export interface RuntimeBackendOptions extends Omit<
    OwnedBackendOptions,
    "tables" | "blobs" | "encryptionKeyring" | "namespace" | "scheduler"
> {
    /** Only hosts with a reliable owner-liveness check can reclaim abandoned byte IO. */
    readonly ownerLiveness?: Pick<BlobStorageOptions, "registerOwner" | "isOwnerAlive">;
    /** Defaults to the runtime's namespace. */
    readonly namespace?: string;
}

/**
 * An owned backend on the host's `Runtime`: its tables, its bytes for attachments and its
 * encryption keyring. Start the runtime scheduler after installing all backends.
 */
export const makeRuntimeBackend = Effect.fn("OwnedBackend.fromRuntime")(function* (
    options: RuntimeBackendOptions
) {
    const runtime = yield* Runtime;
    const namespace = options.namespace ?? runtime.namespace;
    const blobs = yield* ownedBoundary(
        makeBlobStorage({
            namespace,
            tables: runtime.tables,
            bytes: runtime.bytes,
            ...options.ownerLiveness,
            attachmentBytesRetentionMode: "authoritative",
        })
    );
    const backend = yield* makeOwnedBackend({
        ...options,
        namespace,
        tables: runtime.tables,
        scheduler: runtime.scheduler,
        blobs,
        encryptionKeyring: runtime.encryptionKeyring,
    });
    return { ...backend, blobs };
});
