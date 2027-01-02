export { attachmentReader } from "./attachments.js";
import { usesActionState } from "@party-stack/ontology-spec";
import { immutableDefinition, type ModuleRelease } from "@party-stack/ontology-spec";
import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
import { handleTypes, patchAtPath, userObjectName } from "@party-stack/ontology-spec/utils";
import {
    ontologyDefinitionContractSignature,
    ontologyDefinitionContractHash,
} from "@party-stack/ontology-storage";
import {
    checkRetention,
    type StoreWrites,
    type StoreCapture,
    type StorageModel,
    type Expiration,
    makeOntologyStorage,
    OntologyStorageError,
    makeStorageModel,
    field,
    lte,
    indexesForQuery,
} from "@party-stack/ontology-storage";
import {
    collectAttachments as collectParameterAttachments,
    attachmentCheckFields,
    attachmentConstraintFailure,
    byteSource,
    digestBytes,
    makeBlobStorage,
    scopedByteSource,
    validByteRange,
    byteRangeSize,
} from "@party-stack/ontology-storage/blobs";
import { configurationError, compiledModel } from "@party-stack/ontology-storage/driver";
import { makeEncryptedValues, type EncryptedValuesService } from "@party-stack/ontology-storage/encrypted";
import {
    actionEffects,
    installModuleIn,
    moduleInventory,
    readModuleState,
    revisionGuard,
    type Installation,
    type ManagedChange,
    type ModuleRequest,
    type RevisionGuard,
    type UpgradeRequest,
} from "@party-stack/ontology-storage/module";
import {
    Table,
    transactionMode,
    indexSweep,
    afterCommit,
    beforeCommit,
} from "@party-stack/ontology-storage/tables";
import { Runtime } from "@party-stack/runtime";
import { Clock, Effect, PubSub, Redacted, Schema, Semaphore, Stream } from "effect";
import { Temporal } from "temporal-polyfill";
import {
    executeAction,
    preflightInputs,
    resolveReadActionParameters,
    validateActionSubmission,
} from "./actions.js";
import { attachmentReader, sourcedAttachment } from "./attachments.js";
import { makeDeliveryManager, scanSelectedRows } from "./delivery.js";
import { openHistory } from "./history.js";
import { parameterEncryption, type EncryptionFor } from "./inputEncryption.js";
import { instanceInputs, type InstanceParameters } from "./instanceInputs.js";
import { subscriptionOwner, subscriptionDrafts } from "./subscriptions.js";
import type { ChangeTarget } from "./handleFields.js";
export type { SubscriptionWriter } from "./subscriptions.js";
export { sharedReadScope } from "./ivm/interests.js";
export type { Projection } from "./ivm/authorized.js";
export { subscriptionFields } from "./subscriptions.js";
import { liveFromStorage, storageInputs } from "./ivm/live.js";
import { installViewPool } from "./ivm/shared.js";
import { maintenanceInterval, scheduleMaintenance } from "./maintenance.js";
import {
    CurrentActionAuthorization,
    CurrentActionCondition,
    receiptScope,
    receiptAccess,
    CurrentQueryAuthorization,
    CurrentExecutionContext,
    policyView,
    policyDependencies,
} from "./policy.js";
import { projectionCheckpoints } from "./policy/changes.js";
import { documentIndexes } from "./policy/indexes.js";
import {
    boundedReader,
    objectResult,
    coverageSelection,
    liveQueryHandler,
    watchObjects,
    queryObjectTypes,
    type QueryReader,
    type QueryWrites,
    planQuery,
    type QueryAdapter,
    type DocumentQuery,
    type MaintainQuery,
} from "./query.js";
import { queryPlanner, validateMaintenance } from "./queryPlanner.js";
import { isExternalAction, resolveRelease, type FunctionResolvers } from "./resolveModule.js";
import {
    revisionBinding,
    revisionHistory,
    OriginalSubmission,
    actionIdentity,
    type RevisionBinding,
} from "./revision.js";
export { resolveRelease, type FunctionResolvers };
export { preflightRelease } from "./resolveModule.js";
import { openUpgrade } from "./upgradeSchedule.js";
export type { RevisionBinding } from "./revision.js";
import { actionReferenceIssues } from "./references.js";
import { compileObjectSubset, compileSubscription } from "./subset.js";
import {
    classifyBackendFailure,
    schemaValidationIssues,
    BackendError,
    ActionReceiptSchema,
    makePropertyDecryption,
} from "./index.js";
import type { DeliveryPolicy } from "./delivery.js";
import type { ActionRequest, ActionReceipt, AttachmentUpload, OntologyBackendService } from "./index.js";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";
import type { attachment } from "@party-stack/ontology-spec/values";
import type {
    AggregateQuery,
    AggregateResult,
    Index,
    Key,
    Query,
    Field,
    ReadStorageTransaction,
    StorageTransaction,
} from "@party-stack/ontology-storage";
import type { BlobStorageOptions, BlobStorageService, ByteInput } from "@party-stack/ontology-storage/blobs";
import type { TablesService } from "@party-stack/ontology-storage/tables";
import type { Scope } from "effect";

export { outboundHandler } from "./operation.js";
export {
    bindInvocation,
    runHandlerQuery,
    CurrentInvocation,
    type HttpDispatch,
    type OntologyView,
    type ReferenceSnapshot,
    type InvocationImport,
    type EgressImport,
    type ValueImport,
    type OpenedEgress,
    type OpenEgress,
} from "./invocation.js";
export interface OwnedReadTransaction {
    readonly metadata?: QueryReader["metadata"];
    /** A function may be allowed extra rows for an aggregate. Opening a child
     * still requires the ordinary principal's grant on the source property. */
    readonly referenceRow?: (
        objectType: string,
        key: Key,
        policy?: OntologyIR
    ) => Effect.Effect<Record<string, unknown> | undefined, BackendError>;
    readonly projectRows?: QueryReader["projectRows"];
    readonly semijoin?: QueryReader["semijoin"];
    readonly aggregate?: (
        objectType: string,
        query: AggregateQuery
    ) => Effect.Effect<AggregateResult | undefined, BackendError>;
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
        query?: Query,
        columns?: readonly string[]
    ): Effect.Effect<readonly { readonly key: Key; readonly value: Record<string, unknown> }[], BackendError>;
}
/** Each operation takes its own short snapshot. Group dependent reads with
 * snapshot. Never hold a snapshot across an external request or a stream. */
export interface FunctionReader extends Pick<OwnedReadTransaction, "get" | "loadSubset" | "referenceRow"> {
    readonly snapshot: import("./invocation.js").InvocationRead;
    readonly attachments?: import("@party-stack/ontology-spec").EffectAttachmentReader<BackendError>;
}
export interface OwnedTransaction extends OwnedReadTransaction {
    /** The action interpreter gets issuance authority only for actions
     * that explicitly declare a subscribe expression. */
    readonly subscribe?: ReturnType<typeof subscriptionDrafts>["subscribe"];
    readonly captureOntologyInputs?: ReturnType<ReturnType<typeof instanceInputs>["create"]>;
    put(objectType: string, value: Record<string, unknown>): Effect.Effect<void, BackendError>;
    /** Update explicit paths without reading or replacing unrelated private fields. */
    patch(
        objectType: string,
        key: Key,
        changes: readonly { readonly path: readonly string[]; readonly value: unknown }[]
    ): Effect.Effect<void, BackendError>;
    delete(objectType: string, key: Key): Effect.Effect<void, BackendError>;
}
import type { Projection } from "./ivm/authorized.js";
export { maintainAuthorizedQuery, maintainProjectedQuery } from "./ivm/authorized.js";
export {
    liveFromStorage,
    maintainFromStorage,
    bufferWrites,
    liveProjection,
    type ObserveInputs,
} from "./ivm/live.js";
export type { QueryMaintenance } from "./ivm/committed.js";
type SelectedDelivery = Required<Pick<OntologyBackendService, "liveQuery">>;
/** Trusted persistence access, never exposed by the public backend/RPC contract. */
export interface OwnedWriteTransaction extends OwnedTransaction {
    /** Insert a batch atomically. An existing key or duplicate aborts the action. */
    append(objectType: string, values: readonly Record<string, unknown>[]): Effect.Effect<void, BackendError>;
}
export interface OwnedStorageTransaction extends OwnedWriteTransaction {
    readonly claimAttachment?: (id: string) => Effect.Effect<void, BackendError>;
    /** A private capability for this authority. Its keys never cross the provider boundary. */
    readonly encryptedValues?: EncryptedValuesService;
    /** The same platform keyring with an independent encryption domain per implementation. */
    readonly encryptedValuesFor?: EncryptionFor;
    /** Declare write intent before reading a contended shared object. */
    get(
        objectType: string,
        key: Key,
        options?: { readonly forUpdate?: boolean }
    ): Effect.Effect<Record<string, unknown> | undefined, BackendError>;
    /** Retention is privileged. Custom action code only receives append. */
    expire(objectType: string, request: Expiration): Effect.Effect<readonly Key[], BackendError>;
    ensureIndex(objectType: string, index: Index): Effect.Effect<void, BackendError>;
}
export interface OwnedStorageService {
    readonly attachments?: OntologyBackendService["attachments"];
    readonly stageAttachment?: (
        id: string,
        input: ByteInput
    ) => Effect.Effect<void, BackendError, Scope.Scope>;
    /** Logical inventory on this runtime. Upper layers use the same scope
     * for private tables and deadline sources as for the domain records. */
    readonly namespace: string;
    /** A private capability for this authority. Its keys never cross the provider boundary. */
    readonly encryptedValues?: EncryptedValuesService;
    /** The same platform keyring with an independent encryption domain per implementation. */
    readonly encryptedValuesFor?: EncryptionFor;
    readonly manageSubscriptions?: NonNullable<ReturnType<typeof subscriptionOwner>>["attach"];
    /** Upper bound on how long a dispatched action can safely be replayed. */
    readonly resultRetentionMs: number;
    readonly ir: OntologyIR;
    /** One dependency filter for scoped and durable observers. A durable
     * checkpoint joins the writer's transaction on the same tables. Ephemeral
     * readers see only successful commits. Use "*" when dependencies are
     * dynamic. Only identities cross this seam. */
    readonly observeWrites: (
        document: QueryDocument | "*",
        listener:
            | { afterCommit: (writes: QueryWrites) => Effect.Effect<void> }
            | {
                  tables: TablesService;
                  inTransaction: (
                      writes: QueryWrites
                  ) => Effect.Effect<void, OntologyStorageError | BackendError>;
              }
    ) => Effect.Effect<void, BackendError, Scope.Scope>;
    readonly projectReplication?: (
        projection: Projection
    ) => Effect.Effect<SelectedDelivery & Required<Pick<OntologyBackendService, "changes">>, BackendError>;
    readonly read: <A, E, R>(
        body: (tx: OwnedReadTransaction) => Effect.Effect<A, E, R>,
        /** Optional public query to index before opening the read snapshot. */
        plan?: { ir: OntologyIR; document: QueryDocument }
    ) => Effect.Effect<A, E | BackendError, R>;
    /** Join an active write on this runtime. The batch, its journal and any
     * dependent invalidations commit with the caller. Failure marks the
     * entire transaction rollback-only, including when caught by the caller. */
    readonly inTransaction: OwnedStorageService["transaction"];
    /** Data changes and their journal batch commit in the same native transaction. */
    readonly transaction: <A, E, R>(
        body: (tx: OwnedStorageTransaction) => Effect.Effect<A, E, R>
    ) => Effect.Effect<A, E | BackendError, R>;
}
/** Opt in independently. The store is trusted with private data. Authorized
 * views always run their own grants and never receive private native results.
 * A supported fragment must have the same result as evaluating it exactly. */
export interface OwnedStoreAdapter extends StoreWrites, Pick<QueryAdapter, "estimateRows" | "indexes"> {
    /** A single transactionally tagged log for all owned types. Optional on
     * first install. The binding keeps its original log across restarts. */
    readonly capture?: StoreCapture;
    /** Plan a physical change before the portable copy path is selected.
     * Only used by the deployment controller. */
    readonly migrations?: ManagedChange;
    /** Optional cheap, synchronous planning hint. A superset cannot answer a projection. */
    readonly supports?: (document: QueryDocument) => Pick<import("./query.js").QuerySupport, "execute">;
    /** Compile without I/O, returning undefined to decline. The returned Effect
     * runs with tx in the same guarded snapshot as all residual work. Bound
     * Tables/SQL effects join it. Failures never start a second plan. */
    readonly execute?: (
        document: QueryDocument,
        settings: NonNullable<Parameters<DocumentQuery>[1]> & {
            readonly tx: OwnedReadTransaction;
            readonly context?: Record<string, unknown>;
        }
    ) => ReturnType<DocumentQuery> | undefined;
    /** Committed results only. Accept the entire document or return undefined.
     * Bind resources in stream scope. The normal retained delivery path still
     * owns entity coverage, cursor leases, and acknowledgement. */
    readonly liveQuery?: MaintainQuery;
}

/** The core's options: rows, actions, journal, receipts and delivery over tables. */
interface OwnedCoreOptions {
    readonly stageAttachment?: OwnedStorageService["stageAttachment"];
    readonly instanceParameters?: InstanceParameters;
    /** A private capability for this authority. Its keys never cross the provider boundary. */
    readonly encryptedValues?: EncryptedValuesService;
    /** The same platform keyring with an independent encryption domain per implementation. */
    readonly encryptedValuesFor?: EncryptionFor;
    readonly indexIdleMs?: number;
    /** Optional storage engine capabilities for this binding. */
    readonly store?: OwnedStoreAdapter;
    /** Per-type row lifetime, independent of journal and receipt retention.
     * Each maintenance pass expires up to 100 rows per configured type. */
    readonly rowRetention?: Readonly<Record<string, { readonly by: string; readonly retainMs: number }>>;
    readonly revisions?: ReturnType<typeof revisionHistory>;
    readonly customActions: ReadonlySet<string>;
    readonly retention: { readonly maxCommits: number; readonly resultRetentionMs: number };

    /** The execution context when a caller supplies none, such as a single-user owner's. */
    readonly context?: Record<string, unknown>;
    readonly namespace: string;
    readonly ir: OntologyIR;
    readonly installation?: Installation;
    readonly installedHistory?: Effect.Success<ReturnType<typeof openHistory>>;
    readonly tables: TablesService;
    /** Reuse an existing authoritative store for this namespace when supplied. */
    readonly blobs?: BlobStorageService;
    /** Explicit authority scope; otherwise use the authenticated partition, or system for trusted unbound calls. */
    readonly actionScope?: string;
    readonly delivery?: DeliveryPolicy;
    /** Cursors behind the retention floor require a fresh snapshot. Set
     * maxCommits to zero at creation for a query and watch only store.
     * Such a store has no replay positions or online upgrade catch-up. */
    readonly history?: { readonly maxCommits?: number; readonly maxAgeMs?: number };
    /** Infinity retains results indefinitely; finite windows bound idempotency. */
    readonly resultRetentionMs?: number;
    readonly externalActions?: Readonly<Record<string, ExternalAction>>;
    readonly mutators: Readonly<
        Record<
            string,
            (tx: OwnedWriteTransaction, invocation: ActionRequest) => Effect.Effect<unknown, BackendError>
        >
    >;
    readonly functions?: Readonly<
        Record<
            string,
            (
                reader: FunctionReader,
                parameters: Record<string, unknown>
            ) => Effect.Effect<unknown, BackendError> | Stream.Stream<unknown, BackendError>
        >
    >;
    readonly attachments?: OntologyBackendService["attachments"];
    readonly encrypted?: OntologyBackendService["encrypted"];
    /** Stage external bytes before opening the object transaction; returned metadata work joins its commit. */
    readonly prepareUploads?: (
        invocation: ActionRequest
    ) => Effect.Effect<Effect.Effect<void, BackendError>, BackendError>;
}
/** A remote provider's promise to replay the original result of a stable request. */
export interface ExternalReceipts {
    /** Stable identity of the remote receipt store. Change when replacing the destination. */
    readonly sourceId: string;
    /** Minimum time for which the destination deduplicates the same request ID and
     * returns the same committed result. Account for transit time and clock skew. */
    readonly resultRetentionMs: number;
}
/** A deployment can bind trusted host code to an action. A local mutation
 * uses the same transaction, authorization and receipts as an action program. */
export type ExternalAction =
    | {
          /** Only durable deliveries with a persisted, time-bounded marker can rely on this.
           * Ordinary clients still see an external action as unsafe to replay. */
          readonly receipts?: ExternalReceipts;
          readonly run: (
              storage: OwnedStorageService,
              request: ActionRequest,
              /** Recheck immediately before sending if any asynchronous preparation intervenes. */
              beforeSend: Effect.Effect<void, BackendError>
          ) => Effect.Effect<unknown, BackendError, Scope.Scope>;
      }
    | {
          readonly mutate: (
              tx: OwnedStorageTransaction,
              request: ActionRequest
          ) => Effect.Effect<
              {
                  readonly result?: unknown;
                  /** Non-durable cleanup, such as revoking a detached credential.
                   * Runs only for a fresh successful commit. Never use for required
                   * delivery. Use a subscription for work that must survive a crash. */
                  readonly afterCommit?: (storage: OwnedStorageService) => Effect.Effect<void, BackendError>;
              },
              BackendError
          >;
      };

interface OwnedCoreService extends OntologyBackendService {
    readonly externalReceipts?: ReadonlyMap<string, ExternalReceipts>;
    readonly instanceInputs?: ReturnType<typeof instanceInputs>["read"];
    readonly storage: OwnedStorageService;
}
const selectionIdentity = Table.make<unknown>({ name: "delivery-selection" });
const fault = (operation: string, kind: BackendError["kind"], message: string, cause?: unknown) =>
    new BackendError({
        operation,
        kind,
        message,
        retryable: false,
        ...(operation === "applyAction" &&
            kind === "NotImplemented" && { actionOutcome: "not-committed" as const }),
        cause: cause === undefined ? undefined : Redacted.make(cause),
    });
const boundary = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError((error) => classifyBackendFailure("storage", error)));
interface StoredReceipt {
    readonly access?: string;
    readonly fingerprint: string;
    readonly revision?: string;
    readonly custom?: boolean;
    readonly receipt: ActionReceipt;
    readonly completedAt: number;
}
const ReceiptSchema = Schema.Struct({
    access: Schema.optional(Schema.String),
    revision: Schema.optional(Schema.String),
    custom: Schema.optional(Schema.Boolean),
    fingerprint: Schema.String,
    receipt: ActionReceiptSchema,
    completedAt: Schema.Finite,
});
/**
 * The authoritative core: atomic mutation batches, durable receipts and a pull journal over
 * tables. The outer constructor registers its maintenance once.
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
    const model =
        options.installation?.model ??
        (yield* boundary(
            makeStorageModel({ namespace: options.namespace, ir: options.ir, schemas: objectSchemas })
        ));
    // The backend owns the default context. An authenticated request always wins.
    const withHandlerContext = <A, E>(effect: Effect.Effect<A, E>) =>
        options.context
            ? Effect.flatMap(CurrentExecutionContext, (current) =>
                  current === undefined
                      ? Effect.provideService(effect, CurrentExecutionContext, options.context)
                      : effect
              )
            : effect;
    const storage = makeOntologyStorage(model, options.tables, {
        blobs: options.blobs,
        writes: options.store,
    });
    const tables = options.tables;
    const store = options.store;
    const supports = (document: QueryDocument) => ({
        execute: store?.supports?.(document).execute ?? "exact",
        watch: "unsupported" as const,
    });
    const planner = queryPlanner({
        supports,
        estimateRows: store?.estimateRows,
        indexes: store?.indexes,
    });
    const maintain = store?.liveQuery && validateMaintenance(options.ir, store.liveQuery);
    // Guard the binding before acquiring the stream and on each emission.
    // No SQL transaction is held open while the stream waits for a write.
    const nativeLive: MaintainQuery | undefined =
        maintain &&
        ((document, settings) => {
            const stream = maintain(document, settings);
            if (!stream) return;
            const check = boundary(storage.read(() => Effect.void));
            return Stream.unwrap(
                Effect.gen(function* () {
                    yield* check;
                    const context = (yield* CurrentExecutionContext) ?? options.context;
                    return stream.pipe(
                        Stream.provideService(CurrentExecutionContext, context),
                        Stream.tap(() => check)
                    );
                })
            );
        });
    const deliveries = yield* makeDeliveryManager({ tables, namespace: options.namespace });
    yield* Effect.try({
        try: () => ontologyDefinitionContractSignature(options.ir),
        catch: (cause) => fault("definition", "InvalidConfiguration", "Invalid ontology definition.", cause),
    });
    const schemaHash = yield* boundary(ontologyDefinitionContractHash(options.ir));
    const { maxCommits, resultRetentionMs } = options.retention;
    const receiptKey = (id: string, scope?: string, legacy = false) =>
        JSON.stringify([
            options.actionScope ?? (legacy ? "system" : (scope ?? "system")),
            ...(scope === undefined ? [] : [scope]),
            id,
        ]);
    const receipts = Table.make<StoredReceipt>({
        name: JSON.stringify(["backend", options.namespace, "receipts"]),
        codec: {
            encode: (value) => Schema.encodeSync(ReceiptSchema)(value),
            decode: (value) => Schema.decodeUnknownSync(ReceiptSchema)(value) as StoredReceipt,
        },
    });
    const generation = options.installation?.state.dataGeneration ?? 0;
    const history =
        options.installedHistory ??
        (yield* boundary(
            storage.transaction(() =>
                openHistory({
                    tables,
                    model,
                    generation,
                    maxCommits,
                    maxAgeMs: options.history?.maxAgeMs,
                    capture: store?.capture,
                })
            )
        ));
    const { current, cursor, source } = history;
    const replay = maxCommits !== 0;
    const wakes = yield* PubSub.sliding<void>(1);
    yield* Effect.addFinalizer(() => PubSub.shutdown(wakes));
    const changesWatch = PubSub.subscribe(wakes).pipe(Effect.map(Stream.fromSubscription));
    const projections = projectionCheckpoints({
        tables,
        namespace: options.namespace,
        delivery: options.delivery,
        current,
        wakes: changesWatch,
        dirty: history.dirty,
    });
    const object = (name: string) => {
        const store = model.objects[name];
        return store
            ? Effect.succeed(store)
            : Effect.fail(fault("object", "InvalidRequest", `Unknown object type ${JSON.stringify(name)}.`));
    };
    const read = (native: ReadStorageTransaction): OwnedReadTransaction => ({
        metadata: native.metadata
            ? (...args) => boundary(native.metadata!(...args))
            : options.attachments?.metadata,
        get: (name, key) => boundary(Effect.flatMap(object(name), (store) => native.get(store, key))),
        loadSubset: (name, query, columns) =>
            boundary(
                Effect.flatMap(object(name), (store) =>
                    columns && native.project
                        ? native.project(store, query ?? {}, columns)
                        : native.query(store, query)
                )
            ),
        ...(native.projectRows && { projectRows: (...args) => boundary(native.projectRows!(...args)) }),
        ...(native.semijoin && { semijoin: (...args) => boundary(native.semijoin!(...args)) }),
        ...(native.aggregate && {
            aggregate: (name: string, query: AggregateQuery) =>
                boundary(Effect.flatMap(object(name), (store) => native.aggregate!(store, query))),
        }),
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
    const instances = instanceInputs(
        options.ir,
        tables,
        options.namespace,
        options.instanceParameters,
        read(storage),
        generation
    );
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
            claimAttachment: options.blobs
                ? (id) =>
                      boundary(
                          Effect.gen(function* () {
                              const roots = options.blobs!.in(tables);
                              yield* roots.requireBytes([id]);
                              yield* roots.bindRemoteId(id, id);
                          })
                      )
                : undefined,
            encryptedValues: options.encryptedValues,
            encryptedValuesFor: options.encryptedValuesFor,
            append: (name, values) =>
                boundary(
                    Effect.gen(function* () {
                        const store = yield* object(name);
                        const rows = yield* native.append(store, values);
                        for (const { key, value } of rows)
                            changes.set(JSON.stringify([name, key]), {
                                kind: "put",
                                objectType: name,
                                key,
                                value,
                            });
                    })
                ).pipe(gate.withPermits(1)),
            expire: (name, request) =>
                boundary(
                    Effect.gen(function* () {
                        const store = yield* object(name);
                        const keys = yield* native.expire(store, request);
                        for (const key of keys)
                            changes.set(JSON.stringify([name, key]), {
                                kind: "delete",
                                objectType: name,
                                key,
                            });
                        return keys;
                    })
                ).pipe(gate.withPermits(1)),
            ensureIndex: (name, index) =>
                boundary(Effect.flatMap(object(name), (store) => native.ensureIndex(store, index))),
            ...read(native),
            get: (name, key, options) =>
                boundary(Effect.flatMap(object(name), (store) => native.get(store, key, options))),
            patch: (name, key, patches) =>
                boundary(
                    Effect.gen(function* () {
                        const store = yield* object(name);
                        let value = yield* native.get(store, key, { forUpdate: true });
                        if (!value) return yield* fault("patch", "NotFound", "Object not found.");
                        for (const patch of patches) {
                            if (!patch.path.length)
                                return yield* fault(
                                    "patch",
                                    "InvalidRequest",
                                    "Patch paths cannot be empty."
                                );
                            value = yield* Effect.try({
                                try: () => patchAtPath(value!, patch.path, patch.value),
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
    const append = (
        native: ReadStorageTransaction,
        changes: ReadonlyMap<string, ChangeTarget>,
        operationId?: string
    ) => history.append(changes, read(native).get, operationId);
    // Remember prepared indexes between maintenance passes. Keep the set bounded
    // by the declared fields, never by query literals. An aborted build
    // must not make a future read skip preparation.
    const preparedIndexes = new Set<string>();
    const prepareIndexes = Effect.fnUntraced(function* (
        requests: readonly { objectType: string; index: Index }[]
    ) {
        const groups = new Map<string, Map<string, Index>>();
        for (const { objectType, index } of requests) {
            if (!model.objects[objectType]) continue;
            const id = JSON.stringify([objectType, index.name]);
            if (preparedIndexes.has(id)) continue;
            const group = groups.get(objectType) ?? new Map<string, Index>();
            group.set(id, index);
            groups.set(objectType, group);
        }
        // A nested read (for example an earlier revision) must share the parent
        // snapshot. Optional physical work can wait until the next top-level read.
        if (!groups.size || (yield* transactionMode(tables))) return;
        // Automatic indexes are independent hints. Keep the table-wide
        // lock for backfill local to one object type. A concurrent writer
        // can touch the same tables in the reverse of query traversal.
        for (const [objectType, group] of groups) {
            yield* boundary(
                storage.transaction((tx) =>
                    Effect.forEach(
                        group.values(),
                        (index) => tx.ensureIndex(model.objects[objectType]!, index, { automatic: true }),
                        { discard: true }
                    )
                )
            );
            for (const id of group.keys()) preparedIndexes.add(id);
        }
    });
    const prepareSubsets = (subsets: readonly import("./subset.js").CompiledSubset[]) =>
        prepareIndexes(
            subsets.flatMap(({ objectType, query }) => {
                const store = model.objects[objectType];
                return store
                    ? indexesForQuery(query ?? {}, options.ir, store.definition).map((index) => ({
                          objectType,
                          index,
                      }))
                    : [];
            })
        );
    // Keep this separate from the change log. Journal-free stores and custom
    // capture both have the same atomic write boundary. No row values escape it.
    const subscriptions = subscriptionOwner(options.ir, tables);
    const observers = new Set<{
        types?: Set<string>;
        invalidate: (writes: QueryWrites) => Effect.Effect<void, OntologyStorageError | BackendError>;
    }>();
    const invalidateWrites = Effect.fnUntraced(function* (changes: ReadonlyMap<string, ChangeTarget>) {
        if (!changes.size || !observers.size) return;
        const writes = Array.from(changes.values(), ({ objectType, key }) => ({ objectType, key }));
        for (const { types, invalidate } of observers) {
            const matching = types ? writes.filter(({ objectType }) => types.has(objectType)) : writes;
            if (matching.length) yield* boundary(invalidate(matching));
        }
    });
    const notifyWrites = Effect.asVoid(PubSub.publish(wakes, undefined));
    const write = <A, E, R>(
        native: StorageTransaction,
        body: (tx: OwnedStorageTransaction) => Effect.Effect<A, E, R>
    ) =>
        Effect.gen(function* () {
            const { tx, changes } = mutation(native);
            const value = yield* body(tx);
            if (subscriptions && changes.size)
                yield* boundary(subscriptions.reconcile(read(native), changes));
            if (changes.size) {
                yield* instances.reconcile(changes);
                if (replay) yield* boundary(append(native, changes));
                if (observers.size) yield* invalidateWrites(changes);
                yield* afterCommit(tables, notifyWrites);
            }
            return value;
        });

    const trustedStorage: OwnedStorageService = {
        attachments: options.attachments,
        stageAttachment: options.stageAttachment,
        namespace: options.namespace,
        encryptedValues: options.encryptedValues,
        encryptedValuesFor: options.encryptedValuesFor,
        manageSubscriptions: subscriptions?.attach,
        inTransaction: (body) =>
            Effect.gen(function* () {
                if ((yield* transactionMode(tables)) !== "readwrite")
                    return yield* fault(
                        "inTransaction",
                        "InvalidConfiguration",
                        "An active write in the same runtime is required."
                    );
                return yield* write(storage, body).pipe(
                    // The outer action can catch typed failures. Its writes may no
                    // longer commit once a participant failed halfway through.
                    Effect.onError(() => beforeCommit(tables, Effect.fail("Joined ontology write failed.")))
                );
            }).pipe(
                Effect.mapError((error) =>
                    error instanceof OntologyStorageError ? classifyBackendFailure("storage", error) : error
                )
            ),
        resultRetentionMs,
        observeWrites: (document, listener) =>
            Effect.gen(function* () {
                if ("tables" in listener && listener.tables !== tables)
                    return yield* fault(
                        "observeWrites",
                        "InvalidConfiguration",
                        "The observer must share its writer's runtime."
                    );
                yield* Effect.acquireRelease(
                    Effect.sync(() => {
                        // A grant can depend on rows outside the query. Include every
                        // grant path to its sources, including conditional and nested
                        // reads, without waking on unrelated policy roots. An unknown
                        // dependency still observes every write.
                        const roots = document === "*" ? undefined : queryObjectTypes(options.ir, document);
                        const types = options.ir.policy
                            ? roots?.flatMap((type) => policyDependencies(options.ir, type))
                            : roots;
                        // A bound user reference adds a guard even to a contract with
                        // no authored policy. Deleting that account must wake open views.
                        const account = userObjectName(options.ir);
                        if (account && types) types.push(account);
                        const invalidate =
                            "inTransaction" in listener
                                ? listener.inTransaction
                                : (writes: QueryWrites) => afterCommit(tables, listener.afterCommit(writes));
                        const observer = { types: types && new Set(types), invalidate };
                        observers.add(observer);
                        return observer;
                    }),
                    (observer) =>
                        Effect.sync(() => {
                            observers.delete(observer);
                        })
                );
            }),
        ir: options.ir,
        projectReplication: !replay
            ? undefined
            : (projection) =>
                  Effect.gen(function* () {
                      const projectedHash = yield* boundary(
                          ontologyDefinitionContractHash(projection.visible)
                      );
                      const policyHash = yield* boundary(ontologyDefinitionContractHash(projection.ir));
                      // Scope every retained frame and ACK to the entire bound policy
                      // and principal. A cache partition may omit roles or grants.
                      const binding = yield* boundary(
                          digestBytes({
                              type: "application/json",
                              stream: Stream.make(
                                  new TextEncoder().encode(
                                      selectionIdentity.encode([
                                          source,
                                          ...(generation ? [generation] : []),
                                          policyHash,
                                          projection.context,
                                          projectedHash,
                                      ])
                                  )
                              ),
                          })
                      );
                      return {
                          ...selectedDelivery(binding, projectedHash, projection),
                          changes: projections.bind(
                              binding,
                              { ir: projection.ir, ...read(storage) },
                              projection.visible,
                              projection.context
                          ),
                      };
                  }),
        read: (body, plan) =>
            (plan ? prepareIndexes(documentIndexes(plan.ir, plan.document)) : Effect.void).pipe(
                Effect.andThen(storage.read((native) => body(read(native)))),
                Effect.mapError((error) =>
                    error instanceof OntologyStorageError ? classifyBackendFailure("storage", error) : error
                )
            ),
        transaction: (body) =>
            storage
                .transaction((native) => write(native, body))
                .pipe(
                    Effect.mapError((error) =>
                        error instanceof OntologyStorageError
                            ? classifyBackendFailure("storage", error)
                            : error
                    )
                ),
    };
    yield* installViewPool(
        trustedStorage,
        storageInputs(trustedStorage),
        Effect.map(transactionMode(tables), Boolean)
    );
    const prepare = Effect.fn("OwnedBackend.prepare")(function* (invocation: ActionRequest) {
        const authorization = yield* CurrentActionAuthorization;
        const parameterSchema = authorization
            ? authorization.parameterSchemas[invocation.name]
            : schemas.actionParameterSchemas[invocation.name];
        if (!parameterSchema) return yield* fault("applyAction", "InvalidRequest", "Unknown action type.");
        if (!Object.hasOwn(options.mutators, invocation.name) && !atomic.has(invocation.name))
            return yield* fault(
                "applyAction",
                "NotImplemented",
                `No action implementation for ${JSON.stringify(invocation.name)}.`
            );
        if (!invocation.id)
            return yield* fault("applyAction", "InvalidRequest", "Actions require a stable invocation ID.");
        // A gateway can forward materialized bindings. Receipt identity covers
        // only caller input. Authorization binds these fields inside the write.
        const bound = authorization?.projection?.ir.policy?.actions?.find(
            (a) => a.actionType === invocation.name
        )?.bind;
        const supplied = bound?.length
            ? Object.fromEntries(
                  Object.entries(invocation.parameters).filter(
                      ([key]) => !bound.some((b) => b.parameter === key)
                  )
              )
            : invocation.parameters;
        const encodedParameters = yield* Schema.encodeEffect(
            Schema.toCodecJson(Schema.toEncoded(parameterSchema)),
            { onExcessProperty: "error" }
        )(supplied).pipe(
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
        const requested = yield* OriginalSubmission;
        const original =
            requested?.installation === options.installation && requested?.id === invocation.id
                ? requested
                : undefined;
        const identity = {
            access: authorization?.access ?? (options.context && receiptAccess(options.context)),
            revision: original?.revision ?? options.installation?.state.revision,
            fingerprint: actionIdentity(
                original?.name ?? invocation.name,
                original?.encoded ?? encodedParameters,
                attachmentIdentity,
                invocation.replay
            ),
            ...(options.customActions.has(invocation.name) && { custom: true }),
        };
        const key = receiptKey(invocation.id, authorization?.scope);
        const legacyKey = receiptKey(invocation.id, authorization?.scope, true);
        return {
            invocation,
            identity,
            receiptKey: key,
            legacyReceiptKey: key === legacyKey ? undefined : legacyKey,
        };
    });
    type PreparedAction = Effect.Success<ReturnType<typeof prepare>>;
    const retained = (previous: StoredReceipt, prepared: PreparedAction) => {
        const matches =
            options.revisions?.matches(previous, prepared.identity) ??
            previous.fingerprint === prepared.identity.fingerprint;
        if (!matches)
            return Effect.fail(
                fault(
                    "applyAction",
                    "Conflict",
                    "An invocation ID was reused with different parameters or an incompatible action."
                )
            );
        if (previous.access !== prepared.identity.access) {
            // Acknowledging the same write must neither execute it twice nor
            // replay data made visible under a previous set of claims.
            return Effect.succeed({
                operationId: previous.receipt.operationId,
                outcome: previous.receipt.outcome,
            } satisfies ActionReceipt);
        }
        if (options.installation && previous.revision !== options.installation.state.revision) {
            // The old cursor and target names cannot acknowledge writes under a
            // different layout. Ask the receiver for a conservative read-back.
            const {
                cursor: _cursor,
                affected: _affected,
                affectedComplete: _complete,
                ...receipt
            } = previous.receipt;
            return Effect.succeed(receipt);
        }
        return Effect.succeed(previous.receipt);
    };
    // Avoid walking large parameter trees on actions without file checks.
    const declarations = new Map(options.ir.types.map((type) => [type.name, type.type]));
    const checkedFiles = new Map(
        options.ir.actionTypes.map((action) => [
            action.name,
            action.parameters.filter((parameter) =>
                [...handleTypes(parameter.type, declarations)].some(
                    (t) => t.kind === "attachment" && t.value.checks?.length
                )
            ),
        ])
    );
    const authorizeAction = Effect.fnUntraced(function* (
        reader: OwnedReadTransaction,
        invocation: ActionRequest,
        action: OntologyIR["actionTypes"][number]
    ) {
        const condition = yield* CurrentActionCondition;
        if (condition?.operationId === invocation.id) {
            if (condition.storage !== trustedStorage)
                return yield* fault(
                    "applyAction",
                    "Forbidden",
                    "The transaction belongs to a different installation."
                );
            yield* condition.check;
        }
        const authorize = yield* CurrentActionAuthorization;
        const authorization = authorize ? yield* authorize.apply(reader, invocation) : undefined;
        const permittedRead = authorization?.read ?? reader;
        const parameters = yield* validateActionSubmission({
            ir: options.ir,
            action,
            schemas,
            read: permittedRead,
            context: (yield* CurrentExecutionContext) ?? options.context,
            request: authorization ? { ...invocation, parameters: authorization.parameters } : invocation,
        });
        // Validate the authoritative bytes at each parameter position, even
        // if a client supplied a different type or an unconstrained upload.
        for (const parameter of checkedFiles.get(action.name) ?? [])
            for (const { attachment, target } of collectParameterAttachments(
                options.ir,
                parameter.type,
                parameters[parameter.name]
            )) {
                if (!target.checks?.length) continue;
                if (!reader.metadata)
                    return yield* fault("applyAction", "NotImplemented", "Metadata unavailable.");
                const info = yield* reader.metadata(attachment, { select: attachmentCheckFields(target) });
                const reason = attachmentConstraintFailure(info, target);
                if (reason) return yield* fault("applyAction", "ValidationFailed", reason);
            }
        return { parameters, permittedRead };
    });
    const actionResult = Effect.fnUntraced(function* (
        invocation: ActionRequest,
        returned: unknown,
        outcome: "unknown" | "not-committed"
    ) {
        const resultSchema = schemas.actionReturnSchemas[invocation.name];
        const result = resultSchema
            ? yield* Schema.encodeEffect(Schema.toCodecJson(resultSchema))(returned).pipe(
                  Effect.mapError(
                      (cause) =>
                          new BackendError({
                              operation: "applyAction.result",
                              kind: "InvalidResponse",
                              retryable: false,
                              actionOutcome: outcome,
                              message: "Action result does not match its definition.",
                              cause: Redacted.make(cause),
                          })
                  )
              )
            : undefined;
        return { resultSchema, result };
    });
    const external = new Map<string, Extract<ExternalAction, { run: unknown }>["run"]>();
    const atomic = new Map<string, Extract<ExternalAction, { mutate: unknown }>["mutate"]>();
    const externalReceipts = new Map<string, ExternalReceipts>();
    for (const [name, binding] of Object.entries(options.externalActions ?? {})) {
        if ("run" in binding) {
            external.set(name, binding.run);
            if (binding.receipts) externalReceipts.set(name, { ...binding.receipts });
        } else atomic.set(name, binding.mutate);
    }
    const handoff = Effect.fn("OwnedBackend.externalAction")(function* (
        invocation: ActionRequest,
        run: Extract<ExternalAction, { run: unknown }>["run"]
    ) {
        if (yield* transactionMode(tables))
            return yield* fault(
                "applyAction",
                "InvalidRequest",
                "An external action cannot join an open transaction."
            );
        if (invocation.attachmentUploads?.length)
            return yield* fault(
                "applyAction",
                "InvalidRequest",
                "Stage attachments before an external action."
            );
        if (!invocation.id)
            return yield* fault("applyAction", "InvalidRequest", "Actions require a stable invocation ID.");
        const action = options.ir.actionTypes.find((a) => a.name === invocation.name);
        if (!action) return yield* fault("applyAction", "InvalidRequest", "Unknown action type.");
        // Check the caller's grant, references and any subscription condition
        // together. Release every database lock before entering provider code.
        const parameters = yield* trustedStorage.read((reader) =>
            Effect.map(authorizeAction(reader, invocation, action), (result) => result.parameters)
        );
        const condition = yield* CurrentActionCondition;
        const beforeSend =
            condition?.operationId === invocation.id
                ? (condition.beforeRedelivery ?? Effect.void)
                : Effect.void;
        yield* beforeSend;
        const returned = yield* withHandlerContext(
            Effect.scoped(run(trustedStorage, { ...invocation, parameters }, beforeSend))
        );
        const { resultSchema, result } = yield* actionResult(invocation, returned, "unknown");
        return {
            operationId: invocation.id,
            outcome: "committed" as const,
            ...(resultSchema ? { result } : {}),
        };
    });
    const invokeIn = Effect.fnUntraced(function* (
        native: StorageTransaction,
        prepared: PreparedAction,
        commitUploads: Effect.Effect<void, BackendError>,
        creator: Parameters<typeof subscriptionDrafts>[0],
        joined = false
    ) {
        const { invocation } = prepared;
        const action = options.ir.actionTypes.find((candidate) => candidate.name === invocation.name);
        const mutator = Object.hasOwn(options.mutators, invocation.name)
            ? options.mutators[invocation.name]
            : undefined;
        const provider = atomic.get(invocation.name);
        if (!action || (!mutator && !provider))
            return yield* fault(
                "applyAction",
                "NotImplemented",
                `No action implementation for ${JSON.stringify(invocation.name)}.`
            );
        if (!invocation.id)
            return yield* fault("applyAction", "InvalidRequest", "Actions require a stable invocation ID.");
        const previous =
            (yield* tables.get(receipts, prepared.receiptKey, { forUpdate: true })) ??
            (prepared.legacyReceiptKey
                ? yield* tables.get(receipts, prepared.legacyReceiptKey, { forUpdate: true })
                : undefined);
        if (previous && previous.completedAt > (yield* Clock.currentTimeMillis) - resultRetentionMs) {
            return { receipt: yield* retained(previous, prepared), changed: false };
        }
        const { parameters, permittedRead } = yield* authorizeAction(read(native), invocation, action);
        const { tx, changes } = mutation(native);
        const issuance = subscriptions && subscriptionDrafts(creator);
        const request = { ...invocation, parameters };
        const outcome = provider
            ? yield* withHandlerContext(provider(tx, request))
            : {
                  result: yield* withHandlerContext(
                      mutator!(
                          {
                              ...permittedRead,
                              subscribe: issuance?.subscribe,
                              captureOntologyInputs: options.instanceParameters?.size
                                  ? instances.create(permittedRead)
                                  : undefined,
                              put: tx.put,
                              patch: tx.patch,
                              delete: tx.delete,
                              append: tx.append,
                          },
                          request
                      )
                  ),
              };
        if (joined && outcome.afterCommit)
            return yield* fault(
                "applyAction",
                "InvalidRequest",
                "An action with external cleanup requires its own commit."
            );
        const { resultSchema, result } = yield* actionResult(invocation, outcome.result, "not-committed");
        yield* commitUploads;
        if (subscriptions) yield* boundary(subscriptions.reconcile(read(native), changes, issuance?.drafts));
        yield* instances.reconcile(changes);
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
            ...(replay && { cursor: yield* append(native, changes, invocation.id) }),
        };
        if (observers.size) yield* invalidateWrites(changes);
        yield* tables.put(receipts, prepared.receiptKey, {
            ...prepared.identity,
            receipt,
            completedAt: yield* Clock.currentTimeMillis,
        });
        return {
            receipt,
            changed: true,
            cleanup: outcome.afterCommit,
        };
    });
    yield* boundary(
        tables.transaction((tx) =>
            Effect.gen(function* () {
                yield* instances.initialize;
                yield* tx.ensureIndex(receipts, { name: "completedAt", field: field("completedAt") });
                if (replay) yield* projections.ensureIndexes;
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
            return yield* history.hasGarbage(now);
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
                          yield* history.collect(now);
                      })
                  )
                : Effect.void
        )
    );
    function selectedDelivery(binding: string, contract: string, projection?: Projection): SelectedDelivery {
        return {
            liveQuery: liveQueryHandler(projection ? undefined : nativeLive, {
                acknowledge: { committed: (position) => deliveries.acknowledge(position, binding) },
                open: Effect.fnUntraced(function* (document, { delivery: { client, policy, resume } }) {
                    if (client)
                        return yield* new BackendError({
                            operation: "liveQuery",
                            kind: "NotImplemented",
                            message: "This source has no speculative clients.",
                            retryable: false,
                        });
                    const { subsets } = yield* compileSubscription(
                        projection?.visible ?? options.ir,
                        document,
                        projection ? projection.visibleContext : yield* CurrentExecutionContext
                    );
                    yield* prepareSubsets(subsets);
                    return yield* deliveries.open({
                        policy: { ...options.delivery, ...policy },
                        resume,
                        binding,
                        revalidateOnResume: !!projection,
                        identity: selectionIdentity.encode(subsets),
                        changes: changesWatch,
                        capture: (_tx, emit) =>
                            boundary(
                                Effect.gen(function* () {
                                    // All roots share one read transaction. Diff only authorized
                                    // rows so a policy dependency can add, redact or remove an
                                    // unchanged object. Never send private journal positions.
                                    const view =
                                        projection &&
                                        (yield* policyView(
                                            { ir: projection.ir, ...read(storage) },
                                            projection.context
                                        ));
                                    for (const subset of subsets) {
                                        const store = yield* object(subset.objectType);
                                        const publish = (row: { key: Key; value: Record<string, unknown> }) =>
                                            emit({ kind: "base", objectType: subset.objectType, ...row });
                                        if (view) {
                                            // One grant evaluation per root. Paged evaluation of a
                                            // residual policy would repeat all grants for every page.
                                            for (const row of yield* view.tx.loadSubset(
                                                subset.objectType,
                                                subset.query
                                            ))
                                                yield* publish(row);
                                        } else
                                            yield* scanSelectedRows(
                                                (query) => boundary(storage.query(store, query)),
                                                subset.query,
                                                publish
                                            );
                                    }
                                    const revision = projection ? undefined : yield* current;
                                    return {
                                        sourceId: source,
                                        schemaHash: contract,
                                        generation: 1,
                                        ...(revision === undefined
                                            ? { retention: "selection" as const, revision: 0 }
                                            : { revision: revision + 1, cursor: cursor(revision) }),
                                        coverage: subsets.map((subset) => ({ subset, complete: true })),
                                    };
                                })
                            ),
                    });
                }),
            }),
        };
    }
    const policies = Object.entries(options.rowRetention ?? {});
    if (policies.length)
        yield* prepareSubsets(
            policies.map(([objectType, { by }]) => ({
                objectType,
                query: { orderBy: [{ field: field(by) }] },
            }))
        );
    const expireRows = Effect.gen(function* () {
        if (!policies.length) return;
        const now = yield* Clock.currentTimeMillis;
        for (const [type, { by, retainMs }] of policies) {
            const cutoff = now - retainMs;
            if (cutoff < -8640000000000000) continue;
            yield* trustedStorage.transaction((tx) =>
                tx.expire(type, {
                    by,
                    before: Temporal.Instant.fromEpochMilliseconds(cutoff),
                    limit: 100,
                })
            );
        }
    });
    const sweepIndexes = indexSweep(
        JSON.stringify(["owned", options.namespace]),
        Array.from(compiledModel(model).stores, ([object, store]) => [object.name, store.table] as const),
        options.indexIdleMs
    );
    const maintainIndexes = boundary(storage.transaction(() => sweepIndexes(tables))).pipe(
        // A different owner can also retire an index. Revalidate on the
        // next demand, never on every read or during the sweep itself.
        Effect.tap(() => Effect.sync(() => preparedIndexes.clear()))
    );
    const maintenance = expireRows.pipe(
        Effect.andThen(maintainIndexes),
        Effect.andThen(collectGarbage),
        Effect.andThen(replay ? deliveries.collectGarbage : Effect.void),
        Effect.andThen(replay ? projections.collectGarbage : Effect.void),
        Effect.asVoid
    );
    // Construct a reader without starting storage. Authorization that depends
    // on a row runs in the same snapshot as every query that needs the row.
    const prepareFunction = Effect.fnUntraced(function* (
        name: string,
        parameters: Record<string, unknown>,
        streaming: boolean
    ) {
        const handler = options.functions?.[name];
        const definition = options.ir.functions.find((candidate) => candidate.name === name);
        if (!definition) return yield* fault("query", "InvalidRequest", "Unknown function.");
        if ((definition.returnType.kind === "stream") !== streaming)
            return yield* fault(
                "executeFunction",
                "InvalidRequest",
                streaming ? "Expected a streaming function." : "Use a stream to call this function."
            );
        if (!handler || !Object.hasOwn(options.functions!, name))
            return yield* fault(
                "query",
                "NotImplemented",
                `No query implementation for ${JSON.stringify(name)}.`
            );
        const parsed = yield* Schema.decodeUnknownEffect(
            Schema.toEncoded(schemas.functionParameterSchemas[name]!)
        )(parameters).pipe(
            Effect.mapError(() =>
                fault("query", "ValidationFailed", "Query parameters do not match their definition.")
            )
        );
        // Installed code can be superseded without changing its schema. Check the
        // generation before running any handler, including pure HTTP calls. The
        // short metadata read ends before the handler starts.
        if (options.installation) yield* boundary(storage.read(() => Effect.void));
        const authorize = yield* CurrentQueryAuthorization;

        let active = true;
        yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
                active = false;
            })
        );
        const snapshot: FunctionReader["snapshot"] = (body) =>
            Effect.suspend(() => {
                if (!active)
                    return Effect.fail(
                        fault("executeFunction", "SessionExpired", "This function has returned.")
                    );
                return boundary(
                    storage.read((native) => {
                        const reader = read(native);
                        return authorize
                            ? Effect.flatMap(authorize.read(reader, name, parsed), body)
                            : body(reader);
                    })
                );
            });
        const reader: FunctionReader = {
            snapshot,
            attachments: attachmentReader(
                options.attachments,
                yield* Effect.scope,
                sourcedAttachment(options.ir, snapshot)
            ),
            get: (type, key) => snapshot((tx) => tx.get(type, key)),
            loadSubset: (...args) => snapshot((tx) => tx.loadSubset(...args)),
            referenceRow: (type, key, policy) =>
                snapshot((tx) => (tx.referenceRow ? tx.referenceRow(type, key, policy) : tx.get(type, key))),
        };
        const run = yield* Effect.try({
            try: () => handler(reader, parsed),
            catch: (error) => classifyBackendFailure("executeFunction", error),
        });
        const validate = (value: unknown) =>
            Schema.decodeUnknownEffect(Schema.toEncoded(schemas.functionReturnSchemas[name]!))(value).pipe(
                Effect.mapError(() =>
                    fault("executeFunction", "Internal", "Function result does not match its definition.")
                )
            );
        return { run, validate };
    });
    const capabilities = options.ir.actionTypes.map((action) => {
        const access = options.customActions.has(action.name)
            ? undefined
            : actionEffects(options.ir, action).access;
        return {
            name: action.name,
            supportsIdempotency: !external.has(action.name),
            validate: true,
            resolveParameters: true,
            ...(access && { access }),
        };
    });
    const actionCapabilities = external.size || capabilities.some((a) => a.access) ? capabilities : undefined;
    return {
        name: "owned",
        networks: [],
        storage: trustedStorage,
        ...(options.instanceParameters?.size && { instanceInputs: instances.read }),
        sourceId: source,
        maintenance,
        supportsIdempotency: !external.size,
        ...(externalReceipts.size && { externalReceipts }),
        ...(actionCapabilities && { actionCapabilities }),
        // An owned reader can plan a complete document in one transaction,
        // even with no native document executor. Its Tables may still execute
        // joins, projections and grouped fragments inside that snapshot.
        supports,
        ...(replay
            ? selectedDelivery(
                  JSON.stringify([source, schemaHash, ...(generation ? [generation] : [])]),
                  schemaHash
              )
            : { watch: watchObjects(() => changesWatch) }),

        execute: Effect.fn("OwnedBackend.execute")(function* (document, settings) {
            const context = yield* CurrentExecutionContext;
            if (settings?.coverage) {
                const request = yield* coverageSelection(document, settings);
                const snapshot = yield* boundary(
                    Effect.gen(function* () {
                        const subset = yield* compileObjectSubset(options.ir, request, context);
                        yield* prepareSubsets([subset]);
                        return yield* storage.read((native) =>
                            Effect.gen(function* () {
                                const rows = yield* boundedReader(
                                    { ir: options.ir, loadSubset: read(native).loadSubset },
                                    settings?.readLimits
                                ).loadSubset(subset.objectType, subset.query);
                                return {
                                    rows,
                                    complete: true,
                                    ...(replay && { cursor: cursor(yield* current) }),
                                };
                            })
                        );
                    })
                );
                return objectResult(snapshot);
            }
            // Offer roots before taking a storage lock or building indexes.
            // This binding belongs to one execution. The operations are lazy,
            // so providers can compose them while choosing a plan.
            let snapshot: OwnedReadTransaction | undefined;
            const bound = Effect.suspend(() =>
                snapshot
                    ? Effect.succeed(snapshot)
                    : Effect.fail(fault("query", "InvalidRequest", "The query snapshot is closed."))
            );
            const tx: OwnedReadTransaction = {
                metadata: (...args) =>
                    Effect.flatMap(
                        bound,
                        (reader) =>
                            reader.metadata?.(...args) ??
                            Effect.fail(fault("query", "NotImplemented", "Metadata unavailable."))
                    ),
                get: (...args) => Effect.flatMap(bound, (read) => read.get(...args)),
                loadSubset: (...args) => Effect.flatMap(bound, (read) => read.loadSubset(...args)),
                projectRows: (...args) =>
                    Effect.flatMap(bound, (read) => read.projectRows?.(...args) ?? Effect.succeed(undefined)),
                semijoin: (...args) =>
                    Effect.flatMap(bound, (read) => read.semijoin?.(...args) ?? Effect.succeed(undefined)),
                aggregate: (...args) =>
                    Effect.flatMap(bound, (read) => read.aggregate?.(...args) ?? Effect.succeed(undefined)),
                loadGroupedSubset: (...args) =>
                    Effect.flatMap(
                        bound,
                        (read) => read.loadGroupedSubset?.(...args) ?? Effect.succeed(undefined)
                    ),
            };
            const reader = planner.reader(boundedReader({ ir: options.ir, ...tx }, settings?.readLimits));
            const execute = store?.execute;
            const { run, residual } = yield* planQuery(document, {
                reader,
                context,
                inputs: settings?.inputs,
                pushdown: planner.fragments(
                    execute &&
                        ((fragment, inputs) =>
                            execute(fragment, {
                                tx: settings?.readLimits ? { ...tx, loadSubset: reader.loadSubset } : tx,
                                context,
                                inputs,
                                readLimits: settings?.readLimits,
                            }))
                ),
            });
            return yield* trustedStorage.read(
                (read) => {
                    snapshot = read;
                    return run.pipe(
                        Effect.map((result) => ({ data: result.value })),
                        Effect.ensuring(
                            Effect.sync(() => {
                                snapshot = undefined;
                            })
                        )
                    );
                },
                residual && { ir: options.ir, document: residual }
            );
        }),
        applyAction: Effect.fn("OwnedBackend.applyAction")(function* (invocation: ActionRequest) {
            const operation = external.get(invocation.name);
            if (operation) return yield* handoff(invocation, operation);
            const prepared = yield* prepare(invocation);
            // A managed object is an ordinary authorized action in the same
            // transaction as the installation record. Never acknowledge a
            // write early or let a caught action error commit a partial edit.
            if ((yield* transactionMode(tables)) === "readwrite") {
                if (invocation.attachmentUploads?.length)
                    return yield* fault(
                        "applyAction",
                        "InvalidRequest",
                        "Stage uploads outside a transaction."
                    );
                const creator = subscriptions && (yield* subscriptions.creator(invocation));
                const result = yield* boundary(invokeIn(storage, prepared, Effect.void, creator, true)).pipe(
                    Effect.onError(() => beforeCommit(tables, Effect.fail("Joined action failed.")))
                );
                if (result.changed) yield* afterCommit(tables, notifyWrites);
                return result.receipt;
            }
            // Keep retrying retained receipts from older shared owners idempotent.
            // Both addresses include the exact authenticated scope; never probe another principal.
            const lookup = Effect.gen(function* () {
                return (
                    (yield* tables.get(receipts, prepared.receiptKey)) ??
                    (prepared.legacyReceiptKey
                        ? yield* tables.get(receipts, prepared.legacyReceiptKey)
                        : undefined)
                );
            });
            const prior = yield* boundary(options.installation ? storage.read(() => lookup) : lookup);
            if (prior && prior.completedAt > (yield* Clock.currentTimeMillis) - resultRetentionMs)
                return yield* retained(prior, prepared);
            const creator = subscriptions && (yield* subscriptions.creator(invocation));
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
                storage.transaction((native) => invokeIn(native, prepared, commitUploads, creator))
            );
            if (result.changed) yield* notifyWrites;
            if (result.cleanup)
                yield* withHandlerContext(result.cleanup(trustedStorage)).pipe(
                    Effect.mapError(
                        (error) =>
                            new BackendError({ ...error, message: error.message, actionOutcome: "unknown" })
                    )
                );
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
                    Schema.decodeUnknownEffect(Schema.toEncoded(schema), { onExcessProperty: "error" })(
                        parameters
                    )
                );
                if (result._tag === "Failure")
                    return {
                        certain: true as const,
                        value: { kind: "err" as const, value: schemaValidationIssues(result.failure) },
                    };
                const failures = schemas.submissionIssues(
                    name,
                    result.success,
                    preflightInputs(definition.parameters, result.success)
                );
                if (failures.length)
                    return { certain: true as const, value: { kind: "err" as const, value: failures } };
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
            Effect.scoped(
                Effect.gen(function* () {
                    const { run, validate } = yield* prepareFunction(name, parameters, false);
                    if (Stream.isStream(run))
                        return yield* fault(
                            "executeFunction",
                            "InvalidConfiguration",
                            "A scalar function returned a stream."
                        );
                    return yield* withHandlerContext(run).pipe(Effect.flatMap(validate));
                })
            ),
        streamFunction: (name, parameters) =>
            Stream.unwrap(
                Effect.gen(function* () {
                    const { run, validate } = yield* prepareFunction(name, parameters, true);
                    if (!Stream.isStream(run))
                        return yield* fault(
                            "executeFunction",
                            "InvalidConfiguration",
                            "A streaming function must return a stream."
                        );
                    const context = (yield* CurrentExecutionContext) ?? options.context;
                    return run.pipe(
                        Stream.mapEffect(validate),
                        Stream.provideService(CurrentExecutionContext, context)
                    );
                })
            ),
        changes: !replay
            ? undefined
            : {
                  mode: "journal",
                  pull: (request) => boundary(storage.read(() => history.pull(request))),
                  watch: changesWatch,
              },
        attachments: options.attachments,
        encrypted: options.encrypted,
    };
});

export interface OwnedBackendOptions extends Omit<
    OwnedCoreOptions,
    | "stageAttachment"
    | "encryptedValuesFor"
    | "revisions"
    | "customActions"
    | "retention"
    | "mutators"
    | "namespace"
    | "tables"
    | "installation"
    | "installedHistory"
    | "indexIdleMs"
> {
    /** Defaults to the runtime partition's namespace. */
    readonly namespace?: string;
    /** Only supply when the host can distinguish live byte owners from dead ones. */
    readonly ownerLiveness?: Pick<BlobStorageOptions, "registerOwner" | "isOwnerAlive">;
    /** Code for actions; actions with declarative logic run without one. */
    readonly mutators?: OwnedCoreOptions["mutators"];
    /**
     * Periodic maintenance, every 60 seconds by default: journal, receipts and delivery state,
     * and unreferenced attachment bytes (at most `limit` per pass, after `orphanGraceMs`).
     * The host starts the runtime scheduler after installing its sources.
     */
    readonly maintenance?: {
        readonly intervalMs?: number;
        /** Unused automatic query indexes only. Defaults to seven days. */
        readonly indexIdleMs?: number;
        readonly orphanGraceMs?: number;
        readonly limit?: number;
    };
}

/** Install a staged module instead of binding a legacy unversioned definition. */
export interface OwnedModuleOptions
    extends Omit<OwnedBackendOptions, "ir">, Omit<ModuleRequest, "namespace"> {}

export interface OwnedBackendService extends OwnedCoreService {
    /** Pin a supported older contract. For a policy-bound module, first project
     * the current backend for this principal, then pass that binding here. */
    readonly atRevision: (
        revision: string,
        current?: RevisionBinding
    ) => Effect.Effect<RevisionBinding, BackendError>;
    readonly installation?: Installation;
    readonly blobs: BlobStorageService;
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

const ownedBinding = Effect.fnUntraced(function* (request: OwnedBackendOptions | OwnedModuleOptions) {
    if ("module" in request && "ir" in request)
        return yield* fault(
            "module",
            "InvalidConfiguration",
            "Specify one module or an unversioned definition."
        );
    const module =
        "module" in request
            ? yield* Effect.try({
                  try: () => immutableDefinition(request.module),
                  catch: (cause) => fault("module", "InvalidConfiguration", "Invalid module.", cause),
              })
            : undefined;
    const options: OwnedBackendOptions = "module" in request ? { ...request, ir: module!.ontology } : request;
    const rowRetention = yield* Effect.try({
        try: () =>
            Object.fromEntries(
                Object.entries(options.rowRetention ?? {}).map(([type, { by, retainMs }]) => {
                    checkRetention(options.ir, type, by);
                    if (!Number.isSafeInteger(retainMs) || retainMs < 1) throw new TypeError();
                    return [type, { by, retainMs }] as const;
                })
            ),
        catch: () =>
            fault(
                "retention",
                "InvalidConfiguration",
                "Row retention requires a non-optional timestamp and a positive integer duration in milliseconds."
            ),
    });
    const maxCommits = options.history?.maxCommits ?? 10_000;
    if ((maxCommits !== Infinity && !Number.isSafeInteger(maxCommits)) || maxCommits < 0)
        return yield* fault(
            "history",
            "InvalidConfiguration",
            "Journal retention requires a nonnegative commit bound."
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

    const runtime = yield* Runtime;
    const { tables, encryptionKeyring, scheduler } = runtime;
    const namespace = options.namespace ?? runtime.namespace;
    const blobs =
        options.blobs ??
        (yield* ownedBoundary(
            makeBlobStorage({
                namespace,
                tables,
                bytes: runtime.bytes,
                ...options.ownerLiveness,
                attachmentBytesRetentionMode: "authoritative",
            })
        ));
    const maintenancePolicy = options.maintenance;
    const interval = yield* maintenanceInterval(maintenancePolicy);
    if (
        maintenancePolicy?.indexIdleMs !== undefined &&
        (!Number.isSafeInteger(maintenancePolicy.indexIdleMs) || maintenancePolicy.indexIdleMs < 0)
    )
        return yield* fault("maintenance", "InvalidConfiguration", "Invalid index idle time.");
    const actionScope = yield* Effect.try({
        try: () => options.actionScope ?? (options.context ? receiptScope(options.context) : undefined),
        catch: (cause) =>
            new BackendError({
                operation: "owned-backend",
                kind: "InvalidConfiguration",
                message: "Invalid action identity partition.",
                retryable: false,
                cause: Redacted.make(cause),
            }),
    });
    for (const name of Object.keys(options.externalActions ?? {})) {
        if (
            !options.ir.actionTypes.some((action) => action.name === name) ||
            !isExternalAction(options.externalActions![name]!) ||
            Object.hasOwn(options.mutators ?? {}, name) ||
            (module &&
                module.implementation?.actionTypes?.[name]?.kind !== "external" &&
                !usesActionState(module.implementation?.actionTypes?.[name]))
        )
            return yield* fault("module", "InvalidConfiguration", "Unexpected external action " + name + ".");
    }
    for (const [name, binding] of Object.entries(module?.implementation?.actionTypes ?? {})) {
        const bound = binding.kind === "external" || usesActionState(binding);
        const handlers = bound ? options.externalActions : options.mutators;
        if (!handlers || !Object.hasOwn(handlers, name) || (!bound && typeof handlers[name] !== "function"))
            return yield* fault("module", "InvalidConfiguration", "Unresolved action binding " + name + ".");
    }
    if (module?.implementation)
        for (const name of Object.keys(module.implementation.functions ?? {})) {
            if (
                !options.functions ||
                !Object.hasOwn(options.functions, name) ||
                typeof options.functions[name] !== "function"
            )
                return yield* fault("module", "InvalidConfiguration", `Unresolved function binding ${name}.`);
        }
    const history = (model: StorageModel, generation: number) =>
        openHistory({
            tables,
            model,
            generation,
            maxCommits,
            maxAgeMs: options.history?.maxAgeMs,
            capture: options.store?.capture,
        });
    return {
        module,
        options,
        rowRetention,
        maxCommits,
        resultRetentionMs,
        inventory: moduleInventory(namespace, runtime.namespace),
        tables,
        encryptionKeyring,
        scheduler,
        namespace,
        blobs,
        maintenancePolicy,
        interval,
        actionScope,
        history,
    };
});

export interface OwnedUpgradeOptions extends Omit<OwnedModuleOptions, "adopt" | "expected"> {
    readonly operationId: string;
    readonly expected: RevisionGuard;
    /** Attach a bounded driver to the runtime scheduler for this scope.
     * Reattach from the host's approved deployment on every cold start.
     * No promotion by default. Without this option, use advance manually. */
    readonly schedule?: UpgradeRequest & { readonly intervalMs?: number };
}

/** Open or resume a host-controlled upgrade of a versioned authority.
 * Acquire the new backend after activation. Existing bindings stay pinned to
 * their original schema and fail closed after the switch. */
export const prepareOwnedUpgrade = Effect.fn("OwnedBackend.prepareUpgrade")(function* (
    request: OwnedUpgradeOptions
) {
    if (request.history?.maxCommits === 0)
        return yield* fault("upgrade", "InvalidConfiguration", "An online upgrade requires change history.");
    const { module, tables, namespace, blobs, history, scheduler, inventory } = yield* ownedBinding(request);
    const bind = (model: StorageModel, state: Installation["state"]) =>
        history(model, state.dataGeneration).pipe(
            Effect.catchTag("BackendError", (cause) =>
                Effect.fail(configurationError("upgrade", cause.message))
            )
        );
    const controller = yield* ownedBoundary(
        openUpgrade(scheduler, request.schedule, {
            operationId: request.operationId,
            expected: request.expected,
            rewriteRenames: request.rewriteRenames,
            module: module!,
            tables,
            namespace,
            blobs,
            migrations: request.store?.migrations,
            capture: ({ model, state }) => Effect.map(bind(model, state), (log) => log.upgrade),
            activate: (tx, installed, source) =>
                inventory
                    .activate(tx, installed, source)
                    .pipe(Effect.andThen(Effect.asVoid(bind(installed.model, installed.state)))),
        })
    );
    return {
        status: ownedBoundary(controller.status),
        advance: (step?: UpgradeRequest) => ownedBoundary(controller.advance(step)),
    };
});

const installOwned = (
    request: OwnedModuleOptions,
    binding: Effect.Success<ReturnType<typeof ownedBinding>>
) => {
    const { namespace, blobs, tables, module, history: bindHistory } = binding;
    return ownedBoundary(
        tables.transaction((tx) =>
            Effect.gen(function* () {
                const installed = yield* installModuleIn(tx, {
                    namespace,
                    blobs,
                    module: module!,
                    activate: binding.inventory.activate,
                    adopt: request.adopt,
                    expected: request.expected,
                    rewriteRenames: request.rewriteRenames,
                });
                // A publication covering only the old physical tables cannot
                // serve the new layout. Roll back activation if binding fails.
                const history = yield* bindHistory(installed.model, installed.state.dataGeneration);
                return { installed, history };
            })
        )
    );
};

export interface DeployOptions
    extends Omit<OwnedModuleOptions, "module" | "functions" | "externalActions">, FunctionResolvers {}

/** Install once under a write fence, independently of a serving scope. Opening
 * later rechecks the installed generation and cannot reactivate superseded code. */
export const deploy = Effect.fn("Module.deploy")(function* (
    release: ModuleRelease,
    options: DeployOptions = {}
) {
    const runtime = yield* Runtime;
    const { externalFunctions, externalActions, loadJavaScript, ...backend } = options;
    const namespace = backend.namespace ?? runtime.namespace;
    const previous = yield* ownedBoundary(readModuleState(runtime.tables, namespace));
    const expected =
        backend.expected !== undefined
            ? backend.expected
            : previous
              ? revisionGuard(previous)
              : backend.adopt?.length
                ? undefined
                : null;
    const resolved = yield* resolveRelease(release, { externalFunctions, externalActions, loadJavaScript });
    for (const name of Object.keys(resolved.mutators ?? {})) {
        if (backend.mutators && Object.hasOwn(backend.mutators, name))
            return yield* fault(
                "deploy",
                "InvalidConfiguration",
                "Conflicting action implementation " + name + "."
            );
    }
    const request = {
        ...backend,
        ...resolved,
        mutators: { ...backend.mutators, ...resolved.mutators },
        namespace,
        expected,
    };
    const binding = yield* ownedBinding(request);
    yield* ownedBoundary(binding.blobs.recover);
    const {
        installed: { state, changed },
    } = yield* installOwned(request, binding);
    return {
        id: state.release,
        state,
        changed,
        open: makeOwnedBackend({
            ...request,
            blobs: binding.blobs,
            expected: revisionGuard(state),
            rewriteRenames: false,
        }).pipe(Effect.provideService(Runtime, runtime)),
    };
});

/** Acquire the authority in the host's scope. Start its shared scheduler after
 * installing all backends and other deadline sources. */
export const makeOwnedBackend = Effect.fn("OwnedBackend.make")(function* (
    request: OwnedBackendOptions | OwnedModuleOptions
) {
    const binding = yield* ownedBinding(request);
    const {
        options,
        rowRetention,
        maxCommits,
        resultRetentionMs,
        tables,
        encryptionKeyring,
        scheduler,
        namespace,
        blobs,
        maintenancePolicy,
        interval,
        actionScope,
    } = binding;
    yield* ownedBoundary(blobs.recover);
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
                        if (range && !validByteRange(range))
                            return yield* new BackendError({
                                operation: "attachment.read",
                                kind: "InvalidRequest",
                                message: "Invalid attachment range.",
                                retryable: false,
                            });
                        return {
                            type: metadata.type ?? "application/octet-stream",
                            name: metadata.name ?? undefined,
                            size: byteRangeSize(metadata.size, range),
                            totalSize: range ? metadata.size : undefined,
                            stream: Stream.unwrap(
                                Effect.gen(function* () {
                                    const content = yield* blobStorage.readScoped(attachment.id, range);
                                    if (!content)
                                        return yield* new BackendError({
                                            operation: "attachment.read",
                                            kind: "NotFound",
                                            message: "Attachment bytes are unavailable.",
                                            retryable: false,
                                        });
                                    return content.stream;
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
                    return {
                        size: record.size,
                        type: record.type,
                        name: record.name ?? undefined,
                        dimensions: record.dimensions ?? undefined,
                    };
                })
            ),
    });
    const release = "module" in request ? yield* installOwned(request, binding) : undefined;
    const installation = release?.installed;
    const customActions = new Set([
        ...Object.keys(options.mutators ?? {}),
        ...Object.keys(options.externalActions ?? {}),
    ]);
    const revisions = installation && revisionHistory(installation, customActions);
    const encryptedValues = encryptionKeyring ? makeEncryptedValues(namespace, encryptionKeyring) : undefined;
    const domains = new Map<string, string>();
    if ("module" in request) {
        for (const part of Object.values(request.module.components ?? {}))
            if (part.ontology.id)
                for (const type of part.ontology.objectTypes) domains.set(type.name, part.ontology.id);
    }
    // Adding siblings to an existing authority preserves its original domain.
    const encryptedValuesFor: EncryptionFor | undefined =
        encryptedValues && encryptionKeyring
            ? (id, input) =>
                  input
                      ? makeEncryptedValues(
                            JSON.stringify([
                                "action-input",
                                namespace,
                                id,
                                input.user,
                                input.actionType,
                                input.parameter,
                            ]),
                            encryptionKeyring
                        )
                      : id === options.ir.id
                        ? encryptedValues
                        : makeEncryptedValues(JSON.stringify(["component", namespace, id]), encryptionKeyring)
            : undefined;
    const core: OwnedCoreService = yield* makeOwnedCore({
        instanceParameters: options.instanceParameters,
        indexIdleMs: maintenancePolicy?.indexIdleMs,
        store: options.store,
        rowRetention,
        customActions,
        revisions,
        namespace,
        installation,
        installedHistory: release?.history,
        retention: { maxCommits, resultRetentionMs },
        context: options.context,
        delivery: options.delivery,
        history: options.history,
        resultRetentionMs: options.resultRetentionMs,
        ir: options.ir,
        tables,
        blobs,
        encryptedValues,
        encryptedValuesFor,
        encrypted:
            options.encrypted ??
            (encryptedValues
                ? makePropertyDecryption({
                      ir: options.ir,
                      encrypt:
                          "module" in request && encryptedValuesFor
                              ? parameterEncryption(request.module, encryptedValuesFor)
                              : undefined,
                      get: (type, key) => core.storage.read((tx) => tx.get(type, key)),
                      decrypt: (handle) =>
                          (handle.source && domains.has(handle.source.objectType)
                              ? encryptedValuesFor!(domains.get(handle.source.objectType)!)
                              : encryptedValues
                          )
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
                    .filter((action) => action.program?.edits.length)
                    .map((action) => [
                        action.name,
                        (tx: OwnedTransaction, invocation: ActionRequest) =>
                            Effect.flatMap(CurrentExecutionContext, (context) =>
                                executeAction({
                                    ir: options.ir,
                                    tx,
                                    request: invocation,
                                    context,
                                }).pipe(Effect.map((execution) => execution.result))
                            ),
                    ])
            ),
            ...options.mutators,
        },
        functions: options.functions,
        externalActions: options.externalActions,
        prepareUploads:
            options.prepareUploads ??
            Effect.fn("OwnedBackend.prepareUploads")((invocation) =>
                Effect.succeed(
                    ownedBoundary(
                        Effect.forEach(
                            invocation.attachmentUploads ?? [],
                            (upload) =>
                                blobs.in(tables).bindRemoteId(upload.attachment.id, upload.attachment.id),
                            { discard: true }
                        )
                    )
                )
            ),
        attachments: options.attachments ?? attachments(blobs),
        stageAttachment: options.attachments
            ? undefined
            : (id, input) => ownedBoundary(blobs.stageScoped(id, input)),
    });

    const collectAttachments = (pass?: { readonly orphanGraceMs?: number; readonly limit?: number }) =>
        ownedBoundary(
            blobs.collectGarbage({
                olderThanMs: 0,
                orphanGraceMs: pass?.orphanGraceMs ?? maintenancePolicy?.orphanGraceMs,
                limit: pass?.limit ?? maintenancePolicy?.limit,
            })
        );
    const collectGarbage: OwnedBackendService["collectGarbage"] = (pass) =>
        core.maintenance!.pipe(Effect.andThen(collectAttachments(pass)));
    const maintenance = Effect.asVoid(collectGarbage());
    yield* scheduleMaintenance({ tables, namespace, scheduler }, maintenance, interval);
    const local = liveFromStorage(core.storage, core.execute, {
        ir: core.storage.ir,
        context: options.context,
    });
    const service: OwnedBackendService = {
        ...core,
        liveQuery: liveQueryHandler(
            (document, settings) => core.liveQuery?.(document, settings) ?? local(document, settings),
            core.liveQuery?.acknowledge && { acknowledge: core.liveQuery.acknowledge, open: core.liveQuery }
        ),
        ...(installation && { installation }),
        atRevision: (revision, current = { ir: options.ir, backend: service, context: options.context }) =>
            installation && revisions
                ? revisionBinding(installation, revisions, core.storage, revision, current)
                : Effect.fail(
                      fault("revision", "InvalidConfiguration", "Historical bindings require a module.")
                  ),
        maintenance,
        execute: (document, settings) =>
            Effect.flatMap(CurrentExecutionContext, (context) =>
                core
                    .execute(document, settings)
                    .pipe(Effect.provideService(CurrentExecutionContext, context ?? options.context))
            ),
        // Incoming HTTP sources may be one-shot. Owned storage accepts bytes into its final
        // byte store first; fingerprinting and retries reopen that store.
        applyAction: Effect.fn("OwnedBackend.applyAction")(function* (invocation: ActionRequest) {
            if (options.prepareUploads || !invocation.attachmentUploads?.length)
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
        blobs,
        collectGarbage,
    };
    return service;
});
