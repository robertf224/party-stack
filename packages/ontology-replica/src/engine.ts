import {
    readObjects,
    intersectReadLimits,
    isUnknownActionOutcome,
    readBudget,
    requestedRows,
    type ReadLimits,
    BackendError,
    classifyBackendFailure,
    ActionReceiptSchema,
    supportsActionRetry,
} from "@party-stack/ontology-backend";
import { objectDocument, planQueryPoll } from "@party-stack/ontology-backend/query";
import {
    compileSubscription,
    objectSubset,
    resolveSubsetSnapshot,
    coversSubset,
} from "@party-stack/ontology-backend/subset";
import {
    ontologyDefinitionSignatures,
    ontologyDefinitionContractSignature,
    ontologyDefinitionContractHash,
} from "@party-stack/ontology-storage";
import { tableUsage, indexSweep } from "@party-stack/ontology-storage/tables";
import { alwaysOnlineConnectivity } from "@party-stack/runtime";
import { decodeHydration, encodeHydration, hydrationBinding } from "./hydration.js";
import { pendingActionRecord, sessionOntology } from "./systemOntology.js";
import type {
    ConnectionLifecycle,
    ConnectionMonitor,
    ActionRequest,
    ActionReceipt,
    OntologyBackendService,
    SubsetWatchChange,
} from "@party-stack/ontology-backend";
import type { DeliveryManager, DeliveryPosition } from "@party-stack/ontology-backend/delivery";
import type { CompiledSubset } from "@party-stack/ontology-backend/subset";
import type { NetworkConnectivity } from "@party-stack/runtime";

export { makeCachedProxy } from "./proxy.js";

import { clientRegistry } from "@party-stack/ontology-backend/clients";
import {
    makeDeliveryManager,
    makeDeliveryReceiver,
    scanSelectedRows,
    scanDeliveryRows,
    deliveryKey,
    type DeliveryFrame,
    type DeliveryMetadata,
    type DeliveryPolicy,
    type DeliveryRecord,
    type DeliverySubscription,
} from "@party-stack/ontology-backend/delivery";
import { stateIdentity, trackActions } from "@party-stack/ontology-backend/protocol";
import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
import { patchAtPath } from "@party-stack/ontology-spec/utils";
import {
    evaluateQuery,
    withObjectSources,
    field,
    and,
    isUndefined,
    eq,
    ne,
    inArray,
    fieldValues,
    inValues,
    not,
    indexesForQuery,
    indexesForModule,
    cursorOf,
    lte,
    OntologyStorageError,
    ConfigurationError,
    TransactionError,
} from "@party-stack/ontology-storage";
import {
    digestBytes,
    digestBytesSync,
    BlobStorageError,
    collectObjectAttachments,
    collectActionAttachments,
    type BlobStorageService,
} from "@party-stack/ontology-storage/blobs";
import {
    actionDependenciesByName,
    recordKey,
    type ActionDependencies,
    independentActions,
} from "@party-stack/ontology-storage/module";
import {
    getVisible,
    getBaseline,
    loadVisible,
    loadBaseline,
    putVisible,
    deleteVisible,
} from "@party-stack/ontology-storage/overlay";
import { Table, filterOperand, type ReadTable } from "@party-stack/ontology-storage/tables";
import {
    Clock,
    Context,
    Deferred,
    Effect,
    Exit,
    Fiber,
    PubSub,
    Queue,
    Redacted,
    Schema,
    Semaphore,
    Scope,
    Stream,
    Tracer,
} from "effect";
import { nextDispatch, unresolvedDispatch } from "./actionPlan.js";
import { actionWaits } from "./actionWaits.js";
import {
    hasWindow,
    isLeadingWindow,
    isWholeCollection,
    primaryKeyLookup,
    shortWindowFilter,
} from "./coverage.js";
import { cachedCopy, withCachedCopy, preserveCachedCopies } from "./encryptedCache.js";
import { guardBackend, requestsFor } from "./guardBackend.js";
import { makeReplicaDiagnostics } from "./status.js";
import {
    cacheView,
    resolveUpgrade,
    upgradeReplica,
    type DefinitionChange,
    type LocalAction,
    type SavedSubmission,
} from "./upgrade.js";
import type { ReplicaLoad, ReplicaStatus, ReplicaUsage } from "./status.js";

// Local selection fencing is execution context, never part of the provider's
// immutable batch bytes or persisted replay fingerprint.
/** Default `demand.idleRetentionMs` for live replicas. */
export const DEFAULT_IDLE_RETENTION_MS = 5_000;
/** Default `objectCacheGc.minUnusedAgeMs`: how long a cached row nothing holds stays after its
 * last read. Short, so an in-memory replica does not keep a session's history of rows; a
 * replica with durable storage that wants a longer offline cache sets it explicitly. */
export const DEFAULT_MIN_UNUSED_AGE_MS = 10 * 60 * 1000;
const deliveryGeneration = Context.Reference<number | undefined>(
    "@party-stack/ontology-replica/deliveryGeneration",
    { defaultValue: () => undefined }
);
import type { Encrypted } from "@party-stack/ontology-spec/values";
export { ReplicaStatusSchema, ReplicaUsageSchema, makeReplicaMonitor } from "./status.js";
export type { ReplicaStatus, ReplicaUsage, ReplicaLoad, ReplicaMonitor } from "./status.js";
import { objectTypesWithAttachments } from "./attachmentCapability.js";
import { makeDemandCache, type DemandPolicy } from "./demandCache.js";
import { putIncomingRow, putIncomingBaseRows } from "./incoming.js";
import { connectReplicaDelivery, bindParent, type DeliverySource } from "./parent.js";
import { missingPosition, replicaPositions, type Position } from "./position.js";
import { deliveryRecovery } from "./recovery.js";
import {
    changedIdTypes,
    planDefinitionReset,
    resetObjectTypes,
    resetReplicaHead,
    resetPosition,
    type DefinitionResetPlan,
} from "./reset.js";
import { adaptRow, type RowReader, type RowRewrite } from "./rowRewrite.js";
import { superviseWatch, whileOnline } from "./watch.js";
import type { BoundParent } from "./parent.js";
export type { DemandPolicy } from "./demandCache.js";
import { compareCursors } from "@party-stack/ontology-storage/query";
import { queryCache, queryBinding, type ReplicaHead } from "./queryCache.js";
import { makeResultCoverage } from "./resultCoverage.js";
import { affectsCoverage, markQuery, retentionQuery } from "./retention.js";
import {
    trackVisible,
    observeRows,
    residentQuery,
    type VisibleCommit,
    type ReplicaRowsBatch,
} from "./visible.js";
import type { Evidence } from "./queryProgress.js";
import type {
    ClientLease,
    ClientPolicy,
    ClientSession,
    ClientToken,
} from "@party-stack/ontology-backend/clients";
import type { OwnedReadTransaction, OwnedTransaction } from "@party-stack/ontology-backend/owned";
import type {
    ClientState,
    ClientSubmission,
    ClientView,
    PendingAction,
    ReplicaStateSnapshot,
} from "@party-stack/ontology-backend/protocol";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { Cursor, Filter, Index, Key, Query, Row, Scalar } from "@party-stack/ontology-storage";
import type { Overlay, Override } from "@party-stack/ontology-storage/overlay";
import type { ReadTransaction, TablesService, Transaction } from "@party-stack/ontology-storage/tables";

export type { ParentConnection } from "./parent.js";
export type {
    ClientState,
    ClientSubmission,
    ClientView,
    PendingAction,
    ReplicaStateSnapshot,
} from "@party-stack/ontology-backend/protocol";
export { ClientTokenSchema, ClientSessionSchema } from "@party-stack/ontology-backend/clients";
export type {
    ClientLease,
    ClientSession,
    ClientToken,
    ClientPolicy,
} from "@party-stack/ontology-backend/clients";
type ObjectValue = Record<string, unknown>;

// Physical membership and coverage stay local to the replica. A client sends
// the same query IR to either a committed backend or a speculative parent.
interface PlannedView {
    readonly generation: number;
    readonly selection: {
        readonly subsets: readonly CompiledSubset[];
        readonly system?: readonly CompiledSubset[];
        readonly actionIds: readonly string[];
    };
}
const clientView = ({ generation, selection }: PlannedView): ClientView => {
    const roots = selection.subsets.map((s) => objectSubset(s.objectType, s.query));
    for (const s of selection.system ?? []) {
        const subset = objectSubset(s.objectType, s.query);
        roots.push({
            ...subset,
            from: { ...subset.from, source: { ...subset.from.source, ontology: "system" } },
        });
    }
    return { generation, query: trackActions(objectDocument(roots), selection.actionIds) };
};
interface Coverage {
    complete?: boolean;
    subset: CompiledSubset;
    snapshotCursor?: string;
    barrierCursor?: string;
    rowKeys?: readonly Key[];
    /** Where a full window ended when it loaded: its last row's order values and key. Every
     * row its filter matches that sorted at or before this was in the cache then, so the
     * window stays proven for as long as the cache holds that many rows at or before it
     * (`settleWindows`). Absent for a window that came back short, which proves its whole
     * filter instead, and for a source with a change journal, whose windows are tied to a
     * cursor. */
    windowEnd?: Cursor;
    updatedAt: number;
    invalidated?: boolean;
    /** Due for revalidation, but not known to have changed. Still servable within
     * the stale-while-revalidate bound; `invalidated` always takes precedence. */
    revalidate?: boolean;
}
interface Retention {
    objectType: string;
    key: Key;
    accessedAt: number;
}
export type {
    ActionWaitOptions,
    ReplicaOutboxPolicy,
    ObjectCacheSweepOptions,
    ObjectCacheGcPolicy,
} from "./policies.js";
import type {
    ActionWaitOptions,
    ReplicaOutboxPolicy,
    ObjectCacheSweepOptions,
    ObjectCacheGcPolicy,
} from "./policies.js";
export interface ReplicaService extends OwnedReadTransaction {
    readonly localTransaction: <A>(
        body: (
            tx: Transaction,
            read: OwnedReadTransaction
        ) => Effect.Effect<A, BackendError | OntologyStorageError>
    ) => Effect.Effect<A, BackendError>;
    readonly visibleChanges: Effect.Effect<Stream.Stream<void>, BackendError, Scope.Scope>;
    readonly resultCoverage: Effect.Success<ReturnType<typeof makeResultCoverage>>;
    readonly residentQuery: ReturnType<typeof residentQuery>;
    readonly visibleRevision: (tx: ReadTransaction) => Effect.Effect<number, OntologyStorageError>;
    /** Read a local observation fence from this replica's own storage. */
    readonly readVisibleRevision: Effect.Effect<number, BackendError>;
    /** Retire this engine before its owner closes it: streams served from it end with `error`
     * now, and calls that reach it after it closes fail with `error`. */
    readonly retire: (error: BackendError) => Effect.Effect<void>;
    /** Fails with the retirement error once the engine is retired. */
    readonly retired: Effect.Effect<never, BackendError>;
    readonly hasCoverage: (
        tx: ReadTransaction,
        subset: CompiledSubset
    ) => Effect.Effect<boolean, OntologyStorageError>;

    readonly ir: OntologyIR;
    readonly mode: "adapter" | "protocol";
    readonly connectivity: NetworkConnectivity;
    readonly connection?: ConnectionMonitor;
    /** Shared by transient server wrappers; a failed cache repair survives endpoint release. */
    readonly proxyInvalidation: {
        writeGeneration: number;
        invalidatedGeneration: number;
        dirtyTypes: readonly string[] | undefined;
    };
    /** Read-only diagnostics; inspecting never acquires remote demand. The engine's status never
     * measures stored data: it is recomputed on every change (`statuses`) and must stay cheap
     * however much is cached. `cacheUsage` measures, for callers that show it. */
    readonly status: Effect.Effect<ReplicaStatus, BackendError>;
    readonly statuses: Stream.Stream<ReplicaStatus, BackendError>;
    /** Emits once on subscription and after every change to the status; several changes while the
     * consumer is busy arrive as one. */
    readonly statusChanges: Stream.Stream<void, BackendError>;
    /** How much the object cache stores, by object type, measured now. */
    readonly cacheUsage: Effect.Effect<ReplicaUsage["cache"]["objects"], BackendError>;
    /** Stable identity of the state this Replica can expose to its own consumers. */
    readonly sourceId: string;
    /** Reads the confirmed baseline without optimistic overrides. Neither read path acquires remote demand. */
    readonly confirmed: OwnedReadTransaction;
    readonly dehydrate: (subset: CompiledSubset) => Effect.Effect<string | undefined, BackendError>;
    readonly snapshotSubset: (
        subset: CompiledSubset,
        confirmed?: boolean
    ) => Effect.Effect<import("@party-stack/ontology-backend").BackendSnapshot, BackendError>;
    /** Private device-encrypted copies, stored on existing base rows. Never creates or retains rows. */
    readonly encryptedCache: {
        readonly get: (value: Encrypted) => Effect.Effect<Encrypted | undefined, BackendError>;
        readonly put: (value: Encrypted, local: Encrypted) => Effect.Effect<void, BackendError>;
    };
    readonly changes: Stream.Stream<void>;
    readonly reportReplicationFailure: (error?: BackendError) => Effect.Effect<void>;
    readonly reportWatchFailure: (error?: BackendError) => Effect.Effect<void>;
    readonly observeRows: (
        objectType: string,
        query?: Query,
        options?: { readonly evidence?: boolean; readonly checkpoint?: boolean }
    ) => Stream.Stream<ReplicaRowsBatch, BackendError>;
    readonly evidence: (subset: CompiledSubset, revision: number) => Effect.Effect<Evidence, BackendError>;
    /** Acquires the subscription before reading an initial snapshot. */
    readonly subscribeChanges: Effect.Effect<Stream.Stream<void>, BackendError, Scope.Scope>;
    readonly pending: Effect.Effect<readonly PendingAction[], BackendError>;
    /** Observed parent actions plus the local tail, with forwarding stage captured in the same read.
     * Parent visibility follows retainActions leases. Forwarding is not upstream execution. */
    readonly pendingActions: Effect.Effect<
        readonly (PendingAction & { readonly forwarding: boolean })[],
        BackendError
    >;
    readonly snapshotState: Effect.Effect<ReplicaStateSnapshot, BackendError>;
    readonly subscribe: (
        document: ClientView["query"],
        policy?: DeliveryPolicy,
        resume?: DeliveryPosition
    ) => Effect.Effect<DeliverySubscription, BackendError, Scope.Scope>;
    readonly subscribeClient: (
        session: ClientSession,
        view: ClientView,
        policy?: DeliveryPolicy,
        resume?: DeliveryPosition
    ) => Effect.Effect<DeliverySubscription, BackendError, Scope.Scope>;
    /** Replace an open client delivery's view in place: demand for added subsets is
     * acquired before demand for removed ones is released, and the same stream carries
     * the change. A view sent before its subscription opens here is kept and the
     * subscription starts from it. */
    readonly updateClientView: (
        session: ClientSession,
        view: ClientView
    ) => Effect.Effect<void, BackendError>;
    /** Send this replica's requested view to its parent's open delivery. Returns the
     * generation sent, or undefined when the parent cannot update views in place. */
    readonly updateParentView: (
        source: BoundParent,
        session?: ClientSession
    ) => Effect.Effect<number | undefined, BackendError>;
    readonly resetParentDelivery: Effect.Effect<void, BackendError>;
    readonly receiveDelivery: (
        frame: DeliveryFrame,
        generation?: number
    ) => Effect.Effect<
        | {
              position: import("@party-stack/ontology-backend/delivery").DeliveryPosition;
              metadata: DeliveryMetadata;
              duplicate: boolean;
          }
        | undefined,
        BackendError
    >;
    readonly openParentDelivery: (
        backend?: DeliverySource
    ) => Effect.Effect<
        { subscription: DeliverySubscription; generation: number; session?: ClientLease },
        BackendError,
        Scope.Scope
    >;
    readonly parentDeliveryGeneration: Effect.Effect<number, BackendError>;
    readonly openClient: (resume?: ClientToken) => Effect.Effect<ClientLease, BackendError>;
    readonly readClient: BoundParent["read"];
    readonly acknowledgeDelivery: (
        position: import("@party-stack/ontology-backend/delivery").DeliveryPosition,
        speculative?: boolean
    ) => Effect.Effect<void, BackendError>;
    readonly submitClient: (request: ClientSubmission) => Effect.Effect<void, BackendError>;
    readonly acknowledgeClient: (
        session: ClientSession,
        revision: number,
        through: number,
        viewGeneration?: number
    ) => Effect.Effect<void, BackendError>;
    readonly collectClientGarbage: Effect.Effect<number, BackendError>;
    readonly parentState: Effect.Effect<ReplicaStateSnapshot | undefined, BackendError>;
    readonly receiveParentState: (
        snapshot: ReplicaStateSnapshot,
        requestedActionIds?: readonly string[],
        proofs?: ClientState["coverage"]
    ) => Effect.Effect<void, BackendError>;
    readonly refreshParent: (source: BoundParent) => Effect.Effect<void, BackendError>;
    /** Refresh observed state and forward only locally owned actions, in order. */
    readonly syncParent: (source: BoundParent) => Effect.Effect<void, BackendError>;
    /** Internal outbox worker; parent reads are limited to handoff/outcome recovery. */
    readonly forwardParentActions: (source: BoundParent) => Effect.Effect<void, BackendError>;
    /** One internal action signal, consumed by either the adapter or parent outbox worker. */
    readonly outboxWakeups: Queue.Queue<void>;
    readonly receipt: (id: string) => Effect.Effect<ActionReceipt | undefined, BackendError>;
    readonly actionStatus: (id: string) => Effect.Effect<
        {
            readonly pending?: PendingAction;
            readonly blockedBy?: BackendError["blockedBy"];
            readonly receipt?: ActionReceipt;
            /** A retained terminal rejection, separate from the pending outbox. */
            readonly error?: BackendError;
            /** The installed state establishes immediate-parent acceptance. Storage
             * durability and the business completion boundary are source guarantees.
             */
            readonly parentAcceptance?: { readonly sourceId: string };
        },
        BackendError
    >;
    /** Scoped observation only. Interrupting a wait never cancels or resubmits the action. */
    readonly awaitAction: (
        id: string,
        options?: ActionWaitOptions
    ) => Effect.Effect<ActionReceipt | undefined, BackendError>;
    /** Install an independently verified receipt, then use ordinary read-back/journal settlement. */
    readonly reconcile: (id: string, receipt: ActionReceipt) => Effect.Effect<void, BackendError>;
    readonly enqueue: (
        invocation: ActionRequest,
        options?: { optimistic?: boolean }
    ) => Effect.Effect<PendingAction, BackendError>;
    /** Release handoff bookkeeping only after an owning parent acknowledges removal. */
    readonly acknowledgeParentRemoval: (id: string) => Effect.Effect<void, BackendError>;
    /** Drops an action that is not being sent or awaiting confirmation, even one whose last
     * send may have committed. Removal does not undo a change the backend already made. */
    readonly remove: (id: string) => Effect.Effect<void, BackendError>;
    readonly edit: (id: string, invocation: ActionRequest) => Effect.Effect<void, BackendError>;
    /** Resends a blocked action, even one whose last send may have committed. */
    readonly retry: (id: string) => Effect.Effect<void, BackendError>;
    /** A live reader can keep repairing a previously confirmed result in the background. */
    readonly defaultResultType: "cached" | "complete";
    readonly demand: (
        subset: CompiledSubset,
        limits?: ReadLimits,
        observe?: (scan: CompiledSubset) => () => void
    ) => Effect.Effect<void, BackendError, Scope.Scope>;
    readonly retainLocal: (
        objectType: string,
        query?: Query
    ) => Effect.Effect<void, BackendError, Scope.Scope>;
    /** Explicit privileged action inspection; omitted IDs request the retained action view. */
    readonly retainActions: (ids?: readonly string[]) => Effect.Effect<void, BackendError, Scope.Scope>;
    readonly pin: (objectType: string, key: Key, pinned: boolean) => Effect.Effect<void, BackendError>;
    /** Explicit full checkpoint: refresh state and process pending actions. Not a read-readiness API. */
    readonly syncOnce: Effect.Effect<void, BackendError>;
    /**
     * A subset's confirmed rows when current coverage already proves them, without acquiring
     * demand; `undefined` when they need a load, which `demand` and `syncSubset` then provide.
     * For one-shot reads such as an action's parameter defaults: reading an object a workspace
     * already holds then costs one read transaction, not a demand, a subscription at the source
     * and a sync pass.
     *
     * The proof is the one gate-free admission accepts, fresh proofs only (a stale proof needs a
     * demand to revalidate it), and it is checked in the transaction that reads the rows, so the
     * rows are exactly what that proof covers.
     */
    readonly readCovered: (
        subset: CompiledSubset
    ) => Effect.Effect<
        readonly { readonly key: Key; readonly value: Record<string, unknown> }[] | undefined,
        BackendError
    >;
    /** Refresh state only, or accept a retained previous confirmation. Never submits actions. */
    readonly syncSubset: (
        subset: CompiledSubset,
        settings?: { readonly resultType?: "cached" | "complete" }
    ) => Effect.Effect<void, BackendError>;
    readonly invalidate: (objectTypes?: readonly string[]) => Effect.Effect<void, BackendError>;
    /** Mark demanded coverage stale, including coverage a healthy watch maintains, so the
     * next sync reloads it. Rows stay visible meanwhile. Under `maxStaleAgeMs` the coverage
     * stays servable within that bound until the reload replaces it. A change-feed backend
     * or a protocol source is already exact after a sync, so this does nothing for them. */
    readonly markDemandedStale: Effect.Effect<void, BackendError>;
    readonly ensureIndex: (objectType: string, index: Index) => Effect.Effect<void, BackendError>;
    readonly collectGarbage: (options?: ObjectCacheSweepOptions) => Effect.Effect<number, BackendError>;
    readonly wake: Effect.Effect<void>;
}
interface ReplicaCommonOptions {
    readonly hydrate?: string;
    readonly namespace: string;
    readonly ir: OntologyIR;
    /** Children's delivery state, kept by a replica that reopens under a new definition so its
     * children resume and receive only the object types that changed. */
    readonly deliveries?: ReplicaDeliveries;
    /** See `ReplicaConfiguration.onDefinitionChange`. Applied once, when the replica opens. */
    readonly onDefinitionChange?: DefinitionChange;
    readonly customActions?: ReadonlySet<string>;
    readonly context?: Record<string, unknown>;
    /** Trusted upstream claim revision, including claims omitted by projection. */
    readonly accessRevision?: string;
    readonly tables: TablesService;
    readonly blobs?: BlobStorageService;
    /** Receives only a persisted local transaction. Return resolved defaults to freeze them at enqueue. */
    readonly execute: (
        tx: OwnedTransaction,
        invocation: ActionRequest,
        options?: { readonly optimistic: boolean }
    ) => Effect.Effect<void | ObjectValue, BackendError>;
    /** Idempotent local receipt application. Runs only after the receipt is durable; failures retry without dispatch. */
    readonly onReceipt?: (receipt: ActionReceipt) => Effect.Effect<void, BackendError>;
    readonly connectivity?: NetworkConnectivity;
    readonly connection?: ConnectionMonitor;
    /** Private controller scheduling switch for deterministic state-machine fixtures. */
    readonly startSync?: boolean;
    /** Private reference scheduling for differential tests: every load and install
     * runs under the sync gate, as before gate-free loading. */
    readonly scheduling?: "serial";
    /** Private: rows loaded after an ordered, limited subset's window. Default: an eighth of
     * its limit, at least 4 and at most 32. Tests set 0 to load exactly the window. */
    readonly windowHeadroom?: number;
    readonly live?: boolean;
    readonly clients?: ClientPolicy;
    readonly resultRetentionMs?: number;
    readonly pollIntervalMs?: number;
    readonly demand?: DemandPolicy;
    readonly outbox?: ReplicaOutboxPolicy;
    /** Replica cache eviction only; owned storage is never collected by this policy. */
    readonly indexCache?: {
        readonly pinned?: readonly import("@party-stack/ontology-spec").ModuleIndex[];
        readonly maxIdleMs?: number;
    };
    readonly objectCacheGc?: false | ObjectCacheGcPolicy;
    readonly storeBroaderSubsets?: boolean;
    readonly publish?: Effect.Effect<void>;
}
export type ReplicaOptions = ReplicaCommonOptions & { readonly backend: OntologyBackendService };
const fault = (kind: BackendError["kind"], message: string, cause?: unknown) =>
    new BackendError({ operation: "replica", kind, message, retryable: kind === "Unavailable", cause });
const stateRetryDelayMs = 5_000;
const confirmationRetryDelayMs = 5_000;
const maintenanceIntervalMs = 60_000;
const captureSliceMs = 16;
const boundary = <A, E, R>(work: Effect.Effect<A, E, R>) =>
    work.pipe(Effect.mapError((cause) => classifyBackendFailure("replica.storage", cause)));
const identity = (type: string, key: Key) => JSON.stringify([type, key]);
// Presence filters can match most of the cache. Use a bounded key check for
// these, keeping indexed equality and text predicates on their normal path.
function presenceOnly(where: Filter): boolean {
    if (where.kind === "and") return where.value.expressions.every(presenceOnly);
    const comparison =
        where.kind === "ne"
            ? where
            : where.kind === "not" && where.value.expression.kind === "eq"
              ? where.value.expression
              : undefined;
    if (!comparison) return false;
    const left = filterOperand(comparison.value.left);
    const right = filterOperand(comparison.value.right);
    const literal = left?.kind === "field" ? right : right?.kind === "field" ? left : undefined;
    return literal?.kind === "literal" && literal.value == null;
}
const canonicalSubset = (subset: CompiledSubset): CompiledSubset => {
    // Optional query/order settings can be omitted by wire schemas. Undefined
    // predicate operands remain meaningful and must retain their identity.
    const defined = (value: object) =>
        Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined));
    const query = defined(subset.query ?? {});
    // Membership lists are sets: order and duplicates do not change the subset.
    const predicate = (value: Filter): Filter => {
        if (value.kind === "in") {
            const codec = Table.make<unknown>({ name: "subset-values" });
            return inArray(
                value.value.left,
                [...new Map(inValues(value).map((item) => [codec.encode(item), item as Scalar]))]
                    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
                    .map(([, item]) => item)
            );
        }
        if (value.kind === "and" || value.kind === "or")
            return { kind: value.kind, value: { expressions: value.value.expressions.map(predicate) } };
        if (value.kind === "not") return not(predicate(value.value.expression));
        return value;
    };
    if (subset.query?.where) query.where = predicate(subset.query.where);
    if (subset.query?.orderBy) query.orderBy = subset.query.orderBy.map(defined);
    return {
        objectType: subset.objectType,
        query,
    };
};
// Through the value codec: a selection's filter values may be dates, bigints or undefined, which
// JSON text would reject, confuse with strings, or drop.
const selectionIdentityTable = Table.make<unknown>({ name: "delivery-selection" });
const selectionIdentity = (selection: unknown) => selectionIdentityTable.encode(selection);
const subsetKey = (subset: CompiledSubset) =>
    Table.make<CompiledSubset>({ name: "subset-identity" }).encode(canonicalSubset(subset));

// Keep a bounded identity witness, not another retained copy of the parent's rows.
const snapshotDigest = Effect.fnUntraced(function* (snapshot: ReplicaStateSnapshot) {
    const encoded = yield* Effect.try({
        try: () => new TextEncoder().encode(stateIdentity(snapshot)),
        catch: (cause) => fault("InvalidResponse", "Invalid parent state.", cause),
    });
    return yield* boundary(digestBytes({ type: "application/json", stream: Stream.make(encoded) }));
});

/** A scoped persistent Replica. Its replay capability cannot reach the backend. */
export interface ReplicaDeliveries {
    readonly committed: DeliveryManager;
    readonly speculative: DeliveryManager;
}
/** Delivery state for a replica's children, owned by the caller's Scope. */
export const makeReplicaDeliveries = Effect.fnUntraced(function* (options: {
    readonly tables: TablesService;
    readonly namespace: string;
}) {
    const name = (part: string) => JSON.stringify(["replica", options.namespace, part]);
    return {
        committed: yield* makeDeliveryManager({ tables: options.tables, namespace: name("committed") }),
        speculative: yield* makeDeliveryManager({ tables: options.tables, namespace: name("speculative") }),
    } satisfies ReplicaDeliveries;
});
export const makeReplicaKernel = Effect.fn("Replica.make")(function* (options: ReplicaOptions) {
    const requests = requestsFor(options.backend);
    const adapter = guardBackend(options.backend, requests);
    const { sourceId } = adapter;
    // Claim changes invalidate cached data without orphaning this account's queue.
    // Use the portable codec so key order, dates and optionals compare consistently.
    const accessDigest =
        options.accessRevision || Object.keys(options.context ?? {}).length
            ? yield* Effect.try({
                  try: () =>
                      digestBytesSync(
                          new TextEncoder().encode(
                              selectionIdentity([options.accessRevision, options.context ?? {}])
                          )
                      ),
                  catch: () => fault("InvalidConfiguration", "Invalid replica access claims."),
              })
            : undefined;
    const parentSession = bindParent(adapter);
    const hasDelivery = !!adapter.liveQuery?.acknowledge?.[parentSession ? "speculative" : "committed"];
    if (options.startSync !== false && parentSession && !hasDelivery)
        return yield* fault(
            "InvalidConfiguration",
            "A live replica requires a parent subscription. Supply retained liveQuery delivery (full snapshots are supported) or use live: false."
        );
    // An authorized projection coalesces commits. Its cursor cannot be
    // compared to a snapshot barrier or settle an outbox receipt.
    const commitFeed = adapter.changes?.mode === "journal" ? adapter.changes : undefined;
    const scopeTypes = commitFeed?.objectTypes;
    const changeScope =
        !parentSession && scopeTypes ? JSON.stringify([...new Set(scopeTypes)].sort()) : undefined;
    const journalFor = (type: string) =>
        !parentSession && !!commitFeed && (!scopeTypes || scopeTypes.includes(type));
    const fullJournal = !!commitFeed && !scopeTypes;
    if (
        !parentSession &&
        scopeTypes &&
        (!scopeTypes.length ||
            scopeTypes.some((name) => !options.ir.objectTypes.some((type) => type.name === name)))
    )
        return yield* fault("InvalidConfiguration", "A scoped journal must declare known object types.");
    const network = options.connectivity ?? alwaysOnlineConnectivity;
    // Connectivity describes the monitored link. A direct local owner has
    // no network dependency even if that link is down. A remote parent
    // obeys the same reachability and reconnection rules as an authority.
    const connectivity = adapter.networks?.length === 0 ? alwaysOnlineConnectivity : network;
    const connection = options.connection;
    const canSync = Effect.gen(function* () {
        return (yield* connectivity.online) && (!connection || connection.state.status === "active");
    });
    const awaitAuthentication = connection
        ? Effect.suspend(() =>
              connection.state.status === "active"
                  ? Effect.void
                  : connection.changes.pipe(
                        Stream.filter(() => connection.state.status === "active"),
                        Stream.runHead,
                        Effect.flatMap((active) => (active._tag === "Some" ? Effect.void : Effect.never))
                    )
          )
        : Effect.void;
    const maxCoverageAge = options.demand?.refresh?.maxCoverageAgeMs ?? 60_000;
    if (Number.isNaN(maxCoverageAge) || maxCoverageAge < 0)
        return yield* fault("InvalidConfiguration", "Coverage age must be nonnegative or Infinity.");
    // Offline reads already return cached data of any age, so a bounded stale window
    // while online is strictly fresher than that. Ten coverage ages by default, when a
    // background loop exists to revalidate what it serves; a one-shot replica never would.
    const maxStaleAge =
        options.demand?.refresh?.maxStaleAgeMs ?? (options.startSync === false ? 0 : maxCoverageAge * 10);
    if (Number.isNaN(maxStaleAge) || maxStaleAge < 0)
        return yield* fault("InvalidConfiguration", "Stale coverage age must be nonnegative or Infinity.");
    // Age-based revalidation only. A change journal keeps coverage exact instead.
    const serveStale = maxStaleAge > 0 && !parentSession && !fullJournal;
    const requestedConcurrency = options.outbox?.maxConcurrentActions ?? 1;
    if (!Number.isSafeInteger(requestedConcurrency) || requestedConcurrency < 1)
        return yield* fault("InvalidConfiguration", "Outbox concurrency must be a positive integer.");
    const concurrency = Math.min(requestedConcurrency, requests.concurrency);
    const dependenciesByAction = actionDependenciesByName(adapter.actionCapabilities);
    const maxRetries = options.outbox?.maxRetries ?? 3;
    const retryDelayMs = options.outbox?.retryDelayMs ?? 1_000;
    if (
        !Number.isSafeInteger(maxRetries) ||
        maxRetries < 0 ||
        !Number.isFinite(retryDelayMs) ||
        retryDelayMs < 0 ||
        retryDelayMs > 60_000
    )
        return yield* fault("InvalidConfiguration", "Invalid outbox retry policy.");
    const timeoutMs = options.outbox?.timeoutMs ?? 30_000;
    if (!(timeoutMs > 0))
        return yield* fault("InvalidConfiguration", "The outbox timeout must be positive or Infinity.");
    // A lost reply may follow a commit. Let recordFailure decide whether a resend is safe.
    // An action's own timeout is used as given; the default grows with the bytes left to upload.
    const timeoutFor = (invocation: ActionRequest) =>
        invocation.timeoutMs !== undefined
            ? Effect.succeed(invocation.timeoutMs)
            : Number.isFinite(timeoutMs) && options.outbox?.timeoutAllowanceMs
              ? options.outbox.timeoutAllowanceMs(invocation).pipe(Effect.map((extra) => timeoutMs + extra))
              : Effect.succeed(timeoutMs);
    const withTimeout =
        (invocation: ActionRequest) =>
        <A>(send: Effect.Effect<A, BackendError>) =>
            Effect.flatMap(timeoutFor(invocation), (limit) =>
                Number.isFinite(limit)
                    ? Effect.timeoutOrElse(send, {
                          duration: limit,
                          orElse: () =>
                              Effect.fail(
                                  new BackendError({
                                      operation: "applyAction",
                                      kind: "Unavailable",
                                      message: "Sending the action timed out, and it may have committed.",
                                      retryable: true,
                                      actionOutcome: "unknown",
                                  })
                              ),
                      })
                    : send
            );
    if (
        options.resultRetentionMs !== undefined &&
        (options.resultRetentionMs <= 0 || Number.isNaN(options.resultRetentionMs))
    )
        return yield* fault("InvalidConfiguration", "Result retention must be positive.");
    if (options.outbox?.prediction === "source" && !parentSession)
        return yield* fault("InvalidConfiguration", "Source prediction requires a protocol source.");
    // Actions are predicted by the source; this replica only stores and forwards them.
    const sourcePredicts = options.outbox?.prediction === "source";
    // Delivery producers are consumed by RPC fibers outside the acquisition scope.
    // Keep their spans on the owning replica's configured tracer.
    const deliveryTracer = yield* Tracer.Tracer;
    const traceDelivery = (work: Effect.Effect<DeliverySubscription, BackendError, Scope.Scope>) =>
        work.pipe(
            Effect.provideService(Tracer.Tracer, deliveryTracer),
            Effect.map((subscription) => ({
                ...subscription,
                frames: subscription.frames.pipe(Stream.provideService(Tracer.Tracer, deliveryTracer)),
            }))
        );
    const name = (part: string) => JSON.stringify(["replica", options.namespace, part]);
    const { committed: committedDeliveries, speculative: speculativeDeliveries } =
        options.deliveries ?? (yield* makeReplicaDeliveries(options));
    const stateHead = Table.make<ReplicaHead>({
        name: name("state-head"),
    });
    const queryViews = queryCache(options.tables, name, stateHead);
    const imported = Table.make<
        Omit<ReplicaStateSnapshot, "objects" | "pending" | "completed" | "definition"> & {
            /** Omitted while it matches the definition stored at position/head. */
            definition?: string;
            /** Digest fences reused revisions even when local cache rows have been evicted. */
            digest?: string;
            resident?: boolean;
        }
    >({
        name: name("parent-head"),
    });
    const outbox = Table.make<LocalAction>({ name: name("outbox") });
    const completed = Table.make<PendingAction>({ name: name("completed") });
    const importedPending = Table.make<PendingAction>({ name: name("parent-pending") });
    const importedCompleted = Table.make<PendingAction>({ name: name("parent-completed") });
    const views = new Map<string, Overlay<ObjectValue>>();
    const coverage = Table.make<Coverage>({ name: name("coverage") });
    const visibleEvents = yield* PubSub.sliding<VisibleCommit>(16);
    yield* Effect.addFinalizer(() => PubSub.shutdown(visibleEvents));
    const cachePressure = yield* Queue.sliding<void>(1);
    yield* Effect.addFinalizer(() => Queue.shutdown(cachePressure));
    const usage = tableUsage({
        tables: () =>
            [...views.values()].flatMap((v) => [
                v.base,
                ...(v.inherited ? [v.inherited] : []),
                v.overrides,
            ]) as Table<unknown>[],
    });
    const waiting = actionWaits({
        outbox: outbox.name,
        completed: completed.name,
        head: imported.name,
        importedPending: importedPending.name,
        importedCompleted: importedCompleted.name,
    });
    let closed = false;
    // Set when the owner retires this engine on purpose (a followed replica reopening), so
    // callers still attached to it learn to reconnect rather than stop.
    let closedWith: BackendError | undefined;
    const retired = yield* Deferred.make<never, BackendError>();
    const open = Effect.suspend(() =>
        closed ? Effect.fail(closedWith ?? fault("InvalidRequest", "Replica scope is closed.")) : Effect.void
    );
    yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
            closed = true;
            waiting.stop(closedWith ?? fault("Unavailable", "Action observation failed."));
        })
    );
    const tables: TablesService = {
        ...options.tables,
        transaction: (body) =>
            options.tables
                .transaction((tx) =>
                    Effect.gen(function* () {
                        // A caller can pass its entry guard and then wait for
                        // storage while this owner closes. Fence the actual
                        // transaction too, before admitting any old intent.
                        if (closed)
                            return yield* new OntologyStorageError({
                                operation: "replica.transaction",
                                reason: new TransactionError({
                                    kind: "Closed",
                                    retryable: false,
                                    message: "Replica scope is closed.",
                                }),
                            });
                        const attempt = waiting.attempt();
                        const tracked = trackVisible(tx, views, coverage.name, attempt.write);
                        const hooks: Array<() => void> = [attempt.commit];
                        transactions.set(tracked.tx, { hooks, remember: tracked.remember });
                        const result = yield* body(tracked.tx);
                        const delta = yield* tracked.finish;
                        const head = yield* tx.get(stateHead, "head");
                        if (head && !Number.isSafeInteger(head.revision + 1))
                            return yield* new OntologyStorageError({
                                operation: "replica.revision",
                                reason: new ConfigurationError({
                                    message: "Replica state revision exhausted.",
                                }),
                            });
                        const previous = head?.visibleRevision ?? 0;
                        const changed = delta.reset || delta.changes.length > 0;
                        const visibleRevision = previous + (changed ? 1 : 0);
                        const trackThrough =
                            head?.trackThrough === undefined
                                ? undefined
                                : yield* queryViews.record(tx, head, visibleRevision, delta);
                        yield* tx.put(stateHead, "head", {
                            ...(trackThrough === undefined ? {} : { trackThrough }),
                            sourceId: head?.sourceId ?? crypto.randomUUID(),
                            revision: (head?.revision ?? 0) + 1,
                            visibleRevision,
                        });
                        return {
                            result,
                            commit:
                                changed || delta.proofChanged
                                    ? { ...delta, previous, revision: visibleRevision }
                                    : undefined,
                            hooks,
                        };
                    })
                )
                .pipe(
                    // Only the attempt that committed: a retried transaction runs its body again.
                    Effect.onExit((exit) =>
                        Effect.sync(() => {
                            if (Exit.isSuccess(exit)) for (const hook of exit.value.hooks) hook();
                        })
                    ),
                    Effect.tap(({ commit }) =>
                        commit
                            ? PubSub.publish(visibleEvents, commit).pipe(
                                  Effect.andThen(
                                      commit.previous !== commit.revision &&
                                          options.objectCacheGc &&
                                          options.objectCacheGc.maxBytes !== undefined
                                          ? Queue.offer(cachePressure, undefined)
                                          : Effect.void
                                  ),
                                  Effect.withSpan("Replica.visible.publish")
                              )
                            : Effect.void
                    ),
                    Effect.map(({ result }) => result)
                ),
    };
    const objectCacheGc =
        options.objectCacheGc === false
            ? undefined
            : {
                  maxBytes: options.objectCacheGc?.maxBytes,
                  targetBytes:
                      options.objectCacheGc?.targetBytes ??
                      (options.objectCacheGc?.maxBytes === undefined
                          ? undefined
                          : Math.floor(options.objectCacheGc.maxBytes * 0.8)),
                  sweepIntervalMs: options.objectCacheGc?.sweepIntervalMs ?? 60_000,
                  minUnusedAgeMs: options.objectCacheGc?.minUnusedAgeMs ?? DEFAULT_MIN_UNUSED_AGE_MS,
                  maxCandidates: options.objectCacheGc?.maxCandidates ?? 100,
              };
    if (
        objectCacheGc &&
        (!Number.isFinite(objectCacheGc.sweepIntervalMs) ||
            objectCacheGc.sweepIntervalMs < 10 ||
            !Number.isFinite(objectCacheGc.minUnusedAgeMs) ||
            objectCacheGc.minUnusedAgeMs < 0 ||
            !Number.isSafeInteger(objectCacheGc.maxCandidates) ||
            objectCacheGc.maxCandidates < 1 ||
            objectCacheGc.maxCandidates > 10_000)
    )
        return yield* fault("InvalidConfiguration", "Invalid automatic object cache GC policy.");
    const schemas = yield* Effect.try({
        try: () => compileEffectSchemas(options.ir),
        catch: (cause) => fault("InvalidConfiguration", "Invalid ontology definition.", cause),
    }).pipe(Effect.withSpan("Replica.make.compileSchemas"));
    const definitions = new Map(options.ir.objectTypes.map((type) => [type.name, type]));
    // A projected contract may allow submission but omit the implementation.
    // Resolving defaults alone doesn't predict the result of the action.
    const predictors = new Set<string>();
    for (const action of options.ir.actionTypes) {
        const predicts = action.prediction
            ? action.prediction.edits.length
            : options.customActions?.has(action.name) || action.program?.edits.length;
        if (predicts) predictors.add(action.name);
    }
    const encryptedProperties = new Map<string, readonly string[]>();
    const rowReaders = new Map<string, RowReader>();
    yield* Effect.sync(() => {
        for (const type of options.ir.objectTypes) {
            const cached = cacheView(options.ir, type, schemas, name, !!parentSession);
            encryptedProperties.set(type.name, cached.encrypted);
            views.set(type.name, cached.view);
            rowReaders.set(type.name, cached.reader);
        }
    }).pipe(Effect.withSpan("Replica.make.setupTypes"));
    // Object types whose overlay may hold predictions, so a rebase clears only those instead of
    // every type's (three statements each, after every base write). A prediction adds its type
    // before it is written; a rebase removes a type only once its transaction has committed the
    // cleared overlay and nothing has written that overlay since. Unknown at startup, where the
    // first rebase clears them all.
    const overlaysInUse = new Set(views.keys());
    const indexIdleMs = options.indexCache?.maxIdleMs;
    if (indexIdleMs !== undefined && (!Number.isSafeInteger(indexIdleMs) || indexIdleMs < 0))
        return yield* fault("InvalidConfiguration", "Invalid index idle time.");
    const pinnedIndexes = yield* Effect.try({
        try: () =>
            options.indexCache?.pinned?.length ? indexesForModule(options.ir, options.indexCache.pinned) : [],
        catch: (cause) => fault("InvalidConfiguration", "Invalid replica index pin.", cause),
    });
    const sweepIndexes = indexSweep(
        JSON.stringify(["replica", options.namespace]),
        Array.from(views, ([name, view]) => [name, view.base] as const),
        indexIdleMs
    );
    const overlayWrites = new Map<string, number>();
    const notePrediction = (type: string) => {
        overlaysInUse.add(type);
        overlayWrites.set(type, (overlayWrites.get(type) ?? 0) + 1);
    };
    // Run once a transaction this engine opened has committed; see `tables.transaction`. A
    // transaction opened elsewhere (a delivery receiver's) runs none, which only keeps types.
    const transactions = new WeakMap<
        object,
        {
            hooks: Array<() => void>;
            remember: ReturnType<typeof trackVisible>["remember"];
        }
    >();
    const afterCommit = (tx: object, hook: () => void) => {
        transactions.get(tx)?.hooks.push(hook);
    };
    const attachmentTypes = objectTypesWithAttachments(options.ir);
    const blobGroup = (type: string, kind: "base" | "overlay") =>
        JSON.stringify(["replica-row", options.namespace, kind, type]);
    const rowRoots = (
        type: string,
        kind: "base" | "overlay",
        key: Key,
        value?: ObjectValue,
        additional?: ObjectValue
    ) => {
        const group = blobGroup(type, kind);
        const owner = JSON.stringify([group, key]);
        const ids: string[] = [];
        const collect = (row?: ObjectValue) => {
            if (row)
                for (const entry of collectObjectAttachments(options.ir, type, row))
                    ids.push(entry.attachment.id);
        };
        collect(value);
        if (value !== additional) collect(additional);
        return { owner, group, ids, bytes: false };
    };
    const retainRowBlobs = (
        tx: Transaction,
        type: string,
        key: Key,
        value: ObjectValue | undefined,
        kind: "base" | "overlay",
        additional?: ObjectValue
    ) => {
        if (!options.blobs || !attachmentTypes.has(type)) return Effect.void;
        const root = rowRoots(type, kind, key, value, additional);
        return options.blobs.in(tx).retain(root.owner, root.ids, root);
    };
    const retainBaseBlobs = (
        tx: Transaction,
        type: string,
        rows: readonly { key: Key; value?: ObjectValue; additional?: ObjectValue }[]
    ) => {
        if (!options.blobs || !attachmentTypes.has(type) || !rows.length) return Effect.void;
        return options.blobs
            .in(tx)
            .retainMany(rows.map((row) => rowRoots(type, "base", row.key, row.value, row.additional)));
    };
    const clearRowBlobs = (tx: Transaction, type: string, kind: "base" | "overlay") =>
        options.blobs?.in(tx).releaseGroup(blobGroup(type, kind)) ?? Effect.void;
    // Acceptance moves the action into the received baseline, not another queue.
    const publicAction = ({
        includedInBase: _included,
        incompatibleRevision: _revision,
        ...entry
    }: LocalAction): PendingAction => entry;
    const submissions = Table.make<SavedSubmission>({ name: name("outbox-submission") });
    let hasSubmissions = false;
    const rememberCustom = Effect.fnUntraced(function* (tx: Transaction, entry: PendingAction) {
        if (!options.customActions?.has(entry.invocation.name)) return;
        hasSubmissions = true;
        yield* tx.put(submissions, entry.invocation.id, {
            invocation: entry.invocation,
            requestIdentity: entry.requestIdentity,
            custom: true,
            revision:
                typeof options.onDefinitionChange === "object"
                    ? options.onDefinitionChange.migrate.revision
                    : undefined,
        });
    });
    const acceptedIn = (tx: ReadTransaction) =>
        tx.query(outbox, {
            where: eq(field("includedInBase"), true),
        });
    // A deduplicated invocation can return a receipt older than our current head.
    // Remember journal acknowledgments even when no local outbox entry existed yet.
    const journalReceipts = Table.make<ActionReceipt & { observedAt: number }>({
        name: name("journal-receipts"),
    });
    const positions = replicaPositions(name("position"));
    let progressKey: string;
    // Each past window can retain a page of row keys. Exclude invalidated proofs
    // in storage before decoding them. The flag is absent on new confirmations.
    // Cached/offline reads and collection still need the full history.
    const usableCoverageFor = (objectType: string) =>
        and(eq(field("subset", "objectType"), objectType), ne(field("invalidated"), true));
    // The newest wall-clock time this replica has seen, starting from the newest stored
    // confirmation; see `currentTime`.
    let latestTime: number | undefined;
    const retention = Table.make<Retention>({ name: name("retention") });
    const touch = Effect.fnUntraced(function* (tx: Transaction, objectType: string, key: Key) {
        yield* tx.put(retention, identity(objectType, key), {
            objectType,
            key,
            accessedAt: yield* Clock.currentTimeMillis,
        });
    });
    const roots = Table.make<{
        owner: string;
        objectType: string;
        kind: "remote" | "reader";
        query?: Query;
        /**
         * When this remote demand was last released. Its row stays so a restart soon after can
         * hold the demand again (`previousDemand`); it no longer selects or protects rows.
         */
        releasedAt?: number;
    }>({
        name: name("roots"),
    });
    const actionRows = Table.make<{
        action: string;
        objectType: string;
        key: Key;
        identity: string;
        write?: boolean;
    }>({
        name: name("action-rows"),
    });
    const actionQueries = Table.make<{ action: string; subset: CompiledSubset }>({
        name: name("action-queries"),
    });
    const sweep = Table.make<{ after?: Cursor; reclaiming?: boolean }>({ name: name("sweep") });
    const rootOwner = crypto.randomUUID();
    const rootScope = yield* Effect.scope;
    const rootCounts = new Map<string, number>();
    const rootGate = yield* Semaphore.make(1);
    const pins = Table.make<{ objectType: string; key: Key }>({ name: name("pins") });
    const { signature, contractSignature } = yield* Effect.try({
        try: () => ontologyDefinitionSignatures(options.ir),
        catch: (cause) => fault("InvalidConfiguration", "Invalid ontology definition.", cause),
    }).pipe(Effect.withSpan("Replica.make.definitionSignatures"));
    // A projected predictor is replay code. A change must reach a live
    // replica (wire identity still includes it), but existing rows and
    // coverage have no dependency on it. Only relax local cache adoption.
    const dataContract = (ir: OntologyIR) =>
        ontologyDefinitionContractSignature({
            ...ir,
            actionTypes: ir.actionTypes.map(({ prediction: _prediction, ...action }) => action),
        });
    let localContract: string | undefined;
    const sameDefinitionContract = (stored: string, localCache = false) => {
        if (stored === signature) return true;
        try {
            const definition = Table.make<OntologyIR>({ name: "replica-definition" }).decode(stored);
            if (changedIdTypes(definition, options.ir).size) return false;
            if (ontologyDefinitionContractSignature(definition) === contractSignature) return true;
            return localCache && dataContract(definition) === (localContract ??= dataContract(options.ir));
        } catch {
            return false;
        }
    };
    /** A stored definition, read without decoding it against the current IR schema: it may
     * predate a format change. */
    const storedDefinition = (stored: string): unknown => {
        try {
            return Table.make<unknown>({ name: "replica-definition" }).decode(stored);
        } catch {
            return undefined;
        }
    };
    /** Object type names of a stored definition, whatever its format. */
    const storedObjectTypes = (stored: string): string[] => {
        try {
            const definition = storedDefinition(stored);
            const types = (definition as { objectTypes?: unknown } | undefined)?.objectTypes;
            return Array.isArray(types)
                ? types.flatMap((type) =>
                      typeof (type as { name?: unknown })?.name === "string"
                          ? [(type as { name: string }).name]
                          : []
                  )
                : [];
        } catch {
            return [];
        }
    };
    let resetFrom: { readonly plan: DefinitionResetPlan } | undefined;
    // How long released demand stays live; see `DemandPolicy.idleRetentionMs`.
    const idleRetentionMs =
        options.demand?.idleRetentionMs ?? (options.startSync === false ? 0 : DEFAULT_IDLE_RETENTION_MS);
    // The previous run's remote demand that a delivery-fed replica holds idle after a restart:
    // demand it still held when it stopped, or released within the idle window.
    let previousDemand: CompiledSubset[] = [];
    const schemaHash = yield* boundary(ontologyDefinitionContractHash(options.ir)).pipe(
        Effect.withSpan("Replica.make.contractHash")
    );
    const deliveryActive = options.startSync !== false && hasDelivery;
    // Where committed state comes from, for status: a demand waits on a different thing in each.
    const syncPath = parentSession
        ? hasDelivery
            ? ("parent-delivery" as const)
            : ("parent" as const)
        : deliveryActive
          ? ("selected-delivery" as const)
          : commitFeed
            ? ("journal" as const)
            : ("loads" as const);
    // What a delivery-fed replica last sent upstream and last installed, for status.
    const deliveryProgress: {
        subscriptions: number;
        subscribed?: { readonly generation: number; readonly at: number };
        lastFrame?: {
            readonly sequence: number;
            readonly kind: "snapshot" | "patch";
            readonly generation?: number;
            readonly coverage: readonly string[];
            readonly receivedAt: number;
        };
    } = { subscriptions: 0 };
    const events = yield* PubSub.sliding<void>(1);
    // A reader-only wake must never displace a pending delivery change in
    // a sliding queue. Give client captures their own coalesced signal.
    const clientChanges = yield* PubSub.sliding<void>(1);
    yield* Effect.addFinalizer(() => PubSub.shutdown(clientChanges));
    const queue = yield* Queue.sliding<void>(1);
    const outboxWake = yield* Queue.sliding<void>(1);
    const staleWake = yield* Queue.sliding<void>(1);
    yield* Effect.addFinalizer(() => Queue.shutdown(staleWake).pipe(Effect.asVoid));
    yield* Effect.addFinalizer(() => PubSub.shutdown(events));
    yield* Effect.addFinalizer(() => Queue.shutdown(queue).pipe(Effect.asVoid));
    yield* Effect.addFinalizer(() => Queue.shutdown(outboxWake).pipe(Effect.asVoid));
    const gate = yield* Semaphore.make(1);
    // Loads of age-maintained backends fetch outside `gate`; only their short install
    // transactions take it. Journal, delivery and protocol replicas keep loads under
    // the gate, where cursor barriers and parent state already order them.
    const detachedLoads = options.scheduling !== "serial" && !parentSession && !deliveryActive && !commitFeed;
    // Plans passes one at a time; never held while a load runs.
    const passGate = yield* Semaphore.make(1);
    const replicaScope = yield* Effect.scope;
    // A source that answers an ordered, limited subset with only its window leaves the rows
    // after it out of the cache. With headroom, a row that leaves the window (removed, or
    // changed so that it sorts later) is replaced at once by a row the source returned, and the
    // window is loaded again only after that many rows have left.
    const configuredHeadroom = options.windowHeadroom;
    if (
        configuredHeadroom !== undefined &&
        (!Number.isSafeInteger(configuredHeadroom) || configuredHeadroom < 0)
    )
        return yield* fault("InvalidConfiguration", "windowHeadroom must be a nonnegative integer.");
    const windowHeadroom = (limit: number) =>
        configuredHeadroom ?? Math.min(32, Math.max(4, Math.ceil(limit / 8)));
    const maxConcurrentLoads = options.demand?.maxConcurrentLoads ?? requests.concurrency;
    if (!Number.isSafeInteger(maxConcurrentLoads) || maxConcurrentLoads < 1)
        return yield* fault("InvalidConfiguration", "Concurrent loads must be a positive integer.");
    // A replica can further restrict refreshes. Only the provider call
    // itself occupies shared capacity, never an install waiting on the gate.
    const loadPermits =
        maxConcurrentLoads < requests.concurrency ? yield* Semaphore.make(maxConcurrentLoads) : undefined;
    const backgroundPermits = loadPermits
        ? yield* Semaphore.make(Math.max(1, maxConcurrentLoads - 1))
        : undefined;
    // Fetches one load may repeat after mid-fetch invalidation before it completes anyway.
    const maxLoadRefetches = 2;
    // Detached loads install under `gate`, which the outbox also holds while it dispatches
    // and confirms an action. The outbox then takes `gate` one action at a time and, between
    // actions, lets the installs already waiting go first: `Semaphore` is not FIFO, so a
    // drain that released and retook it would keep it, and a steady stream of edits would
    // starve every install.
    let installsIssued = 0;
    let installsFinished = 0;
    const installTurns: Array<{ readonly through: number; readonly done: Deferred.Deferred<void> }> = [];
    const withInstallGate = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.suspend(() => {
            installsIssued++;
            return gate.withPermit(effect).pipe(
                Effect.ensuring(
                    Effect.suspend(() => {
                        installsFinished++;
                        const ready = installTurns.filter((turn) => turn.through <= installsFinished);
                        for (const turn of ready) installTurns.splice(installTurns.indexOf(turn), 1);
                        return Effect.forEach(ready, (turn) => Deferred.succeed(turn.done, undefined), {
                            discard: true,
                        });
                    })
                )
            );
        });
    // Only one drain turn at a time waits on `gate`, so the installs waiting there are
    // never behind more than the turn in progress.
    const drainTurn = yield* Semaphore.make(1);
    const afterWaitingInstalls = Effect.suspend(() => {
        if (installsFinished >= installsIssued) return Effect.void;
        const done = Deferred.makeUnsafe<void>();
        installTurns.push({ through: installsIssued, done });
        return Deferred.await(done);
    });
    // The same physical demand can serve a query window and an overflow
    // probe. The tightest active allowance wins. It is not part of coverage
    // identity, and goes away with its reader, including on failed admission.
    const readBounds = new Map<string, Set<{ limits: ReadLimits }>>();
    const demands = new Map<
        string,
        {
            subset: CompiledSubset;
            count: number;
            released: Deferred.Deferred<void>;
            revision: number;
            installed: number;
            watchers: number;
            watchReady?: Deferred.Deferred<void>;
            watched?: boolean;
            loadFailure?: { readonly revision: number; readonly error: BackendError };
            watchFailure?: BackendError;
            coveredBy?: CompiledSubset;
            pollIntervalMs?: number;
            pollDisabled?: boolean;
            coverageProof?: ReplicaStatus["demands"][number]["coverageProof"];
        }
    >();
    // A delivered child: subsets whose parent reported a load that failed for good, by key.
    const deliveredFailures = new Map<string, BackendError>();
    // Wakes client deliveries when a load fails for good, so they report it (captureSelection).
    const refusedLoads = yield* PubSub.sliding<void>(1);
    const actionInterests = new Map<string, readonly string[] | undefined>();
    // Transient IO fences, bounded by the definition's object types. Durable
    // completeness lives in coverage; these only identify overlapping fetches.
    const coverageGenerations = new Map(options.ir.objectTypes.map((type) => [type.name, Symbol()]));
    // Explicit revalidation fences in-flight loads without invalidating: a snapshot
    // fetched before the request installs as due, servable under `maxStaleAgeMs`.
    const revalidateGenerations = new Map(options.ir.objectTypes.map((type) => [type.name, Symbol()]));
    const wakeStale = Effect.suspend(() =>
        closed ? Effect.void : Queue.offer(staleWake, undefined).pipe(Effect.asVoid)
    );
    // Row fetch order. Loads fetch outside the sync gate and can install in any
    // order, so each fetch takes a sequence number when it starts, and each base
    // row remembers the newest fetch (or watch change) that wrote it. An install
    // skips rows a later-started fetch already wrote, so an older snapshot never
    // replaces newer data. Only fetches of this session can be in flight, so the
    // map is in memory. A stamp no newer than the oldest fetch in flight can no longer
    // supersede anything and is dropped, so overlapping fetches keep it bounded.
    let fetchSequence = 0;
    const fetchesInFlight = new Set<number>();
    const rowFetches = new Map<string, number>();
    const beginFetch = () => {
        const sequence = ++fetchSequence;
        fetchesInFlight.add(sequence);
        return sequence;
    };
    const endFetch = (sequence: number) => {
        fetchesInFlight.delete(sequence);
        if (fetchesInFlight.size === 0) return rowFetches.clear();
        const oldest = Math.min(...fetchesInFlight);
        if (sequence > oldest) return;
        for (const [id, stamp] of rowFetches) if (stamp <= oldest) rowFetches.delete(id);
    };
    const rowWriter = (objectType: string) => {
        const touched: Array<readonly [string, number | undefined, number]> = [];
        return {
            superseded: (key: Key, sequence: number) =>
                (rowFetches.get(identity(objectType, key)) ?? 0) > sequence,
            written: (key: Key, sequence: number) => {
                if (fetchesInFlight.size === 0) return;
                const id = identity(objectType, key);
                const previous = rowFetches.get(id);
                const next = Math.max(previous ?? 0, sequence);
                rowFetches.set(id, next);
                touched.push([id, previous, next]);
            },
            // A rolled-back transaction wrote nothing; restore what it claimed.
            rollback: () => {
                for (const [id, previous, next] of touched.reverse())
                    if (rowFetches.get(id) === next)
                        if (previous === undefined) rowFetches.delete(id);
                        else rowFetches.set(id, previous);
                touched.length = 0;
            },
        };
    };
    const coverageFor = Effect.fnUntraced(function* (tx: ReadTransaction, subset: CompiledSubset) {
        const key = subsetKey(subset);
        const exact = yield* tx.get(coverage, key);
        if (exact?.complete && !exact.invalidated) return exact;
        const reused = demands.get(key)?.coveredBy;
        if (reused && subsetKey(reused) !== key && (!deliveryActive || demands.has(subsetKey(reused)))) {
            const covering = yield* tx.get(coverage, subsetKey(reused));
            if (covering?.complete && !covering.invalidated) return covering;
        }
        // A maintained live region can answer a new child selection before a
        // sync pass has assigned its coveredBy field. This applies to snapshot
        // adapters with healthy watches as well as incremental parent delivery.
        // Cached rows or a retired/polling/failed watch cannot prove readiness.
        for (const [candidateKey, candidate] of demands) {
            if (!coversSubset(subset, candidate.subset)) continue;
            if (
                !deliveryActive &&
                (candidate.watchers === 0 ||
                    candidate.pollIntervalMs !== undefined ||
                    candidate.watchFailure ||
                    candidate.installed !== candidate.revision)
            )
                continue;
            const record = yield* tx.get(coverage, candidateKey);
            if (record?.complete && !record.invalidated && coversSubset(subset, record.subset)) return record;
        }
        // A delivered child also holds proofs it derived for a whole filter (see the
        // delivery install), which no demand of its own names.
        if (deliveryActive)
            for (const { value: record } of yield* tx.query(coverage, {
                where: usableCoverageFor(subset.objectType),
            }))
                if (
                    record.complete &&
                    !record.invalidated &&
                    !hasWindow(record.subset.query) &&
                    coversSubset(subset, record.subset)
                )
                    return record;
        return exact;
    });
    // A short first page may have confirmed the whole filter. Both keys are
    // indexed; a miss still needs the ordinary search for covering regions.
    const filterKey = ({ objectType, query }: CompiledSubset) =>
        subsetKey({ objectType, ...(query?.where ? { query: { where: query.where } } : {}) });
    const directCoverageKeys = (subset: CompiledSubset, key: string) =>
        subset.query?.limit === undefined ? [key] : [key, filterKey(subset)];
    // A short leading page also maintains the full filter, even when it
    // borrowed the answer from another page. Index the active candidates
    // so releasing one watch only has to look up its two possible proofs.
    type DemandEntry = NonNullable<ReturnType<typeof demands.get>>;
    const windowsByFilter = new Map<string, Set<DemandEntry>>();
    const withinWindow = (entry: DemandEntry, record: Coverage) =>
        (record.rowKeys?.length ?? Infinity) < (entry.subset.query?.limit ?? 0);
    const maintains = (entry: DemandEntry | undefined, except?: DemandEntry) =>
        entry &&
        entry !== except &&
        entry.watchers > 0 &&
        entry.pollIntervalMs === undefined &&
        !entry.watchFailure &&
        entry.installed === entry.revision;
    const stillWatched = (record: Row<Coverage>, except?: DemandEntry) => {
        if (!record.value.complete || record.value.invalidated) return false;
        const key = String(record.key);
        if (maintains(demands.get(key), except)) return true;
        const windows = windowsByFilter.get(key);
        if (!windows) return false;
        for (const window of windows)
            if (maintains(window, except) && withinWindow(window, record.value)) return true;
        return false;
    };
    const releaseWatch = (key: string, current: DemandEntry) => {
        coverageGenerations.set(current.subset.objectType, Symbol());
        const filter = isLeadingWindow(current.subset.query) ? filterKey(current.subset) : undefined;
        if (filter) {
            const windows = windowsByFilter.get(filter);
            windows?.delete(current);
            if (!windows?.size) windowsByFilter.delete(filter);
        }
        return tables.transaction((tx) =>
            Effect.gen(function* () {
                const records = yield* tx.getMany(coverage, filter ? [key, filter] : [key]);
                for (const record of records) {
                    if (record.value.invalidated) continue;
                    if (record.value.complete && record.key === key && windowsByFilter.has(key)) {
                        // The last unlimited reader may have seen additions before
                        // any of the remaining pages opened.
                        yield* settleShortWindows(tx, views.get(current.subset.objectType)!.base, record, {
                            released: current,
                        });
                        continue;
                    }
                    if (stillWatched(record, current)) continue;
                    // A full page never certified the rest of the filter.
                    if (record.key === filter && !withinWindow(current, record.value)) continue;
                    yield* tx.put(coverage, record.key, { ...record.value, invalidated: true });
                }
            })
        );
    };
    // A previous confirmation is useful to readers even after a watch gap or
    // invalidation makes it stale. Residency is still required: collectors and
    // view replacement delete these proofs together with the data they protect.
    // This does not prove current completeness, including a bounded query's
    // current boundary after later changes to its retained rows.
    const cachedCoverageFor = Effect.fnUntraced(function* (tx: ReadTransaction, subset: CompiledSubset) {
        const key = subsetKey(subset);
        for (const row of yield* tx.getMany(coverage, directCoverageKeys(subset, key)))
            if (row.value.complete && (row.key === key || coversSubset(subset, row.value.subset)))
                return row.value;
        for (const { value: record } of yield* tx.query(coverage, {
            where: eq(field("subset", "objectType"), subset.objectType),
        }))
            if (record.complete && coversSubset(subset, record.subset)) return record;
        return undefined;
    });
    const view = (type: string) => {
        const found = views.get(type);
        return found
            ? Effect.succeed(found)
            : Effect.fail(fault("InvalidRequest", `Unknown object type ${JSON.stringify(type)}.`));
    };
    // The installed upstream membership is separate from the wider local cache.
    // A later query can revisit a cached row which left the upstream view before
    // it was deleted. Membership lets view repair remove that stale copy even
    // when neither the previous nor the new upstream target includes it.
    const deliveryRows = Table.make<boolean>({ name: name("delivery-seen") });
    // One bounded writer for the committed part of a journal, exact watch or delivery.
    // Callers validate positions and flush before settling actions or advancing progress.
    // A selection can drop membership without evicting the row from the wider cache.
    const baseChanges = (
        tx: Transaction,
        selection?: {
            updateRoots: (objectType: string, key: Key) => void;
            evict?: (
                type: string,
                v: Overlay<ObjectValue>,
                keys: Key[]
            ) => Effect.Effect<Key[], OntologyStorageError>;
        }
    ) => {
        const remove = <A>(table: Table<A>, keys: readonly Key[]) =>
            tx.deleteMany
                ? tx.deleteMany(table, keys)
                : Effect.forEach(keys, (key) => tx.delete(table, key), { discard: true });
        let type: string | undefined;
        const pending = new Set<Key>();
        let puts: Row<ObjectValue>[] = [];
        const flush = Effect.fnUntraced(function* () {
            if (type === undefined) return;
            const objectType = type;
            const v = yield* view(objectType);
            let keys = [...pending];
            const rows = puts;
            pending.clear();
            puts = [];
            type = undefined;
            const member = (key: Key) => deliveryKey({ kind: "base", objectType, key });
            if (rows.length) {
                yield* putIncomingBaseRows(
                    tx,
                    v,
                    definitions.get(objectType)!.primaryKey,
                    encryptedProperties.get(objectType)!,
                    rows
                );
                if (selection)
                    yield* tx.putMany(
                        deliveryRows,
                        keys.map((key) => ({ key: member(key), value: true }))
                    );
            } else {
                if (selection) {
                    yield* remove(deliveryRows, keys.map(member));
                    if (selection.evict) keys = yield* selection.evict(objectType, v, keys);
                    if (!keys.length) return;
                }
                yield* remove(v.base, keys);
            }
            if (selection) {
                // A later inherited override in this transaction can change the final roots.
                for (const key of keys) selection.updateRoots(objectType, key);
            } else {
                if (attachmentTypes.has(objectType))
                    yield* retainBaseBlobs(
                        tx,
                        objectType,
                        keys.map((key, index) => ({ key, value: rows[index]?.value }))
                    );
                if (!rows.length) {
                    yield* remove(
                        retention,
                        keys.map((key) => identity(objectType, key))
                    );
                    return;
                }
            }
            const accessedAt = yield* Clock.currentTimeMillis;
            yield* tx.putMany(
                retention,
                keys.map((key) => ({
                    key: identity(objectType, key),
                    value: { objectType, key, accessedAt },
                }))
            );
        });
        const write = Effect.fnUntraced(function* (
            objectType: string,
            key: Key,
            value: ObjectValue | undefined
        ) {
            // Only consecutive, independent changes of the same kind can share a batch.
            if (
                pending.size &&
                (type !== objectType || pending.has(key) || Boolean(puts.length) !== (value !== undefined))
            )
                yield* flush();
            type = objectType;
            pending.add(key);
            if (value !== undefined) puts.push({ key, value });
            if (pending.size === 128) yield* flush();
        });
        return {
            put: (objectType: string, key: Key, value: ObjectValue) =>
                value === undefined
                    ? Effect.fail(fault("InvalidResponse", "Missing committed row."))
                    : write(objectType, key, value),
            remove: (objectType: string, key: Key) => write(objectType, key, undefined),
            flush,
        };
    };
    const diagnostics = yield* makeReplicaDiagnostics();
    let authenticationGeneration = 0;
    const lifecycle = connection && "refresh" in connection ? (connection as ConnectionLifecycle) : undefined;
    // A lifecycle versions its credential; read it rather than counting activation
    // events, which this replica could miss if it subscribed after a renewal.
    const activationGeneration = () => (lifecycle ? lifecycle.credentialVersion : authenticationGeneration);
    const authentication = connection
        ? {
              awaitActive: awaitAuthentication,
              generation: Effect.sync(activationGeneration),
              credential: lifecycle ? Effect.sync(() => lifecycle.credentialVersion) : undefined,
              renew: lifecycle?.refresh,
              awaitActivation: (after: number) =>
                  Effect.scoped(
                      Effect.gen(function* () {
                          const changes = yield* diagnostics.subscribe;
                          yield* Stream.concat(Stream.succeed(undefined), changes).pipe(
                              Stream.filter(
                                  () => activationGeneration() > after && connection.state.status === "active"
                              ),
                              Stream.runHead
                          );
                      })
                  ),
          }
        : undefined;
    let replicationError: ReplicaStatus["replicationError"];
    let changeWatchFailure: BackendError | undefined;
    let syncRetry: { readonly error: BackendError; readonly at: number } | undefined;
    const notifyReaders = PubSub.publish(events, undefined).pipe(
        Effect.andThen(diagnostics.changed),
        Effect.asVoid
    );
    const localNotify = PubSub.publish(clientChanges, undefined).pipe(Effect.andThen(notifyReaders));
    const notify = options.publish ? localNotify.pipe(Effect.andThen(options.publish)) : localNotify;
    const wakeState = Effect.suspend(() =>
        closed ? Effect.void : Queue.offer(queue, undefined).pipe(Effect.asVoid)
    );
    const wakeOutbox = Effect.suspend(() =>
        closed ? Effect.void : Queue.offer(outboxWake, undefined).pipe(Effect.asVoid)
    );
    const wake = wakeState.pipe(Effect.andThen(wakeOutbox));
    const access = <A, E, R>(work: Effect.Effect<A, E, R>) => open.pipe(Effect.andThen(boundary(work)));
    const retainLease = (
        objectType: string,
        kind: "remote" | "reader",
        key: string,
        subset?: CompiledSubset
    ) =>
        Effect.acquireRelease(
            rootGate.withPermits(1)(
                boundary(
                    Effect.gen(function* () {
                        yield* open;
                        yield* view(objectType);
                        if (subset)
                            yield* Effect.try({
                                try: () => evaluateQuery([], subset.query ?? {}),
                                catch: (cause) => fault("InvalidRequest", "Invalid retention query.", cause),
                            });
                        const count = rootCounts.get(key) ?? 0;
                        if (!count)
                            yield* tables.put(roots, JSON.stringify([rootOwner, key]), {
                                owner: rootOwner,
                                objectType,
                                kind,
                                query: subset?.query,
                            });
                        rootCounts.set(key, count + 1);
                        if (kind === "remote" && subset) {
                            const current = demands.get(key);
                            if (current) current.count++;
                            else
                                demands.set(key, {
                                    subset,
                                    count: 1,
                                    released: yield* Deferred.make<void>(),
                                    revision: 1,
                                    installed: 0,
                                    watchers: 0,
                                    watchReady:
                                        !parentSession && !deliveryActive && options.live !== false
                                            ? yield* Deferred.make<void>()
                                            : undefined,
                                });
                            yield* wakeState;
                        }
                        yield* diagnostics.changed;
                        if (parentSession || deliveryActive) yield* localNotify;
                        return key;
                    })
                )
            ),
            (key) =>
                rootGate
                    .withPermits(1)(
                        Effect.gen(function* () {
                            const count = rootCounts.get(key) ?? 0;
                            if (count <= 1) {
                                // Remote demand is released, not forgotten: within the idle
                                // window, the next run holds it again.
                                if (kind === "remote" && subset)
                                    yield* tables.put(roots, JSON.stringify([rootOwner, key]), {
                                        owner: rootOwner,
                                        objectType,
                                        kind,
                                        query: subset.query,
                                        releasedAt: yield* Clock.currentTimeMillis,
                                    });
                                else yield* tables.delete(roots, JSON.stringify([rootOwner, key]));
                                rootCounts.delete(key);
                            } else rootCounts.set(key, count - 1);
                            if (kind === "remote" && subset) {
                                const current = demands.get(key);
                                if (current && current.count > 1) current.count--;
                                else {
                                    if (current?.watched) yield* releaseWatch(key, current);
                                    demands.delete(key);
                                    if (current) yield* Deferred.succeed(current.released, undefined);
                                }
                            }
                            yield* diagnostics.changed;
                            if (parentSession || deliveryActive) yield* localNotify;
                        })
                    )
                    .pipe(Effect.orDie)
        ).pipe(Effect.asVoid);

    // A consumer may outlive the replica (for example a React inspector during
    // account switching). Either scope closes the same lease, exactly once,
    // before this replica's storage and notification services are released.
    const retain = Effect.fnUntraced(function* (...args: Parameters<typeof retainLease>) {
        const lease = yield* Effect.acquireRelease(Scope.fork(rootScope), (scope, exit) =>
            Scope.close(scope, exit)
        );
        yield* Scope.provide(retainLease(...args), lease).pipe(
            Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(lease, exit) : Effect.void))
        );
    });

    // An action whose prediction is still replayed while the base may already contain
    // its commit: in flight, committed but not yet read back, or queued to retry after an
    // attempt whose outcome is unknown. A snapshot or change installed now could show it
    // twice, so installs wait until it settles.
    const unsettled = (entry: PendingAction) =>
        unresolvedDispatch(entry) || entry.receipt?.outcome === "committed";
    const pendingIn = (tx: ReadTransaction) =>
        tx
            .query(outbox, { orderBy: [{ field: field("sequence") }] })
            .pipe(
                Effect.map((rows) =>
                    rows.filter((row) => !row.value.includedInBase).map((row) => publicAction(row.value))
                )
            );
    const firstBlockedIn = Effect.fnUntraced(function* (tx: ReadTransaction) {
        const [first] = yield* tx.query(outbox, {
            where: and(eq(field("state"), "blocked"), isUndefined(field("includedInBase"))),
            orderBy: [{ field: field("sequence") }],
            limit: 1,
        });
        return first?.value;
    });
    const planView = Effect.fnUntraced(function* (
        view: ClientView
    ): Effect.fn.Return<PlannedView, BackendError> {
        const roots = yield* compileSubscription(options.ir, view.query, options.context, sessionOntology);
        const system: CompiledSubset[] = [];
        const tracked = new Set<string>();
        for (const root of roots.system ?? []) {
            if (root.objectType === "PendingAction") {
                system.push(root);
                continue;
            }
            // Retained outcomes are point lookups, never a history scan. The
            // physical plan keeps their keys for bounded reads and settlement.
            const scan = root.query;
            const keys =
                root.objectType === "Action" &&
                scan &&
                !scan.orderBy?.length &&
                scan.limit === undefined &&
                scan.offset === undefined &&
                !scan.after
                    ? fieldValues(scan.where, ["id"])
                    : undefined;
            if (!keys)
                return yield* fault(
                    "InvalidRequest",
                    "Session actions require an id equality or membership query."
                );
            for (const id of keys) {
                if (typeof id !== "string" || !id)
                    return yield* fault("InvalidRequest", "Invalid action id.");
                tracked.add(id);
            }
        }
        return {
            generation: view.generation,
            selection: {
                subsets: roots.subsets,
                ...(system.length ? { system } : {}),
                actionIds: [...tracked].sort(),
            },
        };
    });
    const inspectsAll = (selection: PlannedView["selection"]) =>
        selection.system?.some(
            (s) => !s.query?.where && s.query?.limit === undefined && !s.query?.offset && !s.query?.after
        );
    // Only the queue owner can compare sequence numbers. Carry its answer with the selected
    // pending action, including through intermediate replicas with their own forwarding queue.
    const pendingForView = (entry: LocalAction, first?: PendingAction, view?: PlannedView): PendingAction => {
        const pending = publicAction(entry);
        const blocker =
            first && entry.state === "queued" && !unresolvedDispatch(entry) && first.sequence < entry.sequence
                ? first.invocation.id
                : entry.blockedBy;
        if (!blocker) return pending;
        return {
            ...pending,
            blockedBy:
                view &&
                !inspectsAll(view.selection) &&
                (blocker === true || !view.selection.actionIds.includes(blocker))
                    ? true
                    : blocker,
        };
    };
    const checkSource = (stored: Position) =>
        stored.source !== sourceId ||
        stored.changeScope !== changeScope ||
        (stored.mode === "parent") !== Boolean(parentSession)
            ? fault("SourceMismatch", "Replica source changed; reset this namespace explicitly.")
            : Effect.void;
    const position = Effect.fnUntraced(function* (tx: ReadTransaction) {
        const stored = yield* tx.get(positions.progress, progressKey);
        if (!stored) return yield* missingPosition();
        yield* checkSource(stored);
        return stored;
    });
    let rewriting = false;
    // Another release may arrive before the previous one has finished its
    // physical rewrite. Drain that revision one bounded transaction at a time
    // with its own codecs before interpreting the next edge.
    const finishPriorRewrite = Effect.gen(function* () {
        const change = options.onDefinitionChange;
        if (!change || change === "error" || !(yield* options.tables.get(positions.work, "rewrite"))) return;
        const previous = yield* options.tables.transaction(positions.open);
        if (!previous?.rewrite) return;
        if (previous.position.source !== sourceId)
            return yield* fault("SourceMismatch", "Unexpected replica source.");
        if (
            sameDefinitionContract(previous.signature, true) &&
            (change === "reset" || change.migrate.revision === previous.revision)
        )
            return;
        const prior = yield* Effect.try({
            try: () => {
                if (change !== "reset") resolveUpgrade(change.migrate, options.ir, previous);
                const ir = Table.make<OntologyIR>({ name: "prior" }).decode(previous.signature);
                const schemas = compileEffectSchemas(ir);
                return new Map(
                    previous.rewrite!.remaining.map((rule) => {
                        const type = ir.objectTypes.find((t) => t.name === rule.objectType)!;
                        const old = cacheView(ir, type, schemas, name, previous.position.mode === "parent");
                        old.reader.adapt = adaptRow(rule);
                        return [rule.objectType, old.view] as const;
                    })
                );
            },
            catch: (cause) => fault("SchemaMismatch", "Cannot finish the previous row rewrite.", cause),
        });
        while (yield* options.tables.transaction((tx) => positions.advance(tx, previous.progressKey!, prior)))
            yield* Effect.yieldNow;
    });
    let pristine = false;
    const binding = () => hydrationBinding(sourceId, signature, accessDigest, changeScope);
    const openPosition = Effect.fnUntraced(function* (tx: Transaction) {
        const stored = yield* positions.open(tx);
        pristine = !stored;
        let current: Position = stored?.position ?? {
            sequence: 0,
            source: sourceId,
            ...(changeScope ? { changeScope } : {}),
            ...(parentSession ? { mode: "parent" } : {}),
        };
        const changedAccess = !!stored && stored.position.access !== accessDigest;
        current = { ...current, access: accessDigest };
        const change = options.onDefinitionChange;
        const upgrade =
            typeof change === "object"
                ? yield* Effect.try({
                      try: () => resolveUpgrade(change.migrate, options.ir, stored),
                      catch: (cause) =>
                          fault(
                              "SchemaMismatch",
                              "The stored definition does not match the module's revision history.",
                              cause
                          ),
                  })
                : undefined;
        const migrating = !!upgrade?.steps.length;
        if (migrating && current.changeScope !== changeScope && current.changeScope && changeScope) {
            const scope = yield* Effect.try({
                try: () =>
                    JSON.stringify(
                        (JSON.parse(current.changeScope!) as string[])
                            .map((t) => upgrade!.translateObjectType(t))
                            .sort()
                    ),
                catch: () => fault("SourceMismatch", "The replica's journal scope changed."),
            });
            if (scope === changeScope) current = { ...current, changeScope };
        }
        yield* checkSource(current);
        let plan: DefinitionResetPlan | undefined;
        let rules: readonly RowRewrite[] | undefined;
        if (stored?.rewrite && (migrating || !sameDefinitionContract(stored.signature, true)))
            return yield* missingPosition();
        if (upgrade && migrating) {
            (tx as Transaction & { readonly resetVisible?: () => void }).resetVisible?.();
            rules = yield* upgradeReplica(tx, {
                namespace: options.namespace,
                name,
                plan: upgrade,
                views,
                parent: !!parentSession,
                context: options.context,
                backend: adapter,
                blobs: options.blobs,
                custom: options.customActions ?? new Set(),
                retain: retainBaseBlobs,
            });
            current = resetPosition(current);
        } else if (stored && !sameDefinitionContract(stored.signature, true)) {
            if (options.onDefinitionChange !== "reset")
                return yield* fault(
                    "SchemaMismatch",
                    "Replica definition changed; migrate or reset this namespace explicitly."
                );
            // Clear only what changed. A parent sends those types' rows again on the
            // same delivery stream or starts the stream over when it cannot.
            plan = planDefinitionReset(storedDefinition(stored.signature), options.ir);
            // The visible-change tracker must not read old rows with the new codecs.
            (tx as Transaction & { readonly resetVisible?: () => void }).resetVisible?.();
            if (plan.kind === "all" && !changedAccess) {
                yield* resetReplicaHead(tx, {
                    namespace: options.namespace,
                    blobs: options.blobs,
                    previousObjectTypes: storedObjectTypes(stored.signature),
                    ir: options.ir,
                });
                current = resetPosition(current);
            } else if (plan.kind === "types" && !changedAccess)
                yield* resetObjectTypes(tx, {
                    namespace: options.namespace,
                    blobs: options.blobs,
                    types: plan.types,
                });
        }
        if (stored && changedAccess) {
            // A migration above still translates queued actions. The old base,
            // pending upstream projections and any in-flight row rewrite must
            // not survive the change of visibility. Install a new fence atomically.
            (tx as Transaction & { readonly resetVisible?: () => void }).resetVisible?.();
            yield* resetReplicaHead(tx, {
                namespace: options.namespace,
                blobs: options.blobs,
                previousObjectTypes: storedObjectTypes(stored.signature),
                ir: options.ir,
            });
            yield* tx.clear(importedPending);
            yield* tx.clear(importedCompleted);
            current = resetPosition(current);
            plan = { kind: "all" };
            rules = [];
        }
        if (parentSession && stored && stored.signature !== signature) {
            // A cosmetic change can keep imported rows. Preserve the original
            // definition for replay and digest checks until the next delivery.
            const parent = yield* tx.get(imported, "head");
            if (parent && parent.definition === undefined)
                yield* tx.put(imported, "head", { ...parent, definition: stored.signature });
        }
        progressKey = yield* positions.install(
            tx,
            stored,
            signature,
            current,
            plan !== undefined || migrating,
            upgrade?.module.revision,
            rules
        );
        // Do not clear an installed reader on completion. A concurrent read
        // may still hold a pre-rewrite snapshot. Reopening drops the adapter.
        for (const reader of rowReaders.values()) reader.adapt = undefined;
        const active = rules ?? stored?.rewrite?.remaining ?? [];
        for (const rule of active) {
            const reader = rowReaders.get(rule.objectType);
            if (!reader) return yield* missingPosition();
            reader.adapt = adaptRow(rule);
        }
        rewriting = active.length > 0;
        return plan && { plan };
    });
    const reader = (tx: ReadTransaction, confirmed: boolean): OwnedReadTransaction => ({
        get: (type, key) =>
            boundary(
                Effect.gen(function* () {
                    const v = yield* view(type);
                    return yield* confirmed ? tx.get(v.base, key) : getVisible(tx, v, key);
                })
            ),
        loadSubset: (type, query) =>
            boundary(
                Effect.gen(function* () {
                    const v = yield* view(type);
                    return yield* confirmed ? tx.query(v.base, query) : loadVisible(tx, v, query);
                })
            ),
    });
    const clearActionRoots = Effect.fnUntraced(function* (tx: Transaction, id: string) {
        for (const row of yield* tx.query(actionRows, { where: eq(field("action"), id) }))
            yield* tx.delete(actionRows, row.key);
        for (const row of yield* tx.query(actionQueries, { where: eq(field("action"), id) }))
            yield* tx.delete(actionQueries, row.key);
    });
    const blobOwner = (id: string) => JSON.stringify(["replica", options.namespace, "outbox", id]);
    const attachmentIds = (invocation: ActionRequest) =>
        collectActionAttachments(options.ir, invocation.name, invocation.parameters).map(
            (entry) => entry.attachment.id
        );
    const deletePending = Effect.fnUntraced(function* (tx: Transaction, id: string) {
        yield* tx.delete(outbox, id);
        if (hasSubmissions) yield* tx.delete(submissions, id);
        yield* clearActionRoots(tx, id);
        if (options.blobs) yield* options.blobs.in(tx).release(blobOwner(id));
    });
    // Roots are keyed by [invocation, row identity or canonical query]. Read
    // them once per rebase, then diff within this same transaction. Never
    // retain this index across transactions, restarts or schema migrations.
    type ActionRoots = { rows: Map<Key, boolean>; queries: Set<Key> };
    const readActionRoots = Effect.fnUntraced(function* (tx: Transaction, entries: readonly PendingAction[]) {
        const byAction = new Map<string, ActionRoots>();
        for (const entry of entries) {
            if (entry.state === "blocked") break;
            byAction.set(entry.invocation.id, { rows: new Map(), queries: new Set() });
        }
        const filter =
            byAction.size === entries.length ? {} : { where: inArray(field("action"), [...byAction.keys()]) };
        for (const { key, value } of yield* tx.query(actionRows, filter))
            byAction.get(value.action)?.rows.set(key, value.write !== false);
        for (const { key, value } of yield* tx.query(actionQueries, filter))
            byAction.get(value.action)?.queries.add(key);
        return byAction;
    });
    // One action stages its changes in memory. A rejected action cannot leave partial overrides.
    const replay = Effect.fn("Replica.replay")(function* (
        tx: Transaction,
        entry: PendingAction,
        previousRoots?: ActionRoots
    ) {
        const staged = new Map<string, { type: string; key: Key; value?: ObjectValue }>();
        const keys = new Map<string, { objectType: string; key: Key }>();
        const queries = new Map<string, CompiledSubset>();
        const rememberKey = (objectType: string, key: Key) =>
            keys.set(identity(objectType, key), { objectType, key });
        let active = true;
        const guard = <A, E>(effect: Effect.Effect<A, E>) =>
            Effect.suspend<A, E | BackendError, never>(() =>
                active ? effect : Effect.fail(fault("InvalidRequest", "Replay transaction is closed."))
            );
        const read = reader(tx, false);
        const local: OwnedTransaction = {
            patch: (type, key, patches) =>
                guard(
                    Effect.gen(function* () {
                        let value = yield* local.get(type, key);
                        if (!value) return yield* fault("NotFound", "Object not found.");
                        for (const patch of patches) {
                            if (!patch.path.length)
                                return yield* fault("InvalidRequest", "Patch paths cannot be empty.");
                            value = yield* Effect.try({
                                try: () => patchAtPath(value!, patch.path, patch.value),
                                catch: (cause) => fault("InvalidRequest", "Invalid patch path.", cause),
                            });
                        }
                        if (value[definitions.get(type)!.primaryKey] !== key)
                            return yield* fault(
                                "InvalidRequest",
                                "Patches cannot change an object's identity."
                            );
                        yield* local.put(type, value);
                    })
                ),
            get: (type, key) =>
                guard(
                    Effect.suspend(() => {
                        const own = staged.get(identity(type, key));
                        rememberKey(type, key);
                        return own ? Effect.succeed(own.value) : read.get(type, key);
                    })
                ),
            loadSubset: (type, query: Query = {}) =>
                guard(
                    Effect.gen(function* () {
                        const subset = { objectType: type, query };
                        queries.set(subsetKey(subset), subset);
                        const prefix = retentionQuery(query);
                        const rows = new Map(
                            (yield* read.loadSubset(type, {
                                ...prefix,
                                limit: prefix.limit === undefined ? undefined : prefix.limit + staged.size,
                            })).map((row) => [row.key, row])
                        );
                        for (const write of staged.values())
                            if (write.type === type) {
                                if (write.value === undefined) rows.delete(write.key);
                                else rows.set(write.key, { key: write.key, value: write.value });
                            }
                        const result = yield* Effect.try({
                            try: () => evaluateQuery([...rows.values()], query),
                            catch: (cause) => fault("InvalidRequest", "Invalid replay query.", cause),
                        });
                        for (const row of result) rememberKey(type, row.key);
                        return result;
                    })
                ),
            put: (type, value) =>
                guard(
                    Effect.gen(function* () {
                        const v = yield* view(type);
                        const copy = yield* Effect.try({
                            try: () => v.base.decode(v.base.encode(value)),
                            catch: () => fault("Internal", "Mutation does not match the object definition."),
                        });
                        const key = copy[definitions.get(type)!.primaryKey];
                        if (typeof key !== "string" && typeof key !== "number")
                            return yield* fault("Internal", "Mutation has an invalid primary key.");
                        rememberKey(type, key);
                        staged.set(identity(type, key), { type, key, value: copy });
                    })
                ),
            delete: (type, key) =>
                guard(
                    Effect.flatMap(view(type), () =>
                        Effect.sync(() => {
                            rememberKey(type, key);
                            staged.set(identity(type, key), { type, key });
                        })
                    )
                ),
        };
        const resolved = yield* options
            .execute(local, entry.invocation, { optimistic: entry.optimistic })
            .pipe(
                Effect.onExit((exit) =>
                    Effect.gen(function* () {
                        // A failed prediction retains both old and newly read
                        // dependencies. Only successful replay can release old ones.
                        const action = entry.invocation.id;
                        if (!previousRoots && Exit.isSuccess(exit)) yield* clearActionRoots(tx, action);
                        for (const [id, row] of keys) {
                            const key = JSON.stringify([action, id]);
                            // A rejected prediction can add dependencies, but cannot
                            // weaken a previous write into a read. Old rows without
                            // modes are conservatively treated as writes.
                            const write = staged.has(id) || Exit.isFailure(exit);
                            if (previousRoots?.rows.get(key) !== write)
                                yield* tx.put(actionRows, key, { action, ...row, identity: id, write });
                            previousRoots?.rows.delete(key);
                        }
                        for (const [id, subset] of queries) {
                            const key = JSON.stringify([action, id]);
                            if (!previousRoots?.queries.delete(key))
                                yield* tx.put(actionQueries, key, { action, subset });
                        }
                        if (previousRoots && Exit.isSuccess(exit)) {
                            for (const key of previousRoots.rows.keys()) yield* tx.delete(actionRows, key);
                            for (const key of previousRoots.queries) yield* tx.delete(actionQueries, key);
                        }
                    })
                ),
                Effect.ensuring(
                    Effect.sync(() => {
                        active = false;
                    })
                )
            );
        if (entry.optimistic)
            for (const write of staged.values()) {
                const v = views.get(write.type)!;
                notePrediction(write.type);
                yield* retainRowBlobs(tx, write.type, write.key, write.value, "overlay");
                if (write.value === undefined) yield* deleteVisible(tx, v, write.key);
                else yield* putVisible(tx, v, write.key, write.value);
            }
        const invocation = resolved ? { ...entry.invocation, parameters: resolved } : entry.invocation;
        if (options.blobs)
            yield* options.blobs.in(tx).retain(blobOwner(invocation.id), attachmentIds(invocation));
        const prediction =
            entry.optimistic && (staged.size > 0 || predictors.has(invocation.name)) ? "applied" : "none";
        // Replaying the overlay can change its rows without changing the
        // submission. Do not rewrite its parameters, receipt or indexes then.
        if (
            invocation === entry.invocation &&
            entry.prediction === prediction &&
            entry.predictionFailure === undefined &&
            entry.predictionMessage === undefined
        )
            return entry;
        const { predictionFailure: _failure, predictionMessage: _message, ...previous } = entry;
        return { ...previous, invocation, prediction } satisfies PendingAction;
    });
    // Source prediction: keep the invocation exactly as requested (the source resolves
    // its defaults) and retain its staged attachments until it is forwarded.
    const forwardOnly = Effect.fnUntraced(function* (tx: Transaction, entry: PendingAction) {
        if (options.blobs)
            yield* options.blobs
                .in(tx)
                .retain(blobOwner(entry.invocation.id), attachmentIds(entry.invocation));
        return { ...entry, prediction: "none" as const };
    });
    const discardFailedTail = Effect.fnUntraced(function* (tx: Transaction) {
        for (const candidate of yield* pendingIn(tx)) {
            // A restarted queue can have a different failure policy. Never
            // abandon a committed sibling when the client switches to discard-all.
            if (candidate.receipt) continue;
            // Deliver the rejection to waiting clients after removing executable intent.
            // This uses the same bounded result retention as successful completions.
            yield* tx.put(completed, candidate.invocation.id, {
                ...candidate,
                state: "blocked",
                completedAt: yield* Clock.currentTimeMillis,
                failure: candidate.failure ?? "Conflict",
                failureMessage:
                    candidate.failureMessage ?? "An earlier action failed; this queued action was discarded.",
                failureRetryable: candidate.failureRetryable ?? false,
                failureOutcome:
                    candidate.failureOutcome ?? (candidate.attempts === 0 ? "not-committed" : "unknown"),
            });
            yield* deletePending(tx, candidate.invocation.id);
        }
        // A subsequent demand must obtain confirmed data again after abandoning local intent.
        for (const row of yield* tx.query(coverage)) yield* tx.delete(coverage, row.key);
    });
    const recordFailure = Effect.fnUntraced(function* (
        tx: Transaction,
        entry: PendingAction,
        error: BackendError,
        idempotent: boolean
    ) {
        // A rejected retry does not resolve an earlier dispatch whose reply was lost.
        const ambiguous = entry.failureOutcome === "unknown" || isUnknownActionOutcome(error);
        const requiresAcknowledgement =
            ambiguous && (!idempotent || entry.retryRequiresAcknowledgement === true);
        const retry =
            !requiresAcknowledgement &&
            error.retryable &&
            entry.attempts - (entry.retryFromAttempt ?? 0) <= maxRetries;
        const now = yield* Clock.currentTimeMillis;
        const failed: PendingAction = {
            ...entry,
            state: retry ? "queued" : "blocked",
            retryRequiresAcknowledgement: requiresAcknowledgement,
            failure: error.kind,
            failureMessage: error.message,
            failureIssues: error.issues,
            failureOutcome: ambiguous ? "unknown" : "not-committed",
            failureRetryable: error.retryable,
            nextAttemptAt: retry
                ? now +
                  Math.max(
                      error.retryAfterMs ?? 0,
                      Math.min(
                          60_000,
                          retryDelayMs * 2 ** Math.min(16, entry.attempts - (entry.retryFromAttempt ?? 0) - 1)
                      )
                  )
                : undefined,
        };
        yield* tx.put(outbox, entry.invocation.id, failed);
        // Discard means abandon local intent, not cancel a remote execution.
        if (!retry && options.outbox?.failureStrategy === "discard-all") yield* discardFailedTail(tx);
        // A retry settles the outcome with a receipt; otherwise nothing will.
        return ambiguous && !retry;
    });
    // An outcome that may have committed and will not be retried leaves no receipt to read
    // back, and the action may have changed rows its prediction never touched. As with a
    // receipt whose affected list is incomplete, every age-based confirmation is due: the
    // subsets readers demand reload now (served stale meanwhile, within the bound) and
    // stored ones reload on their next demand.
    const revalidateAfterUnknownOutcome = Effect.suspend(() => {
        if (parentSession || fullJournal) return Effect.void;
        const types = new Set([...definitions.keys()].filter((type) => !journalFor(type)));
        if (serveStale) return access(markRevalidate(types, true));
        for (const type of types) coverageGenerations.set(type, Symbol());
        return access(
            tables.transaction((tx) =>
                Effect.gen(function* () {
                    for (const row of yield* tx.query(coverage))
                        if (!row.value.invalidated)
                            yield* tx.put(coverage, row.key, { ...row.value, invalidated: true });
                })
            )
        ).pipe(Effect.andThen(wakeState));
    });
    const rebase = Effect.fn("Replica.rebase")(function* (tx: Transaction) {
        const cleared = [...overlaysInUse];
        yield* Effect.annotateCurrentSpan({ overlays: cleared.length });
        for (const type of cleared) {
            yield* clearRowBlobs(tx, type, "overlay");
            yield* tx.clear(views.get(type)!.overrides);
        }
        // A type stays if anything (this rebase's replays included) wrote its overlay after the clear.
        const writes = new Map(cleared.map((type) => [type, overlayWrites.get(type) ?? 0]));
        afterCommit(tx, () => {
            for (const type of cleared)
                if ((overlayWrites.get(type) ?? 0) === writes.get(type)) overlaysInUse.delete(type);
        });
        let blocked = false;
        const pending = yield* pendingIn(tx);
        let dependencies: Map<string, ActionRoots> | undefined;
        for (const entry of pending) {
            if (blocked || entry.state === "blocked") {
                blocked = true;
                // Not replayed while the queue is stopped at a blocked action: it is no
                // longer reflected locally, whatever its last replay did.
                // Entries stored before `prediction` existed default to their optimism.
                if ((entry.prediction ?? (entry.optimistic ? "applied" : "none")) === "applied") {
                    const { predictionFailure: _failure, predictionMessage: _message, ...rest } = entry;
                    yield* tx.put(outbox, entry.invocation.id, { ...rest, prediction: "dropped" });
                }
                continue;
            }
            if (
                sourcePredicts ||
                (entry.receipt &&
                    entry.prediction === "dropped" &&
                    entry.predictionFailure === "SchemaMismatch")
            )
                continue;
            dependencies ??= yield* readActionRoots(tx, pending);
            const result = yield* Effect.result(
                boundary(replay(tx, entry, dependencies.get(entry.invocation.id)))
            );
            if (result._tag === "Success") {
                if (result.success !== entry) yield* tx.put(outbox, entry.invocation.id, result.success);
                continue;
            }
            // Only the local prediction is dropped: the action stays pending and is still
            // sent, and the source decides its outcome. A prediction can fail without
            // anything being wrong, e.g. newer data changed what it reads. Later actions
            // keep replaying without this one's writes (as Zero does on rebase).
            yield* Effect.annotateCurrentSpan({
                droppedPrediction: entry.invocation.id,
                droppedPredictionKind: result.failure.kind,
            });
            yield* tx.put(outbox, entry.invocation.id, {
                ...entry,
                prediction: "dropped",
                predictionFailure: result.failure.kind,
                predictionMessage: result.failure.message,
            });
        }
    });
    yield* boundary(finishPriorRewrite);
    yield* boundary(
        tables.transaction((tx) =>
            Effect.gen(function* () {
                // In the startup transaction, so a startup failure (for example an index that a
                // changed primary key cannot reuse) rolls the reset back with it.
                resetFrom = yield* openPosition(tx).pipe(
                    Effect.withSpan("Replica.make.checkDefinitionChange")
                );
                // One designated owner opens this namespace. Query/read leases from
                // a previous incarnation are volatile; pins and outbox roots are separate.
                for (const { objectType, index } of pinnedIndexes)
                    yield* tx.ensureIndex(views.get(objectType)!.base, index, { automatic: true });
                const startedAt = yield* Clock.currentTimeMillis;
                previousDemand = (yield* tx.query(roots))
                    .filter(
                        (row) =>
                            row.value.kind === "remote" &&
                            (row.value.releasedAt === undefined ||
                                startedAt - row.value.releasedAt <= idleRetentionMs)
                    )
                    .map((row) => ({
                        objectType: row.value.objectType,
                        ...(row.value.query ? { query: row.value.query } : {}),
                    }));
                yield* tx.clear(roots);
                yield* tx.ensureIndex(roots, { name: "objectType", field: field("objectType") });
                yield* tx.ensureIndex(retention, { name: "accessedAt", field: field("accessedAt") });
                yield* tx.ensureIndex(outbox, { name: "state", field: field("state") });
                yield* tx.ensureIndex(outbox, { name: "sequence", field: field("sequence") });
                if (parentSession)
                    yield* tx.ensureIndex(outbox, { name: "includedInBase", field: field("includedInBase") });
                yield* tx.ensureIndex(completed, { name: "completedAt", field: field("completedAt") });
                yield* tx.ensureIndex(journalReceipts, { name: "observedAt", field: field("observedAt") });
                yield* tx.ensureIndex(coverage, { name: "updatedAt", field: field("updatedAt") });
                yield* tx.ensureIndex(coverage, { name: "objectType", field: field("subset", "objectType") });
                yield* tx.ensureIndex(coverage, { name: "invalidated", field: field("invalidated") });
                yield* tx.ensureIndex(actionRows, { name: "action", field: field("action") });
                yield* tx.ensureIndex(actionRows, { name: "identity", field: field("identity") });
                yield* tx.ensureIndex(actionQueries, { name: "action", field: field("action") });
                yield* tx.ensureIndex(actionQueries, {
                    name: "objectType",
                    field: field("subset", "objectType"),
                });
                // Filters persisted by an older storage format no longer validate. Drop
                // them so coverage checks and retention never evaluate an unreadable query.
                const readable = (subset: CompiledSubset) => {
                    try {
                        evaluateQuery([], subset.query ?? {});
                        return true;
                    } catch {
                        return false;
                    }
                };
                for (const row of yield* tx.query(coverage)) {
                    if (!readable(row.value.subset)) yield* tx.delete(coverage, row.key);
                    else latestTime = Math.max(latestTime ?? row.value.updatedAt, row.value.updatedAt);
                }
                for (const row of yield* tx.query(actionQueries))
                    if (!readable(row.value.subset)) yield* tx.delete(actionQueries, row.key);
                // Overlays hold only the predictions of pending actions, and every rebase commits
                // with the write that caused it. With nothing pending, every overlay is empty, so
                // none needs clearing now or by the next rebase.
                if ((yield* pendingIn(tx)).length) yield* rebase(tx);
                else overlaysInUse.clear();
                hasSubmissions = !!(yield* tx.keys(submissions, { limit: 1 })).length;
            })
        )
    );
    if (resetFrom !== undefined) {
        const { plan } = resetFrom;
        resetFrom = undefined;
        yield* Effect.logWarning("Replica cache reset for a changed definition or authorization", {
            namespace: options.namespace,
            schemaHash,
            reset: plan.kind === "types" ? [...plan.types] : plan.kind,
        });
    }
    const publicRow = (type: string, object: ObjectValue, key?: Key) =>
        withObjectSources({
            ir: options.ir,
            objectType: definitions.get(type)!,
            object,
            key,
        });
    const publicRows = (type: string, rows: readonly { key: Key; value: ObjectValue }[]) =>
        rows.map((row) => ({ ...row, value: publicRow(type, row.value, row.key) }));
    const readOutside = (confirmed: boolean): OwnedReadTransaction => ({
        get: (type, key) =>
            boundary(
                Effect.andThen(
                    open,
                    tables
                        .read((tx) => reader(tx, confirmed).get(type, key))
                        .pipe(
                            Effect.map((row) => (row === undefined ? undefined : publicRow(type, row, key)))
                        )
                )
            ),
        loadSubset: (type, query) =>
            boundary(
                Effect.andThen(
                    open,
                    tables
                        .read((tx) => reader(tx, confirmed).loadSubset(type, query))
                        .pipe(Effect.map((rows) => publicRows(type, rows)))
                )
            ),
    });
    const loadSubset = (subset: CompiledSubset, reason: ReplicaLoad["reason"], maxCandidates?: number) =>
        diagnostics.load(
            { operation: "loadSubset", reason, subset },
            readObjects(
                adapter,
                objectSubset(subset.objectType, subset.query),
                maxCandidates !== undefined && Number.isSafeInteger(maxCandidates)
                    ? {
                          readLimits: {
                              maxOverfetchFactor: adapter.readLimits?.maxOverfetchFactor ?? Infinity,
                              maxUnboundedRows: Math.min(
                                  adapter.readLimits?.maxUnboundedRows ?? Infinity,
                                  maxCandidates
                              ),
                          },
                      }
                    : undefined
            ).pipe(
                Effect.flatMap((snapshot) =>
                    resolveSubsetSnapshot(
                        options.ir,
                        objectSubset(subset.objectType, subset.query),
                        snapshot,
                        options.context
                    )
                )
            ),
            (snapshot) => ({
                rows: snapshot.snapshot.rows.length,
                fetchedRows: snapshot.snapshot.fetchedRows,
                pushdown: snapshot.snapshot.pushdown,
                complete: snapshot.snapshot.complete,
            })
        );
    interface Settled {
        /** Ends this fetch's sequence numbers; an uncommitted write releases its row claims. */
        readonly settle: (committed: boolean) => void;
    }
    // Every prepared write must be settled once its transaction commits or fails.
    const settleWrites =
        (writes: readonly Settled[]) =>
        <A, E, R>(self: Effect.Effect<A, E, R>) =>
            self.pipe(
                Effect.onExit((exit) =>
                    Effect.sync(() => {
                        for (const write of writes) write.settle(Exit.isSuccess(exit));
                    })
                )
            );
    // The last row of a window that came back full, as a cursor in the window's order. A
    // lookup by primary key has no rows after it, so it is not treated as a window.
    const windowEnd = (
        objectType: string,
        query: Query | undefined,
        rows: readonly Row<ObjectValue>[]
    ): Cursor | undefined => {
        const prefix = retentionQuery(query);
        return prefix.limit !== undefined &&
            prefix.limit > 0 &&
            rows.length >= prefix.limit &&
            primaryKeyLookup(query, definitions.get(objectType)!.primaryKey) === undefined
            ? cursorOf(rows[prefix.limit - 1]!, prefix)
            : undefined;
    };
    const pastEnd = (row: Row<ObjectValue>, window: Query, end: Cursor) =>
        evaluateQuery([row], { orderBy: window.orderBy, after: end }).length > 0;
    // Cached rows a window's order places at or before `end`, read in that order.
    const rowsThrough = Effect.fnUntraced(function* (
        tx: ReadTransaction,
        base: ReadTable<ObjectValue>,
        window: Query,
        end: Cursor
    ) {
        const found: Row<ObjectValue>[] = [];
        const size = Math.max(128, (window.limit ?? 0) + 1);
        for (let after = window.after; ;) {
            const page = yield* tx.query(base, {
                where: window.where,
                orderBy: window.orderBy,
                after,
                limit: size,
            });
            for (const row of page) {
                if (pastEnd(row, window, end)) return found;
                found.push(row);
            }
            if (page.length < size) return found;
            after = cursorOf(page.at(-1)!, window);
        }
    });
    // An edit can leave a window covered but change the number of rows before
    // its end. Only the latest clean install can reuse its original count and
    // cursor directly. Any other write makes us check the confirmed index.
    const windowVersions = new Map<string, { readonly installed?: string }>();
    const retryWindow = Symbol("retry-window");
    // A put can fill a previously short watch without sending an invalidation
    // hint. That watch now proves only its own prefix. A larger watch may still
    // be short, including when it borrowed the original proof and never loaded
    // a page of its own. Materialize a boundary only on crossing a limit.
    const settleShortWindows = Effect.fnUntraced(function* (
        tx: Transaction,
        base: ReadTable<ObjectValue>,
        proof: Row<Coverage>,
        event: { changes: readonly SubsetWatchChange[] } | { released: DemandEntry }
    ) {
        const windows = windowsByFilter.get(String(proof.key));
        const { rowKeys, subset } = proof.value;
        if (!windows || !rowKeys) return;
        const released = "released" in event ? event.released : undefined;
        if (maintains(demands.get(String(proof.key)), released)) return;
        let updated: Key[];
        if ("changes" in event) {
            // A common update changes no membership. Avoid allocating the
            // whole key set or writing coverage for it.
            if (event.changes.length === 1) {
                const change = event.changes[0]!;
                if (
                    change.kind === "exit" ||
                    rowKeys.includes(change.key) ===
                        (change.kind === "put" && affectsCoverage(change, subset.query))
                )
                    return;
            }
            const keys = new Set(rowKeys);
            let changed = false;
            for (const change of event.changes) {
                if (change.kind === "exit") continue; // Its identity repair could still match this filter.
                if (change.kind === "put" && affectsCoverage(change, subset.query)) {
                    if (!keys.has(change.key)) {
                        keys.add(change.key);
                        changed = true;
                    }
                } else if (keys.delete(change.key)) changed = true;
            }
            if (!changed) return;
            updated = [...keys];
        } else {
            let limit = 0;
            for (const entry of windows) limit = Math.max(limit, entry.subset.query!.limit!);
            const rows = yield* tx.query(base, { where: subset.query?.where, limit });
            updated = rows.map((row) => row.key);
        }
        const next = { ...proof.value, rowKeys: updated };
        for (const entry of windows) {
            if ((!released && !withinWindow(entry, proof.value)) || withinWindow(entry, next)) continue;
            const { query, objectType } = entry.subset;
            const rows = yield* tx.query(base, query);
            const end = windowEnd(objectType, query, rows);
            if (!end) continue;
            yield* tx.put(coverage, subsetKey(entry.subset), {
                ...next,
                subset: entry.subset,
                rowKeys: rows.map((row) => row.key),
                windowEnd: end,
            });
        }
        if (!stillWatched({ key: proof.key, value: next }, released)) next.invalidated = true;
        yield* tx.put(coverage, proof.key, next);
    });
    // A full window stays proven while the cache holds as many rows at or before where it
    // ended as its limit: rows entering the window arrive through a watch or another load,
    // but when one leaves (changed, removed, or kept out of an install by a newer write) the
    // row that takes its place was never fetched. Called in every transaction that changes
    // or removes base rows of a source without a change journal. A window that no longer
    // holds is marked invalid, and its demand loads it again.
    const settleWindows = Effect.fnUntraced(function* (
        tx: Transaction,
        objectType: string,
        installed?: string,
        changes?: readonly SubsetWatchChange[]
    ) {
        if (journalFor(objectType)) return;
        afterCommit(tx, () => windowVersions.set(objectType, { installed }));
        const v = yield* view(objectType);
        const lost: string[] = [];
        for (const { key, value: record } of yield* tx.query(coverage, {
            where: usableCoverageFor(objectType),
        })) {
            if (!record.complete || record.invalidated) continue;
            if (!record.windowEnd) {
                if (changes && windowsByFilter.has(String(key)))
                    yield* settleShortWindows(tx, v.base, { key, value: record }, { changes });
                continue;
            }
            const window = retentionQuery(record.subset.query);
            const [last] = yield* tx.query(v.base, { ...window, offset: window.limit! - 1, limit: 1 });
            if (last && !pastEnd(last, window, record.windowEnd)) continue;
            yield* tx.put(coverage, key, { ...record, invalidated: true });
            lost.push(String(key));
        }
        if (!lost.length) return;
        yield* Effect.annotateCurrentSpan("windowsLost", lost.length);
        afterCommit(tx, () => {
            for (const key of lost) {
                const demand = demands.get(key);
                if (demand && (!demand.loadFailure || demand.loadFailure.error.retryable)) demand.revision++;
            }
            if (!closed) Queue.offerUnsafe(queue, undefined);
        });
    });
    const freshWindow = Effect.fnUntraced(function* (
        tx: ReadTransaction,
        backend: OntologyBackendService,
        record: Row<Coverage>
    ) {
        const value = record.value;
        if (
            !value.complete ||
            value.invalidated ||
            value.revalidate ||
            !value.windowEnd ||
            (journalFor(value.subset.objectType) && value.barrierCursor !== undefined)
        )
            return false;
        const proof = yield* coverageProofIn(tx, backend, yield* Clock.currentTimeMillis, value.subset, [
            record,
        ]);
        return proof?.stale === false;
    });
    const planWindow = Effect.fnUntraced(function* (
        tx: ReadTransaction,
        backend: OntologyBackendService,
        objectType: string,
        prefix: Query,
        headroom: number
    ) {
        const limit = prefix.limit!;
        const version = windowVersions.get(objectType);
        const records = yield* tx.query(coverage, { where: usableCoverageFor(objectType) });
        // Match the filter, order and starting cursor independently of the growing limit.
        // A different cursor must fit entirely inside a proven leading window.
        const probe = { objectType, query: { ...prefix, offset: 0, limit: 1 } };
        let best: { record: Row<Coverage>; limit: number; moving: boolean } | undefined;
        for (const record of records) {
            const prior = record.value;
            if (!prior.windowEnd || !prior.rowKeys?.length) continue;
            const window = retentionQuery(prior.subset.query);
            if (!window.limit) continue;
            const range = { objectType, query: window };
            const moving = !coversSubset(probe, range);
            if (
                moving &&
                (!prefix.after ||
                    window.after ||
                    !coversSubset({ objectType, query: { ...probe.query, after: undefined } }, range))
            )
                continue;
            // Prefer the longest matching anchor, then an enclosing leading window.
            if (best && (best.moving === moving ? window.limit <= best.limit : moving)) continue;
            if ((!moving && window.limit >= limit) || !(yield* freshWindow(tx, backend, record))) continue;
            best = { record, limit: window.limit, moving };
        }
        if (!best) return;
        const {
            record: { key, value: prior },
            moving,
        } = best;
        let keys = prior.rowKeys!;
        let after = prior.windowEnd!;
        if (moving || version?.installed !== key) {
            const v = yield* view(objectType);
            const rows = yield* tx.query(v.base, {
                ...prefix,
                limit: moving ? limit : Math.min(keys.length, limit + headroom),
            });
            // Never cross the proven end, even if unrelated rows are cached.
            const count = moving ? limit : best.limit;
            if (rows.length < count || pastEnd(rows[count - 1]!, prefix, after)) return;
            const through = pastEnd(rows.at(-1)!, prefix, after) ? rows.slice(0, count) : rows;
            keys = through.map((row) => row.key);
            after = cursorOf(through.at(-1)!, prefix);
        }
        return {
            key,
            keys,
            after,
            version,
            updatedAt: prior.updatedAt,
            tail:
                keys.length >= limit
                    ? undefined
                    : {
                          objectType,
                          query: {
                              where: prefix.where,
                              orderBy: prefix.orderBy,
                              after,
                              limit: limit + headroom - keys.length,
                          },
                      },
        };
    });
    const prepareSnapshot = (
        subset: CompiledSubset,
        keys?: readonly Key[],
        requireComplete = false,
        reason: ReplicaLoad["reason"] = "demand",
        reuseWindow = false,
        initial?: Effect.Success<ReturnType<typeof loadSubset>>
    ) =>
        Effect.suspend(() => {
            const sequences = [beginFetch()];
            return prepareSnapshotIn(
                sequences,
                subset,
                keys,
                requireComplete,
                reason,
                reuseWindow,
                initial
            ).pipe(
                Effect.onExit((exit) =>
                    Exit.isSuccess(exit)
                        ? Effect.void
                        : Effect.sync(() => {
                              for (const sequence of sequences) endFetch(sequence);
                          })
                )
            );
        });
    const prepareSnapshotIn = Effect.fn("Replica.loadSnapshot")(function* (
        sequences: number[],
        subset: CompiledSubset,
        keys: readonly Key[] | undefined,
        requireComplete: boolean,
        reason: ReplicaLoad["reason"],
        reuseWindow: boolean,
        initial?: Effect.Success<ReturnType<typeof loadSubset>>
    ) {
        const sequence = sequences[0]!;
        const backend = adapter;
        yield* Effect.annotateCurrentSpan("objectType", subset.objectType);
        const generation = coverageGenerations.get(subset.objectType);
        const revalidation = revalidateGenerations.get(subset.objectType);
        const demandKey = subsetKey(subset);
        const capturedDemand = demands.get(demandKey);
        const demandRevision = capturedDemand?.revision;
        // A provisional install stores the rows and leaves coverage as it was: its fetch was
        // invalidated, so it proves nothing, and the load that refetches writes the coverage
        // (see `runLoad`). Earlier confirmed coverage keeps serving cached reads meanwhile.
        let provisional = false;
        // A page did not establish a watch on this device. Its rows can
        // render offline, but only a journal can close the handoff gap.
        const invalidated = () =>
            (!!initial && !journalFor(subset.objectType)) ||
            coverageGenerations.get(subset.objectType) !== generation ||
            demands.get(demandKey) !== capturedDemand ||
            capturedDemand?.revision !== demandRevision;
        // Local reads apply their own offset. Install the complete leading prefix
        // so a pushed-down offset is not applied twice against a cold cache.
        const prefix = subset.query ? retentionQuery(subset.query) : undefined;
        // A window is asked for with a few rows of headroom after it. They are the rows that
        // take a place in the window when one of its rows leaves, so that change (and a
        // pending action's prediction of it) is answered from rows the source returned,
        // not from whatever else the cache holds, and without loading the window again.
        const windowRequest =
            !journalFor(subset.objectType) &&
            !keys &&
            prefix?.limit !== undefined &&
            prefix.limit > 0 &&
            primaryKeyLookup(prefix, definitions.get(subset.objectType)!.primaryKey) === undefined;
        // The original logical prefix sets the ceiling. Widening for spare rows
        // must not give a remote adapter a second multiplication of that ceiling.
        let limits = backend.readLimits;
        for (const bound of readBounds.get(demandKey) ?? [])
            limits = intersectReadLimits(limits, bound.limits);
        const budget = limits
            ? readBudget(limits, requestedRows(prefix, definitions.get(subset.objectType)!.primaryKey))
            : Infinity;
        const headroom = windowRequest ? Math.min(windowHeadroom(prefix.limit!), budget - prefix.limit!) : 0;
        const request = prefix
            ? { ...subset, query: headroom ? { ...prefix, limit: prefix.limit! + headroom } : prefix }
            : subset;
        let extension: Effect.Success<ReturnType<typeof planWindow>>;
        let resolved: Effect.Success<ReturnType<typeof loadSubset>> | undefined = initial;
        if (reuseWindow && reason === "demand" && windowRequest && prefix.orderBy?.length) {
            extension = yield* boundary(
                tables.read((tx) => planWindow(tx, backend, subset.objectType, prefix, headroom))
            );
            if (extension) {
                const { keys: retained, tail } = extension;
                // Install only new rows. Replaying the prefix would overwrite edits
                // and renew timestamps for rows we did not fetch.
                resolved = tail
                    ? yield* loadSubset(tail, reason, budget - retained.length).pipe(
                          Effect.catch((error) =>
                              error.kind === "NotImplemented" ? Effect.succeed(undefined) : Effect.fail(error)
                          )
                      )
                    : {
                          requested: request,
                          fulfilled: request,
                          fulfilledRows: [],
                          snapshot: { complete: true, rows: [], fulfilledSubset: undefined },
                      };
                // The retained rows and the suffix were read at different times, and a source
                // without a change journal names no position that ties them together. A row that
                // moved from after the cursor to before it in between is in neither. A full suffix
                // leaves such a change to the next refresh, as any change not yet seen. A short one
                // would end the list, and prove its whole filter, without that row: read the
                // original bound again, at one time.
                const exhausted = tail && resolved && resolved.snapshot.rows.length < tail.query.limit;
                const keys = new Set(retained);
                if (
                    !resolved?.snapshot.complete ||
                    exhausted ||
                    resolved.snapshot.rows.some((row) => keys.has(row.key))
                )
                    return Object.assign((_tx: Transaction) => Effect.succeed(retryWindow), {
                        restart: true,
                        provisional: () => {},
                        settle: () => {
                            for (const fetched of sequences) endFetch(fetched);
                        },
                    }) satisfies Settled;
            }
        }
        resolved ??= yield* loadSubset(request, reason, budget);
        const snapshot = resolved.snapshot;
        if (scopeTypes && journalFor(subset.objectType) && snapshot.cursor === undefined)
            return yield* fault("InvalidResponse", "A scoped journal snapshot requires a position.");
        const expanded = options.storeBroaderSubsets === true;
        // A complete window that came back with fewer rows than its limit returned every
        // row its filter matches. Store all of those rows, and next to the window's own
        // coverage record write one for the filter alone (no order or limit), so other
        // windows, cursors and narrower filters over it are answered locally.
        // An extended window is never short: its suffix came back full, or it restarted.
        const whole = extension
            ? false
            : shortWindowFilter(resolved.fulfilled.query, snapshot.complete, resolved.fulfilledRows.length);
        const broader: CompiledSubset | undefined =
            whole !== false
                ? { objectType: subset.objectType, ...(whole ? { query: whole } : {}) }
                : expanded && !extension
                  ? resolved.fulfilled
                  : undefined;
        const storedSubset = broader ?? subset;
        const storedRows = broader ? resolved.fulfilledRows : snapshot.rows;
        const windowed = !journalFor(subset.objectType) && snapshot.complete && !keys;
        const requestEnd = !windowed
            ? undefined
            : extension && !extension.tail
              ? extension.after
              : windowEnd(subset.objectType, extension?.tail?.query ?? request.query, snapshot.rows);
        const storedWindow = extension?.tail?.query ?? retentionQuery(storedSubset.query);
        const storedEnd = !windowed
            ? undefined
            : broader
              ? windowEnd(subset.objectType, storedWindow, storedRows)
              : requestEnd;
        yield* Effect.annotateCurrentSpan({
            rows: snapshot.rows.length,
            storedRows: storedRows.length,
            reason,
        });
        let repairCandidates = 0;
        let repairRequests = 0;
        let repairRows = 0;
        if (requireComplete && !snapshot.complete)
            return yield* fault("Unavailable", "Action read-back was incomplete.");
        const v = yield* view(subset.objectType);
        const repaired = new Map<Key, ObjectValue | undefined>();
        // Identity repairs fetch later than the snapshot, under their own sequence.
        const repairedBy = new Map<Key, number>();
        // A filtered absence is not a deletion: an object can move out of a
        // filter or a top-k window. Watch-only sources must repair those cached
        // candidates by identity before the local query can be evaluated again.
        if (keys) {
            for (const key of keys) repaired.set(key, undefined);
            for (const row of snapshot.rows) {
                if (!keys.includes(row.key))
                    return yield* fault("InvalidResponse", "Action read-back returned an unrequested key.");
                repaired.delete(row.key);
            }
        } else if (
            !journalFor(subset.objectType) &&
            snapshot.complete &&
            (extension ? extension.tail : !isWholeCollection(storedSubset.query))
        ) {
            const returned = new Set(storedRows.map((row) => row.key));
            // A full window says nothing about the rows after it, so only cached rows its own
            // order places inside it contradict the source: they changed or were removed
            // there, and would sort into the local window. Reading back every cached row the
            // filter matches would fetch the whole cached type again each time a window loads.
            const candidates = storedEnd
                ? yield* boundary(tables.read((tx) => rowsThrough(tx, v.base, storedWindow, storedEnd)))
                : yield* boundary(
                      tables.query(v.base, {
                          where: storedWindow.where,
                          ...(storedWindow.after
                              ? { orderBy: storedWindow.orderBy, after: storedWindow.after }
                              : {}),
                      })
                  );
            const missing = candidates.filter((row) => !returned.has(row.key)).map((row) => row.key);
            repairCandidates = missing.length;
            for (let offset = 0; offset < missing.length; offset += 128) {
                const keys = missing.slice(offset, offset + 128);
                repairRequests++;
                const repairSequence = beginFetch();
                sequences.push(repairSequence);
                const repairResult = yield* loadSubset(
                    {
                        objectType: subset.objectType,
                        query: {
                            where: inArray(field(definitions.get(subset.objectType)!.primaryKey), keys),
                        },
                    },
                    "repair"
                );
                const repair = repairResult.snapshot;
                repairRows += repair.rows.length;
                if (!repair.complete)
                    return yield* fault("Unavailable", "Filtered snapshot repair was incomplete.");
                for (const key of keys) {
                    repaired.set(key, undefined);
                    repairedBy.set(key, repairSequence);
                }
                for (const row of repair.rows) {
                    if (!keys.includes(row.key))
                        return yield* fault(
                            "InvalidResponse",
                            "Snapshot repair returned an unrequested key."
                        );
                    repaired.set(row.key, row.value);
                }
            }
        }
        yield* Effect.annotateCurrentSpan({ repairCandidates, repairRequests, repairRows });
        const now = yield* Clock.currentTimeMillis;
        const rows = rowWriter(subset.objectType);
        // Another write to the type need not concern this window. The suffix still continues the
        // retained rows when the same rows lead up to the cursor, and every other cached row in
        // the window is one this load read or is newer than what it read.
        const continues = Effect.fnUntraced(function* (
            tx: Transaction,
            retained: readonly Key[],
            window: Query,
            end: Cursor
        ) {
            const read = new Set([...snapshot.rows.map((row) => row.key), ...repaired.keys()]);
            const cached = yield* rowsThrough(tx, v.base, window, end);
            return (
                cached.length >= retained.length &&
                cached.every((row, index) =>
                    index < retained.length
                        ? row.key === retained[index]
                        : read.has(row.key) || rows.superseded(row.key, sequence)
                )
            );
        });
        const write = (tx: Transaction) =>
            Effect.gen(function* () {
                const due = revalidateGenerations.get(subset.objectType) !== revalidation;
                if (extension) {
                    // Recheck before touching any rows. An invalidation, eviction, an expired
                    // proof or a write inside the window forces one bounded restart.
                    if (provisional || due || invalidated()) return retryWindow;
                    const value = yield* tx.get(coverage, extension.key);
                    if (
                        !value ||
                        value.updatedAt !== extension.updatedAt ||
                        !(yield* freshWindow(tx, backend, { key: extension.key, value }))
                    )
                        return retryWindow;
                    if (
                        windowVersions.get(subset.objectType) !== extension.version &&
                        !(yield* continues(tx, extension.keys, prefix!, requestEnd!))
                    )
                        return retryWindow;
                }
                if (due) yield* wakeStale;
                let inserted = 0;
                let updated = 0;
                let unchanged = 0;
                let removed = 0;
                let retentionRows = 0;
                let superseded = 0;
                const fetchedBy = (key: Key) => repairedBy.get(key) ?? sequence;
                // Returned rows count as accessed; identity repairs only when they change.
                const incoming = [
                    ...storedRows.map((row) => ({ ...row, stored: true })),
                    ...[...repaired].flatMap(([key, value]) =>
                        value === undefined ? [] : [{ key, value, stored: false }]
                    ),
                ].filter((row) => {
                    const skip = rows.superseded(row.key, row.stored ? sequence : fetchedBy(row.key));
                    if (skip) superseded++;
                    return !skip;
                });
                const properties = encryptedProperties.get(subset.objectType)!;
                // Only an unfiltered complete snapshot can prove arbitrary cached keys were removed.
                if (snapshot.complete && isWholeCollection(storedSubset.query)) {
                    const returned = new Set(storedRows.map((row) => row.key));
                    for (const [key, value] of repaired) if (value !== undefined) returned.add(key);
                    yield* scanDeliveryRows(tx, v.base, {}, (row) =>
                        boundary(
                            Effect.gen(function* () {
                                if (returned.has(row.key) || rows.superseded(row.key, sequence)) return;
                                rows.written(row.key, sequence);
                                removed++;
                                yield* retainRowBlobs(tx, subset.objectType, row.key, undefined, "base");
                                yield* tx.delete(v.base, row.key);
                                yield* tx.delete(retention, identity(subset.objectType, row.key));
                            })
                        )
                    );
                }
                for (const [key, value] of repaired) {
                    if (value !== undefined) continue;
                    if (rows.superseded(key, fetchedBy(key))) {
                        superseded++;
                        continue;
                    }
                    rows.written(key, fetchedBy(key));
                    removed++;
                    yield* retainRowBlobs(tx, subset.objectType, key, undefined, "base");
                    yield* tx.delete(v.base, key);
                    yield* tx.delete(retention, identity(subset.objectType, key));
                }
                for (let offset = 0; offset < incoming.length; offset += 128) {
                    const page = incoming.slice(offset, offset + 128);
                    // Incoming snapshots already carry native storage keys. Avoid
                    // reading primary-key index entries to rediscover those keys.
                    const attributes = { objectType: subset.objectType, rows: page.length };
                    const previous = new Map(
                        (yield* tx
                            .getMany(
                                v.base,
                                page.map((row) => row.key)
                            )
                            .pipe(Effect.withSpan("Replica.snapshot.readPrevious", { attributes }))).map(
                            (row) => [row.key, row.value]
                        )
                    );
                    const changed = yield* Effect.gen(function* () {
                        const changed: Row<ObjectValue>[] = [];
                        for (let index = 0; index < page.length; index++) {
                            const row = page[index]!;
                            if (row.value[definitions.get(subset.objectType)!.primaryKey] !== row.key)
                                return yield* fault(
                                    "InvalidResponse",
                                    "Snapshot key does not match its row."
                                );
                            rows.written(row.key, row.stored ? sequence : fetchedBy(row.key));
                            const before = previous.get(row.key);
                            const value = preserveCachedCopies(before, row.value, properties);
                            // Watch invalidations can refresh a whole collection after an
                            // unrelated edit. Preserve unchanged rows, indexes and blob roots.
                            // A provider may have moved to a new definition since
                            // this load began. The comparison bypasses Table.putMany's
                            // codec boundary, so preserve its typed failure here too.
                            if (before !== undefined) {
                                try {
                                    if (v.base.encode(before) === v.base.encode(value)) {
                                        unchanged++;
                                        continue;
                                    }
                                } catch (cause) {
                                    return yield* fault(
                                        "SchemaMismatch",
                                        "Snapshot row no longer matches the installed definition.",
                                        cause
                                    );
                                }
                            }

                            if (before === undefined) inserted++;
                            else updated++;
                            changed.push({ key: row.key, value });
                        }
                        return changed;
                    }).pipe(Effect.withSpan("Replica.snapshot.compare", { attributes }));
                    yield* retainBaseBlobs(tx, subset.objectType, changed);
                    yield* tx.putMany(v.base, changed).pipe(
                        Effect.withSpan("Replica.snapshot.putBase", {
                            attributes: {
                                objectType: subset.objectType,
                                rows: changed.length,
                                count: page.length,
                            },
                        })
                    );
                    // Returned rows were accessed by the requested snapshot. Identity
                    // repairs also inspect older cached rows outside that result; an
                    // unchanged repair must not renew an unrelated row's cache age.
                    // Changed/inserted repairs keep their existing write-access behavior.
                    const changedKeys = new Set(changed.map((row) => row.key));
                    const accessed = page.filter((row) => row.stored || changedKeys.has(row.key));
                    retentionRows += accessed.length;
                    yield* tx
                        .putMany(
                            retention,
                            accessed.map((row) => ({
                                key: identity(subset.objectType, row.key),
                                value: { objectType: subset.objectType, key: row.key, accessedAt: now },
                            }))
                        )
                        .pipe(Effect.withSpan("Replica.snapshot.putRetention", { attributes }));
                }
                // A provider may attach its native position to a read even when
                // this view has no replayable feed (or only one for other types).
                // Only an actual journal reader can ever clear a barrier.
                const snapshotCursor =
                    !provisional && journalFor(subset.objectType) ? snapshot.cursor : undefined;
                const barrierCursor =
                    snapshotCursor !== undefined && snapshotCursor !== (yield* position(tx)).cursor
                        ? snapshotCursor
                        : undefined;
                if (!provisional && broader && subsetKey(storedSubset) !== subsetKey(subset))
                    yield* tx.put(coverage, subsetKey(storedSubset), {
                        subset: storedSubset,
                        complete: snapshot.complete,
                        invalidated: invalidated(),
                        snapshotCursor,
                        barrierCursor,
                        rowKeys: storedRows.map((row) => row.key),
                        ...(storedEnd ? { windowEnd: storedEnd } : {}),
                        updatedAt: now,
                        ...(due ? { revalidate: true } : {}),
                    });
                if (!provisional)
                    yield* tx.put(coverage, subsetKey(subset), {
                        subset,
                        complete: snapshot.complete,
                        invalidated: invalidated(),
                        snapshotCursor,
                        barrierCursor,
                        rowKeys: [...(extension?.keys ?? []), ...snapshot.rows.map((row) => row.key)],
                        ...(requestEnd ? { windowEnd: requestEnd } : {}),
                        updatedAt: extension?.updatedAt ?? now,
                        ...(due ? { revalidate: true } : {}),
                    });
                // This install's own window, when a newer write kept one of its rows out, and
                // any other window of the type a changed or removed row may have left.
                if (requestEnd || storedEnd || inserted + updated + removed + superseded > 0)
                    yield* settleWindows(
                        tx,
                        subset.objectType,
                        !provisional && requestEnd && !superseded && !repaired.size ? demandKey : undefined
                    );
                yield* Effect.annotateCurrentSpan({
                    rows: incoming.length,
                    retentionRows,
                    changed: inserted + updated,
                    inserted,
                    updated,
                    unchanged,
                    // Counts removal commands; a concurrently absent repair key
                    // is deliberately not re-read only for diagnostic accounting.
                    removed,
                    superseded,
                    repairCandidates,
                    repairRequests,
                    repairRows,
                });
            }).pipe(
                Effect.withSpan("Replica.snapshot.write", {
                    attributes: { objectType: subset.objectType, reason },
                })
            );
        let settled = false;
        return Object.assign(write, {
            restart: false,
            provisional: () => {
                provisional = true;
            },
            settle: (committed: boolean) => {
                if (settled) return;
                settled = true;
                if (!committed) rows.rollback();
                for (const fetched of sequences) endFetch(fetched);
            },
        }) satisfies Settled;
    });
    const installSnapshot = Effect.fn("Replica.installSnapshot")(function* (
        subset: CompiledSubset,
        reason: ReplicaLoad["reason"]
    ) {
        for (const reuse of [true, false]) {
            const write = yield* prepareSnapshot(subset, undefined, false, reason, reuse);
            const result = yield* boundary(
                tables.transaction((tx) =>
                    Effect.gen(function* () {
                        if ((yield* write(tx)) === retryWindow) return retryWindow;
                        yield* rebase(tx);
                    })
                )
            ).pipe(settleWrites([write]));
            if (result !== retryWindow) break;
        }
        yield* notify;
    });
    if (pristine && !parentSession && options.hydrate) {
        const frame = yield* decodeHydration(options.hydrate, binding(), options.ir, options.context).pipe(
            Effect.option
        );
        if (frame._tag === "Some") {
            const initial = frame.value;
            const { requested, snapshot } = initial;
            const journal = journalFor(requested.objectType);
            if (!journal || snapshot.cursor !== undefined) {
                const write = yield* prepareSnapshot(requested, undefined, true, "demand", false, initial);
                yield* boundary(
                    tables.transaction((tx) =>
                        Effect.gen(function* () {
                            // One cursor and its baseline become visible together, before
                            // dispatch or any subscription can race the first read.
                            if (journal)
                                yield* tx.put(positions.progress, progressKey, {
                                    ...(yield* position(tx)),
                                    cursor: snapshot.cursor,
                                });
                            yield* write(tx);
                        })
                    )
                ).pipe(settleWrites([write]));
            }
        }
    }
    // A position in a partial feed cannot confirm an edit to an uncovered type.
    // Fall back to normal read-back unless the receipt names every affected type.
    const journalConfirms = (receipt: ActionReceipt) =>
        !!receipt.cursor &&
        !deliveryActive &&
        (fullJournal ||
            (receipt.affectedComplete !== false &&
                !!receipt.affected?.length &&
                receipt.affected.every((change) => journalFor(change.objectType))));
    const pullJournal = Effect.fn("Replica.pullChanges")(function* () {
        if (!commitFeed) return;
        for (;;) {
            const before = yield* boundary(tables.read(position));
            const page = yield* diagnostics.load(
                { operation: "pullChanges", reason: "journal" },
                commitFeed.pull({ cursor: before.cursor }),
                (page) => ({
                    commits: page.commits.length,
                    rows: page.commits.reduce((sum, commit) => sum + commit.changes.length, 0),
                })
            );
            if (!page.commits.length && page.cursor === before.cursor && !page.hasMore) return;
            yield* boundary(
                tables.transaction((tx) =>
                    Effect.gen(function* () {
                        const current = yield* position(tx);
                        // Another leader already advanced this source. Never regress its cursor.
                        if (current.cursor !== before.cursor) return;
                        const barriers = (yield* tx.query(coverage)).filter(
                            (row) => row.value.barrierCursor !== undefined
                        );
                        const clearBarrier = (cursor: string | undefined) =>
                            Effect.gen(function* () {
                                for (const row of barriers)
                                    if (row.value.barrierCursor === cursor) {
                                        row.value.barrierCursor = undefined;
                                        yield* tx.put(coverage, row.key, row.value);
                                    }
                            });
                        const base = baseChanges(tx);
                        yield* clearBarrier(current.cursor);
                        for (const commit of page.commits) {
                            for (const change of commit.changes) {
                                if (!journalFor(change.objectType))
                                    return yield* fault(
                                        "InvalidResponse",
                                        "Journal event outside its declared scope."
                                    );
                                // A coordinated newer snapshot already contains this row at the
                                // barrier. Older journal pages must not replace it while catching up.
                                if (
                                    barriers.some(
                                        (row) =>
                                            row.value.barrierCursor !== undefined &&
                                            row.value.subset.objectType === change.objectType &&
                                            (isWholeCollection(row.value.subset.query) ||
                                                row.value.rowKeys?.includes(change.key))
                                    )
                                )
                                    continue;
                                yield* change.kind === "put"
                                    ? base.put(change.objectType, change.key, change.value)
                                    : base.remove(change.objectType, change.key);
                            }
                            yield* base.flush();
                            yield* clearBarrier(commit.cursor);
                            if (commit.operationId) {
                                yield* tx.put(
                                    journalReceipts,
                                    JSON.stringify([commit.operationId, commit.cursor]),
                                    {
                                        operationId: commit.operationId,
                                        observedAt: yield* Clock.currentTimeMillis,
                                        outcome: "committed",
                                        cursor: commit.cursor,
                                    }
                                );
                                const entry = yield* tx.get(outbox, commit.operationId);
                                // IDs may be deduplicated within a principal rather than globally.
                                // Only a receipt from our invocation proves which commit is ours.
                                if (
                                    entry?.receipt?.cursor === commit.cursor &&
                                    journalConfirms(entry.receipt)
                                ) {
                                    yield* tx.put(completed, commit.operationId, {
                                        ...entry,
                                        completedAt: yield* Clock.currentTimeMillis,
                                        state: "acknowledged",
                                        receipt: { ...entry.receipt, outcome: "committed" },
                                    });
                                    yield* deletePending(tx, commit.operationId);
                                }
                            }
                        }
                        yield* clearBarrier(page.cursor);
                        yield* tx.put(positions.progress, progressKey, { ...current, cursor: page.cursor });
                        yield* rebase(tx);
                    })
                )
            );
            yield* notify;
            yield* wakeOutbox;
            if (!page.hasMore) break;
            if (page.cursor === before.cursor)
                return yield* fault("InvalidResponse", "Backend returned a non-advancing change page.");
        }
    });
    /** The subsets readers currently demand of an object type. */
    const demandedSubsets = (objectType: string) =>
        [...demands.values()]
            .filter((demand) => demand.subset.objectType === objectType)
            .map((demand) => demand.subset);
    const recoverHistory = Effect.fn("Replica.recoverHistory")(function* () {
        const backend = adapter;
        const first = options.ir.objectTypes.find((type) => journalFor(type.name));
        if (!first) return;
        // Establish the new starting cursor before loading selected snapshots. Their
        // existing per-subset barriers prevent catch-up from overwriting newer data.
        const anchor = yield* readObjects(backend, objectSubset(first.name, { limit: 0 }));
        if (!anchor.cursor)
            return yield* fault("NotImplemented", "History recovery requires coordinated snapshot cursors.");
        const requests = new Map<string, CompiledSubset>();
        for (const demand of demands.values()) requests.set(subsetKey(demand.subset), demand.subset);
        for (const [type, store] of views) {
            const keys = (yield* boundary(tables.query(store.base))).map((row) => row.key);
            for (let offset = 0; offset < keys.length; offset += 128) {
                const subset = {
                    objectType: type,
                    query: {
                        where: inArray(
                            field(definitions.get(type)!.primaryKey),
                            keys.slice(offset, offset + 128)
                        ),
                    },
                };
                requests.set(subsetKey(subset), subset);
            }
        }
        // Every demand and resident row is requested above, so the snapshots include
        // whatever committed actions changed that a reader needs.
        const entries = yield* boundary(tables.read(pendingIn));
        const writes: Array<Effect.Success<ReturnType<typeof prepareSnapshot>>> = [];
        yield* Effect.gen(function* () {
            for (const subset of requests.values())
                writes.push(yield* prepareSnapshot(subset, undefined, true, "refresh"));
            yield* boundary(
                tables.transaction((tx) =>
                    Effect.gen(function* () {
                        const previous = yield* position(tx);
                        yield* tx.put(positions.progress, progressKey, {
                            ...previous,
                            cursor: anchor.cursor,
                        });
                        yield* tx.clear(coverage);
                        for (const write of writes) yield* write(tx);
                        for (const entry of entries)
                            if (entry.receipt?.outcome === "committed") {
                                yield* deletePending(tx, entry.invocation.id);
                                yield* tx.put(completed, entry.invocation.id, {
                                    ...entry,
                                    completedAt: yield* Clock.currentTimeMillis,
                                    state: "acknowledged",
                                });
                            }
                        yield* rebase(tx);
                    })
                )
            );
        }).pipe(settleWrites(writes));
        for (const demand of demands.values()) demand.installed = 0;
        yield* notify;
    });
    const pull = Effect.fnUntraced(function* () {
        if (!commitFeed || deliveryActive) return;
        if (syncRetry && syncRetry.at > (yield* Clock.currentTimeMillis)) return yield* syncRetry.error;
        yield* pullJournal().pipe(
            Effect.catch((error) =>
                error.kind === "HistoryExpired" ? recoverHistory() : Effect.fail(error)
            ),
            Effect.tapError((error) =>
                Effect.gen(function* () {
                    if (error.retryable && syncRetry?.error !== error)
                        syncRetry = {
                            error,
                            at:
                                (yield* Clock.currentTimeMillis) +
                                Math.max(stateRetryDelayMs, error.retryAfterMs ?? 0),
                        };
                    yield* service.reportReplicationFailure(error);
                })
            ),
            Effect.tap(() =>
                Effect.gen(function* () {
                    syncRetry = undefined;
                    yield* service.reportReplicationFailure(undefined);
                })
            )
        );
    });
    type Received = PendingAction & { readonly receipt: ActionReceipt };
    const received = (entry: PendingAction): entry is Received => entry.receipt !== undefined;
    // A broad read-back for one operation can already include its siblings'
    // commits. Install their union and retire all their overlays atomically.
    const confirmReceipts = Effect.fn("Replica.confirmReceipts")(function* (group: readonly Received[]) {
        const targets = new Map<string, Set<Key> | undefined>();
        for (const { receipt } of group) {
            const readbackTargets =
                receipt.affectedComplete === false
                    ? options.ir.objectTypes.map(({ name }) => ({ objectType: name, keys: undefined }))
                    : (receipt.affected ??
                      options.ir.objectTypes.map(({ name }) => ({ objectType: name, keys: undefined })));
            for (const target of readbackTargets) {
                if (!target.keys) targets.set(target.objectType, undefined);
                else if (!targets.has(target.objectType) || targets.get(target.objectType))
                    targets.set(
                        target.objectType,
                        new Set([...(targets.get(target.objectType) ?? []), ...target.keys])
                    );
            }
        }
        const writes: Array<Effect.Success<ReturnType<typeof prepareSnapshot>>> = [];
        yield* Effect.gen(function* () {
            // Types the receipt names without keys. A receipt never loads data no reader asked for
            // (a broad ontology can hold types of hundreds of thousands of objects): these types'
            // stored coverage is marked stale, so a later demand reloads it, and only the subsets
            // readers demand right now are read back, so the action's effects show without a gap.
            const unkeyed: string[] = [];
            for (const [objectType, keys] of targets) {
                if (!keys) {
                    unkeyed.push(objectType);
                    for (const subset of demandedSubsets(objectType))
                        writes.push(yield* prepareSnapshot(subset, undefined, true, "receipt"));
                } else {
                    const primaryKey = definitions.get(objectType)?.primaryKey;
                    if (!primaryKey)
                        return yield* fault("InvalidResponse", "Receipt named an unknown object type.");
                    const values = [...keys];
                    for (let offset = 0; offset < values.length; offset += 128) {
                        const batch = values.slice(offset, offset + 128);
                        writes.push(
                            yield* prepareSnapshot(
                                { objectType, query: { where: inArray(field(primaryKey), batch) } },
                                batch,
                                true,
                                "receipt"
                            )
                        );
                    }
                }
            }
            for (const objectType of unkeyed) coverageGenerations.set(objectType, Symbol());
            yield* boundary(
                tables.transaction((tx) =>
                    Effect.gen(function* () {
                        for (const objectType of unkeyed)
                            for (const cached of yield* tx.query(coverage, {
                                where: usableCoverageFor(objectType),
                            }))
                                if (!cached.value.invalidated)
                                    yield* tx.put(coverage, cached.key, {
                                        ...cached.value,
                                        invalidated: true,
                                    });
                        for (const write of writes) yield* write(tx);
                        if (targets.size && hasDelivery && !parentSession) {
                            // A selected subscription may already have captured an
                            // older frame. Fence its generation in the same commit
                            // as the read-back, including across a cold restart.
                            const current = yield* position(tx);
                            if (current.parentViewGeneration !== undefined)
                                yield* tx.put(positions.progress, progressKey, {
                                    ...current,
                                    deliveryRefresh: true,
                                    parentViewGeneration: current.parentViewGeneration + 1,
                                });
                        }
                        const completedAt = yield* Clock.currentTimeMillis;
                        for (const entry of group) {
                            yield* deletePending(tx, entry.invocation.id);
                            yield* tx.put(completed, entry.invocation.id, {
                                ...entry,
                                completedAt,
                                state: "acknowledged",
                            });
                        }
                        yield* rebase(tx);
                    })
                )
            );
        }).pipe(settleWrites(writes));
        yield* notify;
    });
    // Apply the exact changes a watch reported instead of reloading its subset. Returns
    // false when they must not be applied now; the caller then invalidates instead.
    const applyWatchChanges = Effect.fn("Replica.applyWatchChanges")(function* (
        objectType: string,
        changes: readonly SubsetWatchChange[]
    ) {
        return yield* gate.withPermit(
            Effect.gen(function* () {
                // Wait for ack: while our own action is in flight or committed but not
                // yet read back, its prediction is still applied on top of the base. A
                // change that already includes it would apply it twice. Hold the base;
                // the reload after confirmation picks the change up.
                const pending = yield* boundary(tables.read(pendingIn));
                if (pending.some(unsettled)) return false;
                const primaryKey = definitions.get(objectType)!.primaryKey;
                const exits: Key[] = [];
                // Newer than any fetch already in flight: those must not replace these rows.
                const sequence = ++fetchSequence;
                const rows = rowWriter(objectType);
                yield* boundary(
                    tables.transaction((tx) =>
                        Effect.gen(function* () {
                            const base = baseChanges(tx);
                            for (const change of changes) {
                                if (change.kind === "exit") {
                                    exits.push(change.key);
                                    continue;
                                }
                                rows.written(change.key, sequence);
                                yield* change.kind === "put"
                                    ? base.put(objectType, change.key, change.value)
                                    : base.remove(objectType, change.key);
                            }
                            yield* base.flush();
                            // A change can move a row out of a loaded window, whose next row
                            // was never fetched.
                            yield* settleWindows(tx, objectType, undefined, changes);
                            yield* rebase(tx);
                        })
                    )
                ).pipe(Effect.tapError(() => Effect.sync(rows.rollback)));
                // An object that left the subset may have changed or been deleted. Read it
                // back by primary key: present means changed, absent means deleted.
                for (let offset = 0; offset < exits.length; offset += 128) {
                    const keys = exits.slice(offset, offset + 128);
                    const write = yield* prepareSnapshot(
                        { objectType, query: { where: inArray(field(primaryKey), keys) } },
                        keys,
                        false,
                        "repair"
                    );
                    yield* boundary(
                        tables.transaction((tx) =>
                            Effect.gen(function* () {
                                yield* write(tx);
                                yield* rebase(tx);
                            })
                        )
                    ).pipe(settleWrites([write]));
                }
                return true;
            })
        );
    });
    const bindReceiptBlobs = (tx: Transaction, receipt: ActionReceipt, invocation?: ActionRequest) =>
        Effect.gen(function* () {
            if (!options.blobs) return;
            const mappings = receipt.attachmentIdMappings ?? [];
            for (const mapping of mappings)
                yield* options.blobs.in(tx).bindRemoteId(mapping.localId, mapping.remoteId);
            if (receipt.outcome === "committed" && invocation) {
                const mapped = new Set(mappings.map((mapping) => mapping.localId));
                for (const id of attachmentIds(invocation))
                    if (!mapped.has(id)) yield* options.blobs.in(tx).bindRemoteId(id);
            }
        });
    const collectResults = access(
        tables.transaction((tx) =>
            Effect.gen(function* () {
                const age = options.resultRetentionMs ?? 7 * 24 * 60 * 60 * 1000;
                if (!Number.isFinite(age)) return 0;
                let removed = 0;
                const now = yield* Clock.currentTimeMillis;
                for (const row of yield* tx.query(completed, {
                    where: lte(field("completedAt"), now - age),
                    limit: 100,
                })) {
                    // A child may still be awaiting the result. Its durable session/result window
                    // is finite; never remove the parent's own unresolved outbox.
                    yield* tx.delete(completed, row.key);
                    removed++;
                }
                const protectedHints = (yield* tx.query(outbox)).length;
                for (const row of yield* tx.query(journalReceipts, {
                    where: lte(field("observedAt"), now - age),
                    limit: 100 + protectedHints,
                }))
                    if (!(yield* tx.get(outbox, row.value.operationId))) {
                        yield* tx.delete(journalReceipts, row.key);
                        removed++;
                    }
                for (const row of yield* tx.query(coverage, {
                    where: lte(field("updatedAt"), now - age),
                    // Active coverage may be old when auto-refresh is disabled. Scan past
                    // at most one protected record per active demand to avoid starving eviction.
                    limit: 100 + demands.size,
                }))
                    if (!demands.has(subsetKey(row.value.subset))) {
                        yield* tx.delete(coverage, row.key);
                        removed++;
                    }
                return removed;
            })
        )
    );
    let lastIndexSweep: number | undefined;
    const maintainIndexes = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (
            lastIndexSweep !== undefined &&
            now >= lastIndexSweep &&
            now - lastIndexSweep < maintenanceIntervalMs
        )
            return;
        const keep = new Map<string, Set<string>>();
        const retain = (name: string, index: Index) => {
            const names = keep.get(name) ?? new Set<string>();
            names.add(index.name);
            keep.set(name, names);
        };
        for (const { objectType, index } of pinnedIndexes) retain(objectType, index);
        for (const { subset } of demands.values())
            for (const index of indexesForQuery(
                subset.query ?? {},
                options.ir,
                definitions.get(subset.objectType)!
            ))
                retain(subset.objectType, index);
        yield* access(tables.transaction((tx) => sweepIndexes(tx, keep)));
        lastIndexSweep = now;
    });
    // Physical cleanup cannot change the logical row, its attachment
    // references, query coverage or the visible revision.
    const rewritePage = Effect.gen(function* () {
        if (!rewriting) return;
        rewriting = yield* access(
            options.tables.transaction((tx) => positions.advance(tx, progressKey, views))
        );
    }).pipe(Effect.withSpan("Replica.rewriteRows"));
    const maintain = Effect.fn("Replica.maintenance")(function* () {
        if (options.startSync === false) yield* rewritePage;
        yield* maintainIndexes;
        const clients = yield* service.collectClientGarbage;
        const records = yield* collectResults;
        yield* committedDeliveries.collectGarbage;
        yield* speculativeDeliveries.collectGarbage;
        if (clients || records) yield* notify;
    });
    const acknowledged = (entry: PendingAction, receipt: ActionReceipt): Received => ({
        ...entry,
        state: "acknowledged",
        receipt,
        failure: undefined,
        failureMessage: undefined,
        failureIssues: undefined,
        failureOutcome: undefined,
        failureRetryable: undefined,
        retryRequiresAcknowledgement: false,
    });
    const saveReceipt = Effect.fn("Replica.saveReceipt")(function* (
        entry: PendingAction,
        receipt: ActionReceipt,
        bindings: boolean
    ) {
        yield* tables.transaction((tx) =>
            Effect.gen(function* () {
                const done = yield* tx.get(completed, entry.invocation.id);
                if (done) yield* tx.put(completed, entry.invocation.id, { ...done, receipt });
                else yield* tx.put(outbox, entry.invocation.id, acknowledged(entry, receipt));
                if (bindings) yield* bindReceiptBlobs(tx, receipt, entry.invocation);
            })
        );
    });

    const reconcile = Effect.fnUntraced(function* (entries: readonly PendingAction[]) {
        // Wait for every ambiguous attempt. A change page has the same
        // double-apply hazard as a snapshot while an attempt is unresolved.
        if (entries.some(unresolvedDispatch)) return;
        const group = entries.filter(received);
        if (!group.length) return;
        if (!group.every(({ receipt }) => journalConfirms(receipt))) {
            yield* confirmReceipts(group);
            return;
        }
        yield* pull();
        // The journal may have passed an invocation before its receipt was
        // recorded. Match both identifiers to avoid accepting another user's
        // operation, even when they chose the same id.
        const remains = yield* boundary(
            tables.transaction((tx) =>
                Effect.gen(function* () {
                    let changed = false,
                        waiting = false;
                    for (const {
                        invocation: { id },
                        receipt,
                    } of group) {
                        const entry = yield* tx.get(outbox, id);
                        if (!entry) continue;
                        const observed = yield* tx.get(journalReceipts, JSON.stringify([id, receipt.cursor]));
                        if (observed?.cursor !== receipt.cursor) {
                            waiting = true;
                            continue;
                        }
                        yield* deletePending(tx, id);
                        yield* tx.put(completed, id, {
                            ...entry,
                            completedAt: yield* Clock.currentTimeMillis,
                            state: "acknowledged",
                            receipt,
                        });
                        changed = true;
                    }
                    if (changed) yield* rebase(tx);
                    return waiting;
                })
            )
        );
        yield* notify;
        if (remains) return { confirmationPending: true as const };
    });

    const dispatchGroup = Effect.fnUntraced(function* (
        tx: Transaction,
        entries: readonly PendingAction[],
        first: PendingAction
    ) {
        // Parent acceptance uses an ordered session. Discard-all promises
        // that no later action can escape after a failed predecessor.
        if (
            concurrency === 1 ||
            entries.length === 1 ||
            parentSession ||
            options.outbox?.failureStrategy === "discard-all" ||
            first !== entries[0] ||
            first.attempts
        )
            return [first];

        // A user can edit a queued action between the initial read and
        // admission. Plan from the same transaction as the claim, including
        // skipped predecessors. Bound lookahead even for a repeated hot key.
        const candidates = yield* tx.query(outbox, {
            orderBy: [{ field: field("sequence") }],
            limit: Math.min(512, 4 * concurrency),
        });
        if (candidates[0]?.value.invocation.id !== first.invocation.id) return [];
        const access = new Map<string, ActionDependencies>();
        const requests = new Map<string, PendingAction>();
        for (const { value: entry } of candidates) {
            if (
                entry.state !== "queued" ||
                entry.attempts ||
                entry.includedInBase ||
                entry.receipt ||
                entry.nextAttemptAt !== undefined ||
                attachmentIds(entry.invocation).length
            )
                break;
            const keys = dependenciesByAction.get(entry.invocation.name)?.(entry.invocation.parameters);
            if (!keys) break;
            const id = entry.invocation.id;
            access.set(id, keys);
            requests.set(id, entry);
        }
        if (requests.size < 2) return [first];
        // A local prediction can read more than the authority. A predicate
        // reserves its entire type, even if the read selected no rows.
        const where = inArray(field("action"), [...requests.keys()]);
        for (const { value } of yield* tx.query(actionQueries, { where }))
            access.get(value.action)!.reads.set(value.subset.objectType, "all");
        for (const { value } of yield* tx.query(actionRows, { where }))
            recordKey(
                access.get(value.action)![value.write === false ? "reads" : "writes"],
                value.objectType,
                value.key
            );
        return independentActions(access, concurrency).map((id) => requests.get(id)!);
    });
    const claim = Effect.fnUntraced(function* (
        tx: Transaction,
        entries: readonly PendingAction[],
        first: PendingAction
    ) {
        const selected = yield* dispatchGroup(tx, entries, first);
        const claimed: PendingAction[] = [];
        for (const candidate of selected) {
            const current = yield* tx.get(outbox, candidate.invocation.id);
            if (
                !current ||
                current.state !== "queued" ||
                current.requestIdentity !== candidate.requestIdentity
            )
                return [];
            claimed.push({
                ...current,
                state: "sending",
                attempts: current.attempts + 1,
                failure: undefined,
                failureOutcome: current.failureOutcome === "unknown" ? "unknown" : undefined,
            });
        }
        for (const entry of claimed) yield* tx.put(outbox, entry.invocation.id, entry);
        return claimed;
    });
    const dispatch = Effect.fnUntraced(function* (head: PendingAction) {
        const result = yield* Effect.result(
            adapter.applyAction(head.invocation).pipe(
                withTimeout(head.invocation),
                requests.dispatch,
                Effect.flatMap((receipt) =>
                    Schema.decodeUnknownEffect(ActionReceiptSchema)(receipt).pipe(
                        Effect.mapError(
                            (cause) =>
                                new BackendError({
                                    operation: "applyAction",
                                    kind: "InvalidResponse",
                                    message: "The provider returned an invalid action receipt.",
                                    retryable: false,
                                    actionOutcome: "unknown",
                                    cause: Redacted.make(cause),
                                })
                        ),
                        Effect.flatMap((receipt) =>
                            receipt.operationId === head.invocation.id
                                ? Effect.succeed(receipt)
                                : Effect.fail(
                                      new BackendError({
                                          operation: "applyAction",
                                          kind: "InvalidResponse",
                                          message: "Backend returned a receipt for another operation.",
                                          retryable: false,
                                          actionOutcome: "unknown",
                                      })
                                  )
                        )
                    )
                ),
                Effect.withSpan("Replica.dispatch")
            )
        );
        if (result._tag === "Failure") {
            const error = result.failure;
            const unresolved = yield* boundary(
                tables.transaction((tx) =>
                    recordFailure(tx, head, error, supportsActionRetry(adapter, head.invocation.name))
                )
            );
            if (unresolved) yield* revalidateAfterUnknownOutcome;
            if (options.outbox?.failureStrategy === "discard-all")
                yield* boundary(tables.transaction(rebase));
            if (options.outbox?.failureStrategy === "discard-all") {
                for (const demand of demands.values()) demand.revision++;
                yield* wake;
            }
            yield* notify;
            return yield* error;
        }
        const receipt = result.success;
        // Normally mappings and acknowledgement share one commit. If a local mapping
        // conflicts, preserve the remote evidence separately so recovery never re-invokes.
        yield* boundary(
            saveReceipt(head, receipt, true).pipe(
                Effect.catch((error) =>
                    saveReceipt(head, receipt, false).pipe(Effect.andThen(Effect.fail(error)))
                )
            )
        );
        return acknowledged(head, receipt);
    });
    let recoveredOutbox = false;
    const recoverOutbox = Effect.fnUntraced(function* () {
        if (recoveredOutbox) return;
        yield* open;
        const backend = adapter;
        if (!(yield* canSync)) return;
        // Recover only while holding the source leader lease.
        yield* boundary(
            tables.transaction((tx) =>
                Effect.gen(function* () {
                    for (const entry of yield* pendingIn(tx))
                        if (entry.state === "sending") {
                            if (options.outbox?.failureStrategy === "discard-all") {
                                yield* discardFailedTail(tx);
                                return;
                            }
                            yield* tx.put(outbox, entry.invocation.id, {
                                ...entry,
                                state: supportsActionRetry(backend, entry.invocation.name)
                                    ? "queued"
                                    : "blocked",
                                failureOutcome: "unknown",
                                retryRequiresAcknowledgement: !supportsActionRetry(
                                    backend,
                                    entry.invocation.name
                                ),
                                failure: "Unavailable",
                                failureMessage: "Dispatch was interrupted before its result was recorded.",
                            });
                        }
                })
            )
        );

        const entries = yield* boundary(tables.read(pendingIn));
        for (const entry of entries.filter(received)) {
            yield* boundary(
                tables.transaction((tx) => bindReceiptBlobs(tx, entry.receipt, entry.invocation))
            );
            yield* options.onReceipt?.(entry.receipt) ?? Effect.void;
        }
        const first = nextDispatch(entries);
        if (
            first?.receipt &&
            (first.nextAttemptAt === undefined || first.nextAttemptAt <= (yield* Clock.currentTimeMillis))
        )
            yield* reconcile(entries);
        recoveredOutbox = true;
    });
    // A turn holds the publication gate for one group, including read-back.
    const drainOutbox = Effect.fn("Replica.drainOutbox", { root: true })(function* (single = false) {
        yield* open;
        if (replicationError?.recovery === "stop")
            return yield* fault(replicationError.kind, replicationError.message);
        if (!(yield* canSync)) return;
        yield* recoverOutbox();
        for (;;) {
            let entries = yield* boundary(tables.read(pendingIn));
            const first = nextDispatch(entries);
            if (!first || first.state === "blocked") return;
            if (first.nextAttemptAt !== undefined && first.nextAttemptAt > (yield* Clock.currentTimeMillis))
                return;
            if (first.state === "acknowledged" && !first.receipt)
                return yield* fault("Internal", "Acknowledged invocation is missing its receipt.");
            let failed: BackendError | undefined;
            if (!first.receipt) {
                // If interruption lands anywhere between claim and saving
                // every outcome, run the same recovery as a cold open.
                recoveredOutbox = false;
                const claimed = yield* boundary(tables.transaction((tx) => claim(tx, entries, first)));
                if (!claimed.length) {
                    yield* recoverOutbox();
                    continue;
                }
                yield* notify;
                // An individual rejection must not interrupt its siblings.
                // Each response is persisted as it arrives, even while another
                // request is still on the network.
                const outcomes = yield* Effect.forEach(claimed, (entry) => Effect.result(dispatch(entry)), {
                    concurrency: claimed.length,
                });
                yield* notify;
                for (const outcome of outcomes) {
                    if (outcome._tag === "Failure") failed ??= outcome.failure;
                    else yield* options.onReceipt?.(outcome.success.receipt) ?? Effect.void;
                }
                // A successful turn already knows its outcomes. Avoid scanning
                // the rest of a large offline queue for the common case.
                if (failed) {
                    entries = yield* boundary(tables.read(pendingIn));
                    recoveredOutbox = !entries.some((e) => e.state === "sending");
                    // A mapping error saves the receipt as evidence but its local
                    // effects must still be installed before reconciliation.
                    if (
                        outcomes.some(
                            (outcome, i) =>
                                outcome._tag === "Failure" &&
                                entries.some(
                                    (entry) =>
                                        entry.receipt && entry.invocation.id === claimed[i]!.invocation.id
                                )
                        )
                    ) {
                        recoveredOutbox = false;
                        return yield* failed;
                    }
                } else {
                    entries = [
                        ...entries.filter((e) => e.receipt || (unresolvedDispatch(e) && e !== first)),
                        ...outcomes.flatMap((o) => (o._tag === "Success" ? [o.success] : [])),
                    ];
                    recoveredOutbox = true;
                }
            } else {
                for (const entry of entries.filter(received))
                    if (
                        options.blobs &&
                        (entry.receipt.attachmentIdMappings?.length || attachmentIds(entry.invocation).length)
                    )
                        yield* boundary(
                            tables.transaction((tx) => bindReceiptBlobs(tx, entry.receipt, entry.invocation))
                        ).pipe(Effect.withSpan("Replica.bindReceiptAttachments"));
            }
            const pending = yield* reconcile(entries);
            if (failed) return yield* failed;
            if (pending) return pending;
            if (single) return { more: true as const };
        }
    });
    // Under detached loads, drain one group per hold of `gate`, letting waiting installs
    // in between. After a successful group no action is awaiting confirmation, so an install
    // then cannot show an action twice. The background worker and explicit checkpoints
    // can drain at once; `drainTurn` keeps all but one of them off `gate`, and each turn
    // first lets waiting installs go.
    const drainInTurns = () =>
        Effect.gen(function* () {
            for (;;) {
                const result = yield* drainTurn.withPermit(
                    afterWaitingInstalls.pipe(Effect.andThen(gate.withPermit(drainOutbox(true))))
                );
                if (!result || !("more" in result)) return result;
            }
        });
    type CoverageProof = NonNullable<ReplicaStatus["demands"][number]["coverageProof"]>;
    // Coverage ages are wall-clock differences, so a clock moved backwards makes every
    // earlier confirmation look younger by the correction. The replica keeps the newest
    // time it has seen (starting from the newest stored confirmation); a clock reading
    // more than `clockToleranceMs` earlier means the clock was corrected, and every
    // age-based confirmation from before is invalidated and its in-flight loads fenced.
    const clockToleranceMs = 1_000;
    const currentTime = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (fullJournal || parentSession) return now;
        if (latestTime !== undefined && now + clockToleranceMs < latestTime) {
            for (const type of definitions.keys()) coverageGenerations.set(type, Symbol());
            yield* access(
                tables.transaction((tx) =>
                    Effect.gen(function* () {
                        for (const row of yield* tx.query(coverage))
                            if (!row.value.invalidated)
                                yield* tx.put(coverage, row.key, { ...row.value, invalidated: true });
                    })
                )
            );
            latestTime = now;
            yield* notify;
        } else latestTime = Math.max(latestTime ?? now, now);
        return now;
    });
    // Under `maxStaleAgeMs`, a poll tick or explicit revalidation marks coverage
    // due without invalidating it or fencing in-flight loads: the rows are not known
    // to have changed, so they stay servable within the bound while the next pass
    // reloads them. A refresh that outlasts the poll interval can still install.
    // `subsets`, when given, limits marking to those coverage records: a poll tick says
    // only that its own demand is due, not every subset of the type.
    const markRevalidate = (
        objectTypes: ReadonlySet<string>,
        fence = false,
        subsets?: readonly (CompiledSubset | undefined)[]
    ) =>
        Effect.sync(() => {
            if (fence) for (const objectType of objectTypes) revalidateGenerations.set(objectType, Symbol());
        }).pipe(
            Effect.andThen(
                boundary(
                    tables.transaction((tx) =>
                        Effect.gen(function* () {
                            for (const objectType of objectTypes)
                                for (const cached of yield* tx.query(coverage, {
                                    where: usableCoverageFor(objectType),
                                }))
                                    if (
                                        !cached.value.invalidated &&
                                        !cached.value.revalidate &&
                                        (!subsets ||
                                            subsets.some(
                                                (subset) => subset && subsetKey(subset) === cached.key
                                            ))
                                    )
                                        yield* tx.put(coverage, cached.key, {
                                            ...cached.value,
                                            revalidate: true,
                                        });
                        })
                    )
                )
            ),
            Effect.andThen(wakeStale),
            Effect.andThen(wakeState),
            Effect.withSpan("Replica.markRevalidate", { attributes: { objectTypes: [...objectTypes] } })
        );
    // One coverage rule for sync passes and gate-free admission. A fresh proof
    // wins over a stale one; stale proofs exist only under `maxStaleAgeMs`.
    const coverageProofIn = Effect.fnUntraced(function* (
        tx: ReadTransaction,
        backend: OntologyBackendService,
        now: number,
        subset: CompiledSubset,
        records: readonly Row<Coverage>[],
        cursor?: string
    ) {
        const requestedKey = subsetKey(subset);
        const key = primaryKeyLookup(subset.query, definitions.get(subset.objectType)!.primaryKey);
        let present: boolean | undefined;
        let stale: { subset: CompiledSubset; proof: CoverageProof; stale: boolean } | undefined;
        for (const { key: recordKey, value: record } of records) {
            if (record.invalidated) continue;
            const live = demands.get(String(recordKey));
            const maxAge =
                options.demand?.refresh?.maxCoverageAgeMs ??
                backend.refresh?.(objectSubset(record.subset.objectType, record.subset.query))
                    ?.maxCoverageAgeMs ??
                60_000;
            const liveWatch =
                live &&
                live.watchers > 0 &&
                live.pollIntervalMs === undefined &&
                !live.watchFailure &&
                live.installed === live.revision;
            // `now` comes from `currentTime`, which invalidates coverage confirmed before
            // a clock correction.
            const age = now - record.updatedAt;
            const fresh = journalFor(subset.objectType)
                ? record.snapshotCursor !== undefined && record.barrierCursor === undefined
                : !record.revalidate && (liveWatch || age < maxAge);
            // Journal coverage is exact or absent; only age-based coverage can be stale.
            const servable = fresh || (serveStale && !journalFor(subset.objectType) && age < maxStaleAge);
            if (!servable || (!fresh && stale)) continue;
            const proof = (reason: CoverageProof["reason"]) => {
                const maintained: CoverageProof = {
                    reason,
                    maintainedBy: journalFor(subset.objectType)
                        ? "journal"
                        : live?.pollIntervalMs !== undefined
                          ? "poll"
                          : liveWatch
                            ? "watch"
                            : "snapshot",
                    pollIntervalMs: journalFor(subset.objectType) ? undefined : live?.pollIntervalMs,
                };
                return {
                    subset: record.subset,
                    stale: !fresh,
                    proof: fresh ? maintained : { ...maintained, stale: true, confirmedAt: record.updatedAt },
                };
            };
            let found: ReturnType<typeof proof> | undefined;
            if (record.complete && isWholeCollection(record.subset.query)) found = proof("collection");
            else if (
                record.complete &&
                recordKey === requestedKey &&
                (!journalFor(subset.objectType) ||
                    !hasWindow(subset.query) ||
                    record.snapshotCursor === cursor)
            )
                found = proof("query");
            else if (
                record.complete &&
                coversSubset(subset, record.subset) &&
                (!hasWindow(record.subset.query) ||
                    !journalFor(subset.objectType) ||
                    record.snapshotCursor === cursor)
            )
                found = proof("query");
            else if (
                record.complete &&
                key !== undefined &&
                primaryKeyLookup(record.subset.query, definitions.get(subset.objectType)!.primaryKey) === key
            )
                found = proof("query");
            else if (key !== undefined && record.rowKeys?.includes(key)) {
                present ??=
                    (yield* boundary(tx.get((yield* view(subset.objectType)).base, key))) !== undefined;
                if (present) found = proof("primary-key");
            }
            if (!found) continue;
            if (fresh) return found;
            stale = found;
        }
        return stale;
    });
    type DemandRef = {
        readonly key: string;
        readonly demand: DemandEntry;
        readonly revision: number;
        readonly generation: symbol | undefined;
    };
    const demandRef = (key: string, demand: DemandEntry): DemandRef => ({
        key,
        demand,
        revision: demand.revision,
        generation: coverageGenerations.get(demand.subset.objectType),
    });
    // Prove demands from current coverage in one read transaction and record the
    // proofs whose fences still hold. Installs nothing. Fresh proofs only, unless
    // `acceptStale`. Callers capture refs before any asynchronous work.
    const proveDemands = (selected: readonly DemandRef[], acceptStale: boolean) =>
        Effect.gen(function* () {
            const now = yield* currentTime;
            const proofs = yield* access(
                tables
                    .read((tx) =>
                        Effect.gen(function* () {
                            // A single newly demanded page often has a local proof. Use the
                            // same validity checks as the full scan. A stale match cannot
                            // win here because a broader, fresh proof may still exist.
                            if (acceptStale && selected.length === 1) {
                                const { key, demand } = selected[0]!;
                                const direct = yield* tx.getMany(
                                    coverage,
                                    directCoverageKeys(demand.subset, key)
                                );
                                const hit = yield* coverageProofIn(tx, adapter, now, demand.subset, direct);
                                if (hit && !hit.stale) return [hit];
                            }
                            const byType = new Map<string, readonly Row<Coverage>[]>();
                            const found: Array<Effect.Success<ReturnType<typeof coverageProofIn>>> = [];
                            for (const { demand } of selected) {
                                const type = demand.subset.objectType;
                                let records = byType.get(type);
                                if (!records) {
                                    records = yield* tx.query(coverage, {
                                        where: usableCoverageFor(type),
                                    });
                                    byType.set(type, records);
                                }
                                found.push(yield* coverageProofIn(tx, adapter, now, demand.subset, records));
                            }
                            return found;
                        })
                    )
                    .pipe(
                        Effect.withSpan("Replica.proveDemands", { attributes: { demands: selected.length } })
                    )
            );
            let changed = false;
            let stale = false;
            const proven = selected.map(({ key, demand, revision, generation }, index) => {
                const covering = proofs[index];
                if (
                    !covering ||
                    (covering.stale && !acceptStale) ||
                    demands.get(key) !== demand ||
                    demand.revision !== revision ||
                    coverageGenerations.get(demand.subset.objectType) !== generation
                )
                    return false;
                changed ||=
                    demand.installed !== demand.revision ||
                    !demand.coveredBy ||
                    subsetKey(demand.coveredBy) !== subsetKey(covering.subset) ||
                    demand.coverageProof?.stale !== covering.proof.stale;
                demand.installed = demand.revision;
                if (!covering.stale) demand.loadFailure = undefined;
                demand.coveredBy = covering.subset;
                demand.coverageProof = covering.proof;
                stale ||= covering.stale;
                return true;
            });
            // Delivery capture and status read these proofs; publish the transition.
            if (changed) yield* notify;
            return { proven, stale };
        });
    // After an install, renew proofs of the type's demands that are unproven or stale.
    const renewProofs = (objectType: string, target?: DemandEntry) =>
        Effect.suspend(() => {
            const selected = [...demands]
                .filter(
                    ([, demand]) =>
                        demand.subset.objectType === objectType &&
                        (demand === target ||
                            demand.installed !== demand.revision ||
                            demand.coverageProof?.stale === true)
                )
                .map(([key, demand]) => demandRef(key, demand));
            return selected.length === 0
                ? Effect.succeed(false)
                : proveDemands(selected, false).pipe(
                      Effect.map(({ proven }) =>
                          selected.some((ref, index) => ref.demand === target && proven[index])
                      )
                  );
        });
    // Install a prepared snapshot under the gate unless an action's prediction could be
    // applied on top of it: while an action is sending, or committed but unconfirmed,
    // a snapshot that already contains it would show it twice. Such a snapshot is
    // dropped, as a pass steps aside then; the demand reloads after confirmation. The
    // fetch itself never waits for actions, and actions never wait for a fetch.
    const installUnlessUnsettled = (write: Effect.Success<ReturnType<typeof prepareSnapshot>>) =>
        withInstallGate(
            boundary(
                tables.transaction((tx) =>
                    Effect.gen(function* () {
                        if ((yield* pendingIn(tx)).some(unsettled)) return false;
                        if ((yield* write(tx)) === retryWindow) return retryWindow;
                        yield* rebase(tx);
                        return true;
                    })
                )
            )
        ).pipe(Effect.withSpan("Replica.installSnapshot"));
    // One load per demand subset, outside the sync gate. Passes start or join these;
    // readers await only the ones they asked for. A load first waits for earlier
    // loads of subsets that contain it and reuses their result when that proves it.
    type LoadTask = {
        readonly order: number;
        readonly demand: DemandEntry;
        // The demand revision being fetched; a load refetches when its demand is invalidated.
        revision: number;
        // A fetch started before `revalidate()` cannot satisfy it.
        revalidation: symbol | undefined;
        readonly subset: CompiledSubset;
        readonly done: Deferred.Deferred<void, BackendError>;
        phase: "waiting" | "fetching" | "installing";
        // Installed rows, reused another load, or stepped aside for an action. Its readers
        // then return, as after a serial pass; only a load cancelled before any of these
        // hands its readers to its replacement.
        settled: boolean;
        // A reader is waiting for it; set when one joins, for its later fetches.
        foreground: boolean;
        fiber?: Fiber.Fiber<unknown>;
    };
    const loadTasks = new Map<string, LoadTask>();
    let loadOrder = 0;
    const runLoad = (
        key: string,
        demand: DemandEntry,
        task: LoadTask,
        before: readonly LoadTask[]
    ): Effect.Effect<void, BackendError> =>
        Effect.gen(function* () {
            const type = demand.subset.objectType;
            // Earlier loads that may prove this one: wait for them, then ask.
            const reuse = Effect.gen(function* () {
                yield* Effect.annotateCurrentSpan("stage", "waiting-for-covering-load");
                yield* Effect.forEach(before, (other) => Effect.exit(Deferred.await(other.done)), {
                    discard: true,
                });
                return yield* renewProofs(type, demand);
            });
            const settled = Effect.sync(() => {
                task.settled = true;
            });
            // A primary-key lookup first takes what has already landed: a row a maintained subset
            // of its type holds proves it. One that nothing serves yet then fetches its row
            // without waiting even for a covering load (its row is one small request, and a list
            // can take long); fetch stamps keep the installs correct in either order. One already
            // served (stale) blocks no reader, so it waits for a covering load to answer it.
            const lookup =
                primaryKeyLookup(demand.subset.query, definitions.get(type)!.primaryKey) !== undefined;
            const blocking = lookup && demand.coverageProof === undefined;
            if (
                lookup && (blocking || !before.length)
                    ? yield* renewProofs(type, demand)
                    : before.length && (yield* reuse)
            )
                return yield* settled;
            const load = Effect.gen(function* () {
                const install = (write: Effect.Success<ReturnType<typeof prepareSnapshot>>) => {
                    // Nothing to install, so nothing to wait for.
                    if (write.restart) {
                        write.settle(false);
                        return Effect.succeed(retryWindow);
                    }
                    task.phase = "installing";
                    return installUnlessUnsettled(write).pipe(
                        Effect.onExit((exit) =>
                            Effect.sync(() => {
                                write.settle(Exit.isSuccess(exit) && exit.value === true);
                                if (Exit.isSuccess(exit) && exit.value !== retryWindow) task.settled = true;
                            })
                        )
                    );
                };
                for (let refetches = 0; ; refetches++) {
                    task.phase = "fetching";
                    task.revision = demand.revision;
                    task.revalidation = revalidateGenerations.get(type);
                    const prepare = prepareSnapshot(
                        demand.subset,
                        undefined,
                        false,
                        demand.installed === 0 ? "demand" : "refresh",
                        refetches === 0
                    );
                    const fetch = loadPermits ? loadPermits.withPermit(prepare) : prepare;
                    const write = yield* task.foreground
                        ? fetch
                        : requests.background(
                              backgroundPermits ? backgroundPermits.withPermit(fetch) : fetch
                          );
                    // Invalidated loads can show rows provisionally. A stale extension
                    // cannot, so retry the original request within the same bounded loop.
                    const provisional =
                        demands.get(key) === demand &&
                        (demand.revision !== task.revision ||
                            revalidateGenerations.get(type) !== task.revalidation) &&
                        refetches < maxLoadRefetches;
                    if (provisional) write.provisional();
                    const result = yield* install(write);
                    if (!provisional && result !== retryWindow) {
                        if (!result) return yield* Effect.annotateCurrentSpan("dropped", "unsettled-action");
                        break;
                    }
                    yield* Effect.annotateCurrentSpan("refetches", refetches + 1);
                    if (result === true) yield* notify;
                    if (loadTasks.get(key) !== task || demands.get(key) !== demand) return;
                }
                yield* notify;
                if (demands.get(key) === demand && demand.revision === task.revision) {
                    demand.installed = task.revision;
                    demand.loadFailure = undefined;
                }
                yield* renewProofs(type);
                // Demands served stale through this subset that its refresh no longer proves
                // (a row left the subset) revalidate themselves.
                const orphans = [...demands].filter(
                    ([otherKey, other]) =>
                        otherKey !== key &&
                        other.coverageProof?.stale === true &&
                        other.coveredBy !== undefined &&
                        subsetKey(other.coveredBy) === key
                );
                if (orphans.length)
                    yield* passGate.withPermit(
                        Effect.forEach(orphans, ([otherKey, other]) => startLoad(otherKey, other), {
                            discard: true,
                        })
                    );
            });
            // A lookup whose own fetch fails can still be answered by the loads it did not wait for.
            if (blocking && before.length)
                return yield* load.pipe(
                    Effect.catch((error) =>
                        Effect.flatMap(reuse, (proven) => (proven ? settled : Effect.fail(error)))
                    )
                );
            return yield* load;
        });
    const startLoad = (key: string, demand: DemandEntry, foreground = false): Effect.Effect<LoadTask> =>
        Effect.gen(function* () {
            const type = demand.subset.objectType;
            const existing = loadTasks.get(key);
            const join = (task: LoadTask) => {
                if (foreground) task.foreground = true;
                return task;
            };
            if (
                existing?.revision === demand.revision &&
                existing.revalidation === revalidateGenerations.get(type)
            )
                return join(existing);
            // A fetch for an older revision of this demand refetches once it lands, after
            // installing its rows; join it rather than discard them.
            if (existing?.demand === demand && existing.phase !== "installing") return join(existing);
            // A replaced demand's fetch is cancelled; one already installing finishes first.
            const cancelled = existing && existing.phase !== "installing" ? existing : undefined;
            // Earlier loads that will answer this one: its own older revision, or a load whose
            // subset provably contains it (with `storeBroaderSubsets`, whatever a load returns is
            // stored, so any load of the type). A load that only might return a lookup's row,
            // such as a list whose filter the lookup does not imply, is not waited for.
            const before = [...loadTasks.entries()]
                .filter(
                    ([otherKey, other]) =>
                        other !== cancelled &&
                        other.subset.objectType === type &&
                        // A stored broader fulfilment can cover any later subset of its type.
                        (options.storeBroaderSubsets === true ||
                            otherKey === key ||
                            coversSubset(demand.subset, other.subset))
                )
                .map(([, other]) => other);
            const task: LoadTask = {
                order: ++loadOrder,
                demand,
                revision: demand.revision,
                revalidation: revalidateGenerations.get(type),
                subset: demand.subset,
                done: yield* Deferred.make<void, BackendError>(),
                phase: "waiting",
                settled: false,
                foreground,
            };
            loadTasks.set(key, task);
            const authenticationAtLoad = authenticationGeneration;
            task.fiber = yield* Effect.forkIn(
                Effect.result(
                    // The aggregate lease owns this load: releasing its last consumer
                    // cancels the IO, a single reader's interruption does not.
                    Effect.raceFirst(
                        // Backend defects already fail (`guardBackend`). A defect in the load
                        // itself fails it too: left alone, it would skip the failure path and
                        // the cleanup below would resolve its readers as if it had succeeded.
                        runLoad(key, demand, task, before).pipe(
                            Effect.catchDefect((defect) =>
                                Effect.fail(fault("Internal", "The subset load failed unexpectedly.", defect))
                            )
                        ),
                        Deferred.await(demand.released)
                    )
                ).pipe(
                    Effect.flatMap((result) =>
                        Effect.gen(function* () {
                            // Leave the registry before waking waiters, so the next pass starts anew.
                            if (loadTasks.get(key) === task) loadTasks.delete(key);
                            if (result._tag === "Success")
                                return yield* Deferred.succeed(task.done, undefined);
                            const error = result.failure;
                            if (demands.get(key) === demand) {
                                if (
                                    error.kind === "Unauthenticated" &&
                                    authenticationGeneration > authenticationAtLoad &&
                                    connection?.state.status === "active"
                                ) {
                                    demand.loadFailure = undefined;
                                    if (demand.revision === task.revision) demand.revision++;
                                    yield* wakeState;
                                } else {
                                    demand.loadFailure = { revision: task.revision, error };
                                    if (!error.retryable) yield* PubSub.publish(refusedLoads, undefined);
                                }
                                yield* diagnostics.changed;
                            }
                            yield* Deferred.fail(task.done, error);
                        })
                    ),
                    Effect.ensuring(
                        Effect.suspend(() => {
                            if (loadTasks.get(key) === task) loadTasks.delete(key);
                            return Deferred.succeed(task.done, undefined);
                        })
                    ),
                    Effect.withSpan("Replica.load", {
                        root: true,
                        attributes: { objectType: demand.subset.objectType },
                    })
                ),
                replicaScope
            );
            // Registered first, so a reader of the old load moves on to this one.
            if (cancelled?.fiber) yield* Fiber.interrupt(cancelled.fiber);
            return task;
        });
    // Wait until a demand's in-flight loads settle at its current revision.
    const awaitLoad = (key: string, demand: DemandEntry) =>
        Effect.gen(function* () {
            for (;;) {
                const task = loadTasks.get(key);
                // A load that already finished has left the registry; its failure, if
                // any, is still recorded against the revision it loaded.
                if (!task) {
                    const failure = demand.loadFailure;
                    if (
                        demands.get(key) === demand &&
                        demand.installed !== demand.revision &&
                        failure?.revision === demand.revision
                    )
                        return yield* Effect.fail(failure.error);
                    return;
                }
                yield* Deferred.await(task.done);
                if (task.settled || demands.get(key) !== demand || demand.installed === demand.revision)
                    return;
                if (loadTasks.get(key) === task) return;
            }
        });
    // Returns, when loads run outside the gate, the wait for the loads this pass's
    // caller needs; the pass gate is released before that wait.
    const sync = Effect.fn("Replica.sync", { root: true })(function* (
        requested?: ReadonlySet<string>,
        background = false
    ): Effect.fn.Return<Effect.Effect<void, BackendError> | undefined, BackendError> {
        yield* open;
        if (replicationError?.recovery === "stop")
            return yield* fault(replicationError.kind, replicationError.message);
        if (syncRetry && syncRetry.at > (yield* Clock.currentTimeMillis)) return yield* syncRetry.error;
        const backend = adapter;
        if (!(yield* canSync)) return;
        // A committed receipt must settle its overlay before a new source snapshot.
        // Recovery belongs to the outbox worker, never to a query acquisition. Detached
        // loads fetch regardless; their installs check this under the gate instead.
        if (!detachedLoads && (yield* boundary(tables.read(pendingIn))).some(unsettled)) return;
        yield* Effect.annotateCurrentSpan("stage", "pulling-changes");
        yield* pull();
        yield* Effect.annotateCurrentSpan("stage", "reading-position");
        const now = yield* currentTime;

        const covered = (
            tx: ReadTransaction,
            subset: CompiledSubset,
            records: readonly Row<Coverage>[],
            cursor?: string
        ) => coverageProofIn(tx, backend, now, subset, records, cursor);
        type CoverageCheck = {
            demand: NonNullable<ReturnType<typeof demands.get>>;
            generation: symbol | undefined;
            revision: number;
            cached?: Coverage;
            covering?: Effect.Success<ReturnType<typeof covered>>;
        };
        const checks = new Map<string, CoverageCheck>();
        // Read a coherent set of proofs in one snapshot. Separate per-demand
        // transactions let long delivery writes repeatedly jump between these
        // tiny reads while sync holds the publication gate, starving dispatch.
        const readChecks = (objectType?: string) =>
            Effect.suspend(() => {
                // Capture transient fences before the first asynchronous storage
                // operation, not after reading records that may already be stale.
                const selected = [...demands]
                    .filter(
                        ([, demand]) =>
                            !deliveryActive &&
                            (objectType === undefined || demand.subset.objectType === objectType)
                    )
                    .map(([key, demand]) => ({
                        key,
                        demand,
                        revision: demand.revision,
                        generation: coverageGenerations.get(demand.subset.objectType),
                    }));
                return boundary(
                    tables
                        .read((tx) =>
                            Effect.gen(function* () {
                                const head = yield* position(tx);
                                const byType = new Map<string, readonly Row<Coverage>[]>();
                                yield* Effect.annotateCurrentSpan("demands", selected.length);
                                for (const type of new Set(
                                    selected.map(({ demand }) => demand.subset.objectType)
                                ))
                                    byType.set(
                                        type,
                                        yield* tx.query(coverage, {
                                            where: usableCoverageFor(type),
                                        })
                                    );
                                yield* Effect.forEach(
                                    selected,
                                    ({ key, demand, revision, generation }) =>
                                        Effect.gen(function* () {
                                            const records = byType.get(demand.subset.objectType)!;
                                            checks.set(key, {
                                                demand,
                                                generation,
                                                revision,
                                                cached: records.find((row) => row.key === key)?.value,
                                                covering: yield* covered(
                                                    tx,
                                                    demand.subset,
                                                    records,
                                                    head.cursor
                                                ),
                                            });
                                        }),
                                    { concurrency: 128, discard: true }
                                );
                            })
                        )
                        .pipe(Effect.withSpan("Replica.checkCoverage"))
                );
            });
        yield* Effect.annotateCurrentSpan("stage", "checking-coverage");
        yield* readChecks();
        // Snapshot refresh follows journal catch-up, so historical commits cannot replace newer snapshots.
        let demandFailure: BackendError | undefined;
        let coverageChanged = false;
        type Demand = typeof demands extends Map<string, infer D> ? D : never;
        type Covering = NonNullable<ReturnType<typeof checks.get>>["covering"];
        const applyCoverage = (demand: Demand, covering: NonNullable<Covering>) => {
            coverageChanged ||=
                demand.installed !== demand.revision ||
                !demand.coveredBy ||
                subsetKey(demand.coveredBy) !== subsetKey(covering.subset) ||
                demand.coverageProof?.stale !== covering.proof.stale;
            demand.installed = demand.revision;
            // A stale proof keeps a failed revalidation visible in status.
            if (!covering.stale) demand.loadFailure = undefined;
            demand.coveredBy = covering.subset;
            demand.coverageProof = covering.proof;
        };
        // Loads are grouped by object type: different types load concurrently,
        // while one type's loads stay ordered so a completed superset can still
        // satisfy the next demand of that type without another fetch.
        const pendingLoads = new Map<
            string,
            Array<{ readonly demand: Demand; readonly relevant: boolean; readonly stale: boolean }>
        >();
        for (const demand of demands.values()) {
            if (deliveryActive) continue;
            const relevant = requested === undefined || requested.has(subsetKey(demand.subset));
            if (demand.loadFailure?.revision === demand.revision && !demand.loadFailure.error.retryable) {
                if (relevant) demandFailure ??= demand.loadFailure.error;
                continue;
            }
            yield* Effect.annotateCurrentSpan({
                stage: "checking-coverage",
                objectType: demand.subset.objectType,
            });
            const key = subsetKey(demand.subset);
            let check = checks.get(key);
            while (
                check &&
                (check.demand !== demand ||
                    check.revision !== demand.revision ||
                    check.generation !== coverageGenerations.get(demand.subset.objectType))
            ) {
                if (demands.get(key) !== demand) {
                    check = undefined;
                    break;
                }
                yield* readChecks(demand.subset.objectType);
                check = checks.get(key);
            }
            if (!check) continue; // A concurrently acquired demand has its own queued check.
            const cached = check.cached;
            const stale = check.covering?.stale === true;
            if (check.covering) {
                applyCoverage(demand, check.covering);
                if (!stale) continue;
                // Serve stale coverage now. Its owner revalidates it: the demand that
                // requested the covering record, or this demand when that lease is gone.
                const owner = subsetKey(check.covering.subset);
                if (owner !== key && demands.has(owner)) continue;
            } else {
                demand.coveredBy = undefined;
                demand.coverageProof = undefined;
                if (
                    demand.watchers > 0 &&
                    demand.pollIntervalMs === undefined &&
                    !demand.watchFailure &&
                    cached?.complete &&
                    !cached.invalidated &&
                    demand.installed === demand.revision
                )
                    continue;
            }
            // A watch must be registered before a new snapshot starts. The
            // background pass skips opening watches rather than holding the
            // publication gate across network acquisition.
            if (demand.watchReady && !(yield* Deferred.isDone(demand.watchReady))) continue;
            const group = pendingLoads.get(demand.subset.objectType);
            if (group) group.push({ demand, relevant, stale });
            else pendingLoads.set(demand.subset.objectType, [{ demand, relevant, stale }]);
        }
        if (detachedLoads) {
            yield* Effect.annotateCurrentSpan("stage", "starting-loads");
            // Loads that contain other due loads start first, so those wait and reuse them
            // (`startLoad` waits on an earlier containing load): whole collections, then for
            // windows of one filter and order, the widest. A narrower window started first
            // could not wait for a wider one, and both would fetch.
            const due = [...pendingLoads.values()].flat();
            const contains = new Map(
                due.map((entry) => [
                    entry,
                    isWholeCollection(entry.demand.subset.query)
                        ? Number.MAX_SAFE_INTEGER
                        : due.filter(
                              (other) =>
                                  other !== entry && coversSubset(other.demand.subset, entry.demand.subset)
                          ).length,
                ])
            );
            const planned = due.sort((a, b) => contains.get(b)! - contains.get(a)!);
            const awaited: typeof planned = [];
            for (const entry of planned) {
                const key = subsetKey(entry.demand.subset);
                if (demands.get(key) !== entry.demand) continue;
                yield* startLoad(key, entry.demand, !background && requested !== undefined && entry.relevant);
                if (!background && entry.relevant) awaited.push(entry);
            }
            if (coverageChanged) yield* notify;
            const failure = demandFailure;
            return Effect.gen(function* () {
                let first = failure;
                for (const { demand, stale } of awaited) {
                    const result = yield* Effect.result(awaitLoad(subsetKey(demand.subset), demand));
                    // A reader served stale coverage is not failed by a retryable background
                    // revalidation; an explicit full checkpoint still reports it.
                    if (
                        result._tag === "Failure" &&
                        !(stale && result.failure.retryable && requested !== undefined)
                    )
                        first ??= result.failure;
                }
                if (first) return yield* first;
            });
        }
        const refreshed = new Set<string>();
        const loadDemand = Effect.fnUntraced(function* (demand: Demand, relevant: boolean, stale: boolean) {
            const revision = demand.revision;
            const authenticationAtLoad = authenticationGeneration;
            // Demand refresh belongs to the aggregate lease, not its first UI caller.
            // Releasing the last consumer cancels its IO without interrupting outbox work.
            const installed = yield* Effect.result(
                Effect.raceFirst(
                    installSnapshot(demand.subset, demand.installed === 0 ? "demand" : "refresh").pipe(
                        Effect.as(true)
                    ),
                    Deferred.await(demand.released).pipe(Effect.as(false))
                )
            );
            if (installed._tag === "Failure") {
                if (
                    installed.failure.kind === "Unauthenticated" &&
                    authenticationGeneration > authenticationAtLoad &&
                    connection?.state.status === "active"
                ) {
                    demand.loadFailure = undefined;
                    if (demand.revision === revision) demand.revision++;
                    yield* wakeState;
                } else demand.loadFailure = { revision, error: installed.failure };
                // A reader served stale coverage is not failed by a retryable background
                // revalidation; an explicit full checkpoint still reports it.
                if (relevant && !(stale && installed.failure.retryable && requested !== undefined))
                    demandFailure ??= installed.failure;
                return false;
            }
            if (!installed.success) return false;
            coverageChanged = true;
            refreshed.add(subsetKey(demand.subset));
            demand.installed = revision;
            demand.loadFailure = undefined;
            // A newly loaded superset can satisfy later demands of this type.
            yield* readChecks(demand.subset.objectType);
            return true;
        });
        yield* Effect.annotateCurrentSpan("stage", "loading-subset");
        yield* Effect.forEach(
            pendingLoads.values(),
            Effect.fnUntraced(function* (group) {
                let loaded = false;
                for (const { demand, relevant, stale } of group) {
                    const key = subsetKey(demand.subset);
                    if (demands.get(key) !== demand) continue;
                    if (loaded) {
                        const check = checks.get(key);
                        if (
                            check?.demand === demand &&
                            check.revision === demand.revision &&
                            check.covering &&
                            !check.covering.stale
                        ) {
                            applyCoverage(demand, check.covering);
                            continue;
                        }
                    }
                    loaded = (yield* loadDemand(demand, relevant, stale)) || loaded;
                }
            }),
            { concurrency: "unbounded", discard: true }
        );
        // A revalidation load refreshed its type's checks. Replace stale proofs it
        // renewed, including demands served through another demand's coverage; one its
        // refresh no longer proves (a row left that subset) revalidates itself.
        for (const [key, demand] of demands) {
            if (!demand.coverageProof?.stale) continue;
            const check = checks.get(key);
            if (
                check?.demand === demand &&
                check.revision === demand.revision &&
                check.generation === coverageGenerations.get(demand.subset.objectType) &&
                check.covering &&
                !check.covering.stale
            )
                applyCoverage(demand, check.covering);
            else if (demand.coveredBy && refreshed.has(subsetKey(demand.coveredBy)) && !refreshed.has(key)) {
                const relevant = requested === undefined || requested.has(key);
                if ((yield* loadDemand(demand, relevant, true)) && demand.coverageProof?.stale) {
                    const renewed = checks.get(key)?.covering;
                    if (renewed && !renewed.stale) applyCoverage(demand, renewed);
                }
            }
        }
        // Snapshot writes notify before this in-memory readiness bookkeeping.
        // A child may have captured those rows with incomplete coverage already;
        // publish the readiness transition even when no additional rows changed.
        if (coverageChanged) yield* notify;
        if (demandFailure) return yield* demandFailure;
        return undefined;
    });
    const parentStateIn = Effect.fnUntraced(function* (tx: ReadTransaction) {
        const head = yield* tx.get(imported, "head");
        if (!head) return;
        const objects: Array<ReplicaStateSnapshot["objects"][number]> = [];
        for (const [objectType, v] of views)
            objects.push({
                objectType,
                base: yield* tx.query(v.base),
                overrides: v.inherited ? yield* tx.query(v.inherited) : [],
            });
        const { digest: _digest, resident: _resident, ...publicHead } = head;
        return {
            ...publicHead,
            definition: head.definition ?? signature,
            objects,
            pending: (yield* tx.query(importedPending)).map((row) => row.value),
            completed: (yield* tx.query(importedCompleted)).map((row) => row.value),
        };
    });
    // Membership is computed over exactly the public system columns, in the
    // same transaction as the selected domain rows. Handoff records themselves
    // stay private to the parent protocol. No second outbox or journal.
    const pendingEntries = Effect.fnUntraced(function* (tx: ReadTransaction) {
        const entries = new Map(
            (yield* tx.query(importedPending)).map((row) => [row.key, { ...row.value, forwarding: false }])
        );
        for (const entry of yield* pendingIn(tx))
            entries.set(entry.invocation.id, { ...entry, forwarding: Boolean(parentSession) });
        return [...entries.values()];
    });
    // Undefined means the complete queue, which can be streamed in bounded pages.
    const selectedPending = Effect.fnUntraced(function* (
        tx: ReadTransaction,
        selection: PlannedView["selection"]
    ) {
        if (!selection.system?.length) return selection.actionIds;
        if (inspectsAll(selection)) return;
        const candidates = (yield* pendingEntries(tx)).map((entry) => ({
            key: entry.invocation.id,
            value: pendingActionRecord(entry),
        }));
        const ids = new Set(selection.actionIds);
        for (const subset of selection.system) {
            const matching = yield* Effect.try({
                try: () => evaluateQuery(candidates, subset.query ?? {}),
                catch: (cause) => fault("InvalidRequest", "Invalid system selection.", cause),
            });
            for (const row of matching) ids.add(row.value.id);
        }
        return [...ids];
    });
    const snapshotStateIn = Effect.fnUntraced(function* (tx: ReadTransaction, selected?: PlannedView) {
        const head = (yield* tx.get(stateHead, "head"))!;
        const parent = yield* tx.get(imported, "head");
        const objects: Array<ReplicaStateSnapshot["objects"][number]> = [];
        for (const subset of selected?.selection.subsets ?? []) {
            yield* view(subset.objectType);
            yield* Effect.try({
                try: () => evaluateQuery([], subset.query ?? {}),
                catch: (cause) => fault("InvalidRequest", "Invalid selected query.", cause),
            });
        }
        for (const [objectType, v] of views) {
            const baseline = v.base;
            if (selected) {
                const visible = new Map<Key, ObjectValue>();
                for (const subset of selected.selection.subsets)
                    if (subset.objectType === objectType)
                        for (const row of yield* loadVisible(tx, v, subset.query))
                            visible.set(row.key, row.value);
                const base: Array<Row<ObjectValue>> = [];
                const overrides: Array<Row<Override<ObjectValue>>> = [];
                for (const [key, value] of visible) {
                    const original = yield* tx.get(baseline, key);
                    if (original !== undefined) base.push({ key, value: original });
                    if (original === undefined || v.base.encode(original) !== v.base.encode(value))
                        overrides.push({ key, value: { deleted: false, value } });
                }
                objects.push({ objectType, base, overrides });
                continue;
            }
            const base = yield* tx.query(baseline);
            let overrides: readonly Row<Override<ObjectValue>>[];
            if (!parent) overrides = yield* tx.query(v.overrides);
            else {
                const visible = new Map((yield* loadVisible(tx, v)).map((row) => [row.key, row.value]));
                const original = new Map(base.map((row) => [row.key, row.value]));
                overrides = [
                    ...base
                        .filter((row) => !visible.has(row.key))
                        .map((row) => ({ key: row.key, value: { deleted: true as const } })),
                    ...[...visible]
                        .filter(
                            ([key, value]) =>
                                !original.has(key) ||
                                v.base.encode(original.get(key)!) !== v.base.encode(value)
                        )
                        .map(([key, value]) => ({ key, value: { deleted: false as const, value } })),
                ];
            }
            objects.push({ objectType, base, overrides });
        }
        const pendingIds = selected && (yield* selectedPending(tx, selected.selection));
        const actions = Effect.fnUntraced(function* (
            table: import("@party-stack/ontology-storage/tables").Table<PendingAction>,
            pending = false
        ) {
            const ids = pending ? pendingIds : selected?.selection.actionIds;
            if (!ids) return (yield* tx.query(table)).map((row) => row.value);
            const entries: PendingAction[] = [];
            for (const id of ids) {
                const entry = yield* tx.get(table, id);
                if (entry) entries.push(entry);
            }
            return entries;
        });
        const pending = new Map<string, PendingAction>();
        if (parent)
            for (const entry of yield* actions(importedPending, true))
                pending.set(entry.invocation.id, pendingForView(entry, undefined, selected));
        const owned = (yield* actions(outbox, true)).filter((entry: LocalAction) => !entry.includedInBase);
        const first = owned.length ? yield* firstBlockedIn(tx) : undefined;
        for (const entry of owned) pending.set(entry.invocation.id, pendingForView(entry, first, selected));
        const done = new Map(
            (parent ? yield* actions(importedCompleted) : []).map((entry) => [entry.invocation.id, entry])
        );
        for (const entry of yield* actions(completed)) done.set(entry.invocation.id, entry);
        return {
            // The local visible revision tracks overlay publication. Only the source
            // revision participates in the wire identity shared with delivery frames.
            sourceId: head.sourceId,
            revision: head.revision,
            definition: signature,
            ...(selected ? { view: { generation: selected.generation } } : {}),
            objects,
            pending: [...pending.values()],
            completed: [...done.values()],
        };
    });
    const enqueueIn = Effect.fnUntraced(function* (
        tx: Transaction,
        invocation: ActionRequest,
        settings?: { optimistic?: boolean }
    ) {
        const requestIdentity = Table.make<ActionRequest>({ name: "identity" }).encode(invocation);
        const existing = (yield* tx.get(outbox, invocation.id)) ?? (yield* tx.get(completed, invocation.id));
        if (existing) {
            if (existing.requestIdentity !== requestIdentity)
                return yield* fault("Conflict", "Invocation identity was reused.");
            return publicAction(existing);
        }
        const observed =
            (yield* tx.get(importedPending, invocation.id)) ??
            (yield* tx.get(importedCompleted, invocation.id));
        if (observed) {
            const resolvedIdentity = Table.make<ActionRequest>({
                name: "identity",
            }).encode(observed.invocation);
            if (observed.requestIdentity !== requestIdentity && resolvedIdentity !== requestIdentity)
                return yield* fault("Conflict", "Invocation identity was reused.");
            return observed;
        }
        const state = yield* position(tx);
        if (!Number.isSafeInteger(state.sequence + 1))
            return yield* fault("Unavailable", "Replica sequence exhausted.");
        const proposed: PendingAction = {
            invocation: {
                ...invocation,
                replay: invocation.replay ?? {
                    now: new Date(yield* Clock.currentTimeMillis).toISOString(),
                    seed: invocation.id,
                },
            },
            requestIdentity,
            createdAt: yield* Clock.currentTimeMillis,
            sequence: state.sequence + 1,
            state: "queued",
            optimistic: settings?.optimistic ?? true,
            attempts: 0,
        };
        const resolved = sourcePredicts ? yield* forwardOnly(tx, proposed) : yield* replay(tx, proposed);
        yield* tx.put(outbox, invocation.id, resolved);
        yield* rememberCustom(tx, resolved);
        yield* tx.put(positions.progress, progressKey, { ...state, sequence: resolved.sequence });
        return resolved;
    });
    const awaitPass = (pass: Effect.Effect<Effect.Effect<void, BackendError> | undefined, BackendError>) =>
        Effect.flatMap(pass, (wait) => wait ?? Effect.void);
    const runStateSync = (requested?: ReadonlySet<string>, background = false) =>
        (detachedLoads
            ? diagnostics.sync(awaitPass(passGate.withPermit(sync(requested, background))))
            : gate.withPermit(diagnostics.sync(awaitPass(sync(requested))))
        ).pipe(
            Effect.withSpan("Replica.stateSyncWork", { attributes: { activity: "request" } }),
            Effect.provideService(Tracer.Tracer, deliveryTracer)
        );
    // Background sync waits for authentication silently, but an explicit checkpoint
    // that skipped the backend must not report success.
    const requireAuthentication = Effect.suspend(() => {
        const status = connection?.state.status;
        if (status !== "needs-auth" && status !== "inactive") return Effect.void;
        return Effect.fail(
            new BackendError({
                operation: "replica.syncOnce",
                kind: "Unauthenticated",
                retryable: false,
                message:
                    status === "needs-auth"
                        ? "The connection must sign in again before it can sync."
                        : "The connection is signed out.",
            })
        );
    });
    const syncOnce = Effect.andThen(
        Effect.andThen(requireAuthentication, maintain()),
        parentSession
            ? Effect.suspend(() => service.syncParent(parentSession!))
            : (detachedLoads
                  ? diagnostics.sync(
                        Effect.gen(function* () {
                            yield* gate.withPermit(recoverOutbox());
                            const state = yield* Effect.result(awaitPass(passGate.withPermit(sync())));
                            yield* drainInTurns();
                            if (state._tag === "Failure") return yield* state.failure;
                        })
                    )
                  : gate.withPermit(
                        diagnostics.sync(
                            Effect.gen(function* () {
                                yield* recoverOutbox();
                                const state = yield* Effect.result(awaitPass(sync()));
                                yield* drainOutbox();
                                if (state._tag === "Failure") return yield* state.failure;
                            })
                        )
                    )
              ).pipe(
                  Effect.andThen(Effect.suspend(() => (openingWatches().length ? syncReady() : Effect.void)))
              )
    );
    const ownSourceId = (yield* boundary(tables.get(stateHead, "head")))!.sourceId;
    const clients = clientRegistry(options.namespace, ownSourceId, options.clients);
    yield* boundary(options.tables.transaction(clients.initialize));
    let parentLease: ClientLease | undefined;
    const sessionGate = yield* Semaphore.make(1);
    const sessionFor = Effect.fnUntraced(function* (source: BoundParent) {
        if (!parentSession || source.sourceId !== sourceId)
            return yield* fault(
                "SourceMismatch",
                "Protocol source identity differs from this Replica's binding."
            );
        if (parentLease) return parentLease;
        const state = yield* access(tables.read(position));
        const lease = yield* source.openClient(state.parentClient).pipe(
            Effect.catch((error) => {
                if (error.kind !== "SessionExpired" && error.kind !== "SessionReplaced")
                    return Effect.fail(error);
                return Effect.gen(function* () {
                    const renewed = yield* source.openClient();
                    yield* access(
                        tables.transaction((tx) =>
                            Effect.gen(function* () {
                                for (const row of yield* pendingIn(tx))
                                    if (row.submission) {
                                        const unknown =
                                            row.state === "sending" ||
                                            (row.attempts > 0 && row.failureOutcome !== "not-committed");
                                        yield* tx.put(outbox, row.invocation.id, {
                                            ...row,
                                            submission: undefined,
                                            state: unknown ? "blocked" : row.state,
                                            retryRequiresAcknowledgement:
                                                unknown || row.retryRequiresAcknowledgement,
                                            failure: unknown ? "SessionExpired" : row.failure,
                                            failureOutcome: unknown ? "unknown" : row.failureOutcome,
                                            failureMessage: unknown
                                                ? "The previous parent session expired before this action's outcome was resolved."
                                                : row.failureMessage,
                                        });
                                    }
                                const current = yield* position(tx);
                                yield* tx.put(positions.progress, progressKey, {
                                    ...current,
                                    parentClient: undefined,
                                    parentSubmissionSequence: 0,
                                    parentViewIdentity: undefined,
                                });
                            })
                        )
                    );
                    return renewed;
                });
            })
        );
        yield* access(
            tables.transaction((tx) =>
                Effect.gen(function* () {
                    const current = yield* position(tx);
                    yield* tx.put(positions.progress, progressKey, {
                        ...current,
                        parentClient: lease.client,
                        parentSubmissionSequence: Math.max(
                            state.parentClient?.clientId === lease.client.clientId
                                ? (current.parentSubmissionSequence ?? 0)
                                : 0,
                            lease.acceptedThrough
                        ),
                        parentViewGeneration: Math.max(
                            current.parentViewGeneration ?? 0,
                            lease.viewGeneration ?? 0
                        ),
                    });
                })
            )
        );
        parentLease = lease;
        return lease;
    }, sessionGate.withPermits(1));
    const requestedView = Effect.fnUntraced(function* (): Effect.fn.Return<
        PlannedView & { unsettled: boolean },
        BackendError
    > {
        return yield* access(
            options.tables.transaction((tx) =>
                Effect.gen(function* () {
                    const subsets = new Map<string, CompiledSubset>();
                    const include = (subset: CompiledSubset) => {
                        const requested =
                            deliveryActive && isWholeCollection(subset.query)
                                ? { objectType: subset.objectType, query: {} }
                                : canonicalSubset(subset);
                        subsets.set(subsetKey(requested), requested);
                    };
                    for (const row of yield* tx.query(roots, { where: eq(field("owner"), rootOwner) }))
                        if (row.value.kind === "remote" && row.value.releasedAt === undefined)
                            include({
                                objectType: row.value.objectType,
                                query: retentionQuery(row.value.query),
                            });
                    const pinned = new Map<string, Key[]>();
                    const flushPins = (objectType: string) => {
                        const keys = pinned.get(objectType)!;
                        if (keys.length)
                            include({
                                objectType,
                                query: {
                                    where: inArray(field(definitions.get(objectType)!.primaryKey), [...keys]),
                                },
                            });
                        keys.length = 0;
                    };
                    yield* scanDeliveryRows(tx, pins, {}, (row) =>
                        Effect.sync(() => {
                            const keys = pinned.get(row.value.objectType) ?? [];
                            pinned.set(row.value.objectType, keys);
                            keys.push(row.value.key);
                            if (keys.length === 128) flushPins(row.value.objectType);
                        })
                    );
                    for (const objectType of pinned.keys()) flushPins(objectType);
                    const pending = [
                        ...(yield* pendingIn(tx)),
                        ...(yield* acceptedIn(tx)).map((row) => row.value),
                    ];
                    for (const entry of pending) {
                        for (const row of yield* tx.query(actionRows, {
                            where: eq(field("action"), entry.invocation.id),
                        }))
                            include({
                                objectType: row.value.objectType,
                                query: {
                                    where: eq(
                                        field(definitions.get(row.value.objectType)!.primaryKey),
                                        row.value.key
                                    ),
                                },
                            });
                        for (const row of yield* tx.query(actionQueries, {
                            where: eq(field("action"), entry.invocation.id),
                        }))
                            include({ ...row.value.subset, query: retentionQuery(row.value.subset.query) });
                    }
                    const actionIds = new Set(pending.map((entry) => entry.invocation.id));
                    let inspectActions = false;
                    for (const ids of actionInterests.values()) {
                        if (ids === undefined) inspectActions = true;
                        else for (const id of ids) actionIds.add(id);
                    }
                    // An inspector follows outcomes of pending actions it has seen,
                    // without importing the parent's unrelated retained history.
                    if (parentSession && inspectActions)
                        for (const row of yield* tx.query(importedPending))
                            actionIds.add(row.value.invocation.id);
                    const completeTypes = new Set(
                        deliveryActive
                            ? [...subsets.values()]
                                  .filter((subset) => isWholeCollection(subset.query))
                                  .map((subset) => subset.objectType)
                            : []
                    );
                    const selection = {
                        subsets: [...subsets.entries()]
                            .filter(
                                ([, subset]) =>
                                    isWholeCollection(subset.query) || !completeTypes.has(subset.objectType)
                            )
                            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                            .map(([, subset]) => subset),
                        // Committed delivery contains rows only. Local action inspection must not
                        // replace its generation or rewrite metadata on a retained frame.
                        actionIds: parentSession ? [...actionIds].sort() : [],
                        ...(parentSession && inspectActions
                            ? { system: [{ objectType: "PendingAction" }] }
                            : {}),
                    };
                    const identity = Table.make({ name: "view-identity" }).encode(selection);
                    const current = yield* position(tx);
                    const generation =
                        (current.parentViewGeneration ?? 0) +
                        (current.parentViewIdentity === identity ? 0 : 1);
                    if (!Number.isSafeInteger(generation) || generation < 1)
                        return yield* fault("Internal", "Selected view generation exhausted.");
                    if (current.parentViewIdentity !== identity)
                        yield* tx.put(positions.progress, progressKey, {
                            ...current,
                            parentViewGeneration: generation,
                            parentViewIdentity: identity,
                        });
                    return { generation, selection, unsettled: pending.some(unsettled) };
                })
            )
        );
    });
    const adoptClientState = Effect.fnUntraced(function* (source: BoundParent, batch: ClientState) {
        const session = yield* sessionFor(source);
        if (
            batch.client.client.clientId !== session.client.clientId ||
            batch.client.connectionId !== session.connectionId
        )
            return yield* fault("Conflict", "Received state belongs to a different client connection.");
        const current = yield* access(tables.read(position));
        if ((batch.state.view?.generation ?? 0) !== (current.parentViewGeneration ?? 0)) return;
        const selection = current.parentViewIdentity
            ? Table.make<{ actionIds: readonly string[] }>({ name: "view-identity" }).decode(
                  current.parentViewIdentity
              )
            : undefined;
        yield* service.receiveParentState(batch.state, selection?.actionIds, batch.coverage);
        yield* source.acknowledge(
            session,
            batch.state.revision,
            batch.client.deliveredThrough,
            batch.state.view?.generation
        );
    });
    const settleParentActions = Effect.fnUntraced(function* (
        tx: Transaction,
        pending: readonly PendingAction[],
        results: readonly PendingAction[],
        requestedActionIds?: readonly string[]
    ) {
        const terminal = new Map(results.map((entry) => [entry.invocation.id, entry]));
        // The parent's result window may expire after a mapping failure. A
        // locally saved committed receipt still proves the action outcome.
        for (const { value: entry } of yield* tx.query(outbox))
            if (entry.receipt?.outcome === "committed" && !terminal.has(entry.invocation.id))
                terminal.set(entry.invocation.id, publicAction(entry));
        const known = new Map(
            [...pending, ...terminal.values()].map((entry) => [entry.invocation.id, entry])
        );
        for (const entry of yield* pendingIn(tx)) {
            const observed = known.get(entry.invocation.id);
            if (!observed) continue;
            const identity = Table.make<ActionRequest>({ name: "invocation" }).encode(entry.invocation);
            if (observed.requestIdentity !== entry.requestIdentity && observed.requestIdentity !== identity)
                return yield* fault("Conflict", "Parent invocation identity differs from the local action.");
            yield* tx.put(outbox, entry.invocation.id, { ...entry, includedInBase: true });
        }
        for (const row of yield* acceptedIn(tx)) {
            const observed = pending.find((entry) => entry.invocation.id === row.key);
            if (
                observed &&
                Table.make({ name: "invocation" }).encode(observed.invocation) !==
                    Table.make({ name: "invocation" }).encode(row.value.invocation)
            )
                yield* tx.put(outbox, row.key, {
                    ...row.value,
                    invocation: observed.invocation,
                    requestIdentity: observed.requestIdentity,
                });
        }
        for (const entry of terminal.values()) {
            const local = yield* tx.get(outbox, entry.invocation.id);
            if (local?.includedInBase && (entry.receipt || entry.failure)) {
                if (entry.receipt) yield* bindReceiptBlobs(tx, entry.receipt, local.invocation);
                yield* tx.put(completed, entry.invocation.id, {
                    ...entry,
                    requestIdentity:
                        Table.make({ name: "invocation" }).encode(entry.invocation) ===
                        Table.make({ name: "invocation" }).encode(local.invocation)
                            ? local.requestIdentity
                            : entry.requestIdentity,
                    sequence: local.sequence,
                    completedAt: yield* Clock.currentTimeMillis,
                    state: entry.receipt ? "acknowledged" : "blocked",
                    receipt: entry.receipt,
                });
                yield* deletePending(tx, entry.invocation.id);
            } else if (
                !local &&
                requestedActionIds?.includes(entry.invocation.id) &&
                (entry.receipt || entry.failure) &&
                !(yield* tx.get(completed, entry.invocation.id))
            ) {
                // Keep an observed result locally after its upstream interest ends.
                // It uses the ordinary receipt retention/GC, not another result cache.
                yield* tx.put(completed, entry.invocation.id, {
                    ...entry,
                    completedAt: yield* Clock.currentTimeMillis,
                    state: entry.receipt ? "acknowledged" : "blocked",
                });
            }
        }
        if (requestedActionIds)
            for (const row of yield* acceptedIn(tx)) {
                if (!requestedActionIds.includes(row.key as string) || known.has(row.key as string)) continue;
                yield* tx.put(outbox, row.key, {
                    ...publicAction(row.value),
                    state: "blocked",
                    retryRequiresAcknowledgement: true,
                    optimistic: false,
                    failure: "ResultExpired",
                    failureOutcome: "unknown",
                    failureRetryable: false,
                    failureMessage:
                        "The parent no longer retains this accepted action's result. Reconcile, retry explicitly, or discard it.",
                });
            }
    });
    const captureSelection = Effect.fnUntraced(function* (
        tx: Transaction,
        selected: PlannedView,
        emit: (record: DeliveryRecord) => Effect.Effect<void, BackendError>,
        speculative: boolean,
        checkpoint?: (generation: number) => Effect.Effect<void, BackendError>
    ) {
        const withAsyncPageRead = speculative ? tables.withAsyncPageRead : undefined;
        // Watching the outbox doesn't imply an action is pending. An empty
        // inspection without requested outcomes is a row-only capture. Prove
        // that in this same transaction, before allowing early replacement.
        const pendingIds = speculative ? yield* selectedPending(tx, selected.selection) : [];
        const needsActions =
            speculative &&
            (pendingIds
                ? pendingIds.length > 0
                : !withAsyncPageRead ||
                  (yield* tx.query(importedPending, { limit: 1 })).length > 0 ||
                  (yield* tx.query(outbox, { limit: 1 })).length > 0);
        const check = withAsyncPageRead && !needsActions ? checkpoint?.(selected.generation) : undefined;
        let sliceStarted = withAsyncPageRead ? yield* Clock.currentTimeMillis : 0;
        let visited = 0;
        // Several demanded subsets can select the same object. Each row has one
        // base/visible value within this transaction, independent of its query.
        const emittedRows = new Set<string>();
        // This proof belongs to this transaction, including every query page and
        // overlapping subset. Any overlay row (including a tombstone) prevents it.
        const baseOnlyTypes = new Map<string, boolean>();
        const filledWindows = new Set<CompiledSubset>();
        for (const subset of selected.selection.subsets) {
            const v = yield* view(subset.objectType);
            let baseOnly = !speculative;
            if (speculative) {
                let empty = baseOnlyTypes.get(subset.objectType);
                if (empty === undefined) {
                    empty = yield* boundary(
                        Effect.gen(function* () {
                            if ((yield* tx.query(v.overrides, { limit: 1 })).length) return false;
                            return !v.inherited || (yield* tx.query(v.inherited, { limit: 1 })).length === 0;
                        })
                    );
                    baseOnlyTypes.set(subset.objectType, empty);
                }
                baseOnly = empty;
            }
            let bases = new Map<Key, ObjectValue>();
            let captured = 0;
            yield* scanSelectedRows(
                (query) =>
                    boundary(
                        Effect.gen(function* () {
                            const read = baseOnly ? tx.query(v.base, query) : loadVisible(tx, v, query);
                            // A native read can finish after its JS promise is abandoned. Await
                            // it before the surrounding transaction can roll back or close.
                            const rows = yield* withAsyncPageRead
                                ? Effect.uninterruptible(withAsyncPageRead(read))
                                : read;
                            if (check) yield* check;
                            // Count before deduplication across subsets, including earlier pages.
                            captured += rows.length;
                            // Selected rows already carry their native storage keys. Read
                            // their baselines directly in one bounded batch, without an
                            // index lookup for each primary-key value.
                            bases = new Map();
                            if (!baseOnly) {
                                const keys = rows
                                    .filter((row) => !emittedRows.has(identity(subset.objectType, row.key)))
                                    .map((row) => row.key);
                                if (keys.length)
                                    for (const row of yield* tx.getMany(v.base, keys))
                                        bases.set(row.key, row.value);
                            }
                            return rows;
                        })
                    ),
                subset.query,
                (row) =>
                    Effect.gen(function* () {
                        // Encoding rows is synchronous on Hermes. Give incoming worker messages
                        // a turn during long pages, including overlap with a previous subset.
                        if (
                            withAsyncPageRead &&
                            ++visited % 8 === 0 &&
                            (yield* Clock.currentTimeMillis) - sliceStarted >= captureSliceMs
                        ) {
                            // A timer gives the worker a turn to receive the next view.
                            yield* Effect.sleep(1);
                            if (check) yield* check;
                            sliceStarted = yield* Clock.currentTimeMillis;
                        }
                        const key = identity(subset.objectType, row.key);
                        if (emittedRows.has(key)) return;
                        emittedRows.add(key);
                        const base = baseOnly ? row.value : bases.get(row.key);
                        if (base !== undefined)
                            yield* emit({
                                kind: "base",
                                objectType: subset.objectType,
                                key: row.key,
                                value: base,
                            });
                        if (
                            !baseOnly &&
                            (base === undefined || v.base.encode(base) !== v.base.encode(row.value))
                        )
                            yield* emit({
                                kind: "override",
                                objectType: subset.objectType,
                                key: row.key,
                                value: { deleted: false, value: row.value },
                            });
                    })
            );
            if (baseOnly && subset.query?.limit !== undefined && captured >= subset.query.limit)
                filledWindows.add(subset);
        }
        if (needsActions) {
            const first = yield* boundary(firstBlockedIn(tx));
            const send = (table: Table<PendingAction>, kind: "pending" | "completed", own = false) =>
                !pendingIds && kind === "pending"
                    ? boundary(
                          scanDeliveryRows(tx, table, {}, (row) =>
                              own && (row.value as LocalAction).includedInBase
                                  ? Effect.void
                                  : emit({
                                        kind,
                                        id: row.value.invocation.id,
                                        value: pendingForView(row.value, own ? first : undefined, selected),
                                    })
                          )
                      )
                    : Effect.forEach(
                          kind === "pending" ? pendingIds! : selected.selection.actionIds,
                          (id) =>
                              Effect.gen(function* () {
                                  const entry = yield* boundary(tx.get(table, id));
                                  if (entry && !(own && (entry as LocalAction).includedInBase))
                                      yield* emit({
                                          kind,
                                          id,
                                          value:
                                              kind === "pending"
                                                  ? pendingForView(entry, own ? first : undefined, selected)
                                                  : publicAction(entry),
                                      });
                              }),
                          { discard: true }
                      );
            yield* send(importedPending, "pending");
            yield* send(outbox, "pending", true);
            yield* send(importedCompleted, "completed");
            yield* send(completed, "completed");
        }
        const coverageEntries: DeliveryMetadata["coverage"][number][] = [];
        for (const subset of selected.selection.subsets) {
            const proof = yield* coverageFor(tx, subset);
            const cached = proof?.complete ? proof : yield* cachedCoverageFor(tx, subset);
            // A cache miss can synchronously decode a long history after the
            // last row checkpoint. Let queued view updates reach the worker
            // before committing this selection. Keep published frames intact.
            if (check && (yield* Clock.currentTimeMillis) - sliceStarted >= captureSliceMs) {
                yield* Effect.sleep(1);
                yield* check;
                sliceStarted = yield* Clock.currentTimeMillis;
            }
            // A load that failed for good (the source refused it, say) is reported with the
            // subset, so the child's readers fail with it rather than wait for rows.
            const demand = demands.get(subsetKey(subset));
            const failed =
                demand?.loadFailure?.revision === demand?.revision &&
                demand?.loadFailure?.error.retryable === false
                    ? demand.loadFailure.error
                    : undefined;
            coverageEntries.push({
                subset,
                complete: proof?.complete === true && !proof.invalidated,
                ...(cached ? { cached: true } : {}),
                ...(proof?.complete && !proof.invalidated && filledWindows.has(subset)
                    ? { filledWindow: true }
                    : {}),
                ...(failed ? { failure: { kind: failed.kind, message: failed.message } } : {}),
            });
        }
        return {
            sourceId: speculative ? ownSourceId : sourceId,
            schemaHash,
            generation: selected.generation,
            revision: (yield* tx.get(stateHead, "head"))!.revision,
            cursor: (yield* position(tx)).cursor,
            coverage: coverageEntries,
        } satisfies DeliveryMetadata;
    });
    // The view generation the current parent delivery opened with, when that parent
    // updates views in place. Every later view goes to the same stream, so its frames for
    // any generation from here up to the requested one, including frames captured before
    // an update reached the parent, install in order as views the stream passed through.
    let parentDeliveryFloor: number | undefined;
    const checkDelivery = Effect.fnUntraced(function* (tx: Transaction, meta: DeliveryMetadata) {
        if (meta.sourceId !== sourceId) return yield* fault("SourceMismatch", "Delivery source changed.");
        if (meta.schemaHash !== schemaHash)
            return yield* fault("SchemaMismatch", "Delivery definition changed.");
        if (
            parentSession &&
            (!meta.client ||
                !parentLease ||
                meta.client.client.clientId !== parentLease.client.clientId ||
                meta.client.client.resumeKey !== parentLease.client.resumeKey ||
                meta.client.client.sourceId !== sourceId)
        )
            return yield* fault("InvalidResponse", "Delivery belongs to a different client session.");
        const current = yield* position(tx);
        const generation = parentSession ? meta.generation : ((yield* deliveryGeneration) ?? meta.generation);
        if (current.parentViewGeneration === generation) return true;
        if (
            parentSession &&
            parentDeliveryFloor !== undefined &&
            generation >= parentDeliveryFloor &&
            generation < (current.parentViewGeneration ?? 0)
        ) {
            const importedHead = yield* tx.get(imported, "head");
            if (importedHead && importedHead.revision > meta.revision)
                return yield* fault("HistoryExpired", "A newer parent state replaced this target.");
            return false;
        }
        if (
            parentSession &&
            generation >= 1 &&
            generation < (current.parentViewGeneration ?? 0) &&
            current.parentViewIdentity
        ) {
            const selected = Table.make<PlannedView["selection"]>({ name: "view-identity" }).decode(
                current.parentViewIdentity
            );
            const rows = (subsets: readonly CompiledSubset[]) =>
                JSON.stringify([...new Set(subsets.map(subsetKey))].sort());
            if (rows(selected.subsets) === rows(meta.coverage.map((entry) => entry.subset))) {
                const importedHead = yield* tx.get(imported, "head");
                if (importedHead && importedHead.revision > meta.revision)
                    return yield* fault("HistoryExpired", "A newer parent state replaced this target.");
                return false;
            }
        }
        return yield* fault("ViewReplaced", "Delivery selection was superseded.");
    });
    const preserveReceipt = Effect.fnUntraced(function* (tx: Transaction, entry: PendingAction) {
        const local = yield* tx.get(outbox, entry.invocation.id);
        if (!local || !entry.receipt) return;
        if (
            entry.receipt.operationId !== local.invocation.id ||
            (entry.requestIdentity !== local.requestIdentity &&
                entry.requestIdentity !==
                    Table.make<ActionRequest>({ name: "invocation" }).encode(local.invocation))
        )
            return yield* fault("Conflict", "Parent result differs from the local action.");
        yield* tx.put(outbox, entry.invocation.id, {
            ...local,
            receipt: entry.receipt,
            state: "acknowledged",
        });
    });
    // Base keys a view-changing delivery may have to repair: rows whose committed value matches a
    // filter the view adds for the type, and rows the inherited or override layer changes, whose
    // baseline or visible value may match. Subsets the view already had are kept exact by the
    // deliveries themselves, as on a patch that leaves the view alone. Undefined means the view
    // adds the whole collection, so every key of the type is a candidate.
    const repairCandidates = Effect.fnUntraced(function* (
        tx: ReadTransaction,
        objectType: string,
        v: Overlay<ObjectValue>,
        added: readonly CompiledSubset[],
        installed: ReadonlySet<Key>
    ) {
        if (
            added.some(
                ({ objectType: type, query }) =>
                    type === objectType && query?.where && presenceOnly(query.where)
            )
        ) {
            // Prove membership after applying the patch, in this transaction.
            // An extra key detects truncation. Counts alone cannot distinguish
            // other types or overrides from the base keys we need to cover.
            const cap = Math.min(512, installed.size);
            const keys = yield* tx.keys(v.base, { limit: cap + 1 });
            if (
                keys.length <= cap &&
                keys.every((key) => installed.has(deliveryKey({ kind: "base", objectType, key })))
            )
                return [];
        }
        const found = new Map<string, Key>();
        for (const subset of added) {
            if (subset.objectType !== objectType) continue;
            const where = subset.query?.where;
            if (!where) return undefined;
            for (const row of yield* tx.query(v.base, { where }))
                found.set(identity(objectType, row.key), row.key);
        }
        const layered = new Map<string, Key>();
        for (const layer of v.inherited ? [v.inherited, v.overrides] : [v.overrides])
            for (const key of yield* tx.keys(layer)) layered.set(identity(objectType, key), key);
        for (const code of found.keys()) layered.delete(code);
        if (layered.size)
            for (const row of yield* tx.getMany(v.base, [...layered.values()]))
                found.set(identity(objectType, row.key), row.key);
        return [...found.values()];
    });
    const receiver = yield* makeDeliveryReceiver({
        tables,
        namespace: name("upstream"),
        beforeApply: (tx, batch) =>
            boundary(
                Effect.gen(function* () {
                    yield* checkDelivery(tx, batch.metadata);
                    if (parentSession && (yield* tx.query(outbox, { limit: 1 })).length > 0)
                        yield* batch.forEach((change) =>
                            change.kind === "put" && change.record.kind === "completed"
                                ? boundary(preserveReceipt(tx, change.record.value))
                                : Effect.void
                        );
                }).pipe(Effect.withSpan("Replica.delivery.preserveReceipts"))
            ),
        apply: (tx, batch) =>
            boundary(
                Effect.gen(function* () {
                    const currentInterests = yield* checkDelivery(tx, batch.metadata);
                    const current = yield* position(tx);
                    if (
                        batch.kind === "patch" &&
                        (current.deliveryMembershipVersion !== 1 || current.deliveryResident === false)
                    )
                        return yield* fault(
                            "HistoryExpired",
                            "Cached delivery membership must be rebuilt from a snapshot."
                        );
                    const deliverySelection = JSON.stringify(
                        [...new Set(batch.metadata.coverage.map((entry) => subsetKey(entry.subset)))].sort()
                    );
                    const changedView = current.deliverySelection !== deliverySelection;
                    const selectionOnly = batch.metadata.retention === "selection";
                    // A new query set replaces completeness claims even when its
                    // row delta continues the same installed delivery stream.
                    if (changedView && batch.kind !== "snapshot") yield* tx.clear(coverage);
                    if (batch.kind === "snapshot") {
                        yield* tx.clear(deliveryRows);
                        for (const [type] of views) {
                            yield* clearRowBlobs(tx, type, "base");
                        }
                        if (parentSession) {
                            yield* tx.clear(importedPending);
                            yield* tx.clear(importedCompleted);
                        }
                        yield* tx.clear(coverage);
                    }
                    // Repair a key if any of its base, baseline or visible values matches.
                    // Missing layers reuse a lower value and tombstones add none. Checking
                    // populated layers directly avoids reading and testing the same row again.
                    const matches = (objectType: string, key: Key, value: ObjectValue) =>
                        batch.metadata.coverage.some(
                            ({ subset }) =>
                                subset.objectType === objectType &&
                                (!subset.query?.where ||
                                    evaluateQuery([{ key, value }], { where: subset.query.where }).length > 0)
                        );
                    const matchesSelection = Effect.fnUntraced(function* (
                        objectType: string,
                        v: Overlay<ObjectValue>,
                        key: Key
                    ) {
                        const base = yield* tx.get(v.base, key);
                        if (base !== undefined && matches(objectType, key, base)) return true;
                        for (const layer of [v.inherited, v.overrides]) {
                            if (!layer) continue;
                            const entry = yield* tx.get(layer, key);
                            if (entry && !entry.deleted && matches(objectType, key, entry.value)) return true;
                        }
                        return false;
                    });
                    const rootUpdates = new Map<string, Set<Key>>();
                    const updateRoots = (objectType: string, key: Key) => {
                        if (!options.blobs || !attachmentTypes.has(objectType)) return;
                        const keys = rootUpdates.get(objectType) ?? new Set<Key>();
                        keys.add(key);
                        rootUpdates.set(objectType, keys);
                    };
                    const base = baseChanges(tx, {
                        updateRoots,
                        evict:
                            changedView && !selectionOnly
                                ? Effect.fnUntraced(function* (objectType, v, keys) {
                                      // Membership always leaves. Evict cached rows only within
                                      // the new selection, including inherited and predicted values.
                                      const bases = new Map(
                                          (yield* tx.getMany(v.base, keys)).map((row) => [row.key, row.value])
                                      );
                                      const inherited = v.inherited
                                          ? new Map(
                                                (yield* tx.getMany(v.inherited, keys)).map((row) => [
                                                    row.key,
                                                    row.value,
                                                ])
                                            )
                                          : undefined;
                                      const overrides = new Map(
                                          (yield* tx.getMany(v.overrides, keys)).map((row) => [
                                              row.key,
                                              row.value,
                                          ])
                                      );
                                      const tracking = transactions.get(tx);
                                      return keys.filter((key) => {
                                          const base = bases.get(key);
                                          const parent = inherited?.get(key);
                                          const local = overrides.get(key);
                                          if (
                                              !(base && matches(objectType, key, base)) &&
                                              !(
                                                  parent &&
                                                  !parent.deleted &&
                                                  matches(objectType, key, parent.value)
                                              ) &&
                                              !(
                                                  local &&
                                                  !local.deleted &&
                                                  matches(objectType, key, local.value)
                                              )
                                          )
                                              return false;
                                          // Visibility uses the top layer even when a lower one matched.
                                          // Remember it before deleting so subscribers see exactly one delta.
                                          const top = local ?? parent;
                                          tracking?.remember(
                                              objectType,
                                              key,
                                              top ? (top.deleted ? undefined : top.value) : base
                                          );
                                          return true;
                                      });
                                  })
                                : undefined,
                    });
                    yield* batch
                        .forEach((change) =>
                            boundary(
                                Effect.gen(function* () {
                                    if (change.kind === "remove" && change.ref.kind === "base")
                                        return yield* base.remove(change.ref.objectType, change.ref.key);
                                    if (change.kind === "put" && change.record.kind === "base")
                                        return yield* base.put(
                                            change.record.objectType,
                                            change.record.key,
                                            change.record.value
                                        );
                                    yield* base.flush();
                                    const ref = change.kind === "put" ? change.record : change.ref;
                                    if (!("objectType" in ref)) {
                                        if (!parentSession)
                                            return yield* fault(
                                                "InvalidResponse",
                                                "A committed source published speculative actions."
                                            );
                                        const table =
                                            ref.kind === "pending" ? importedPending : importedCompleted;
                                        if (
                                            change.kind === "put" &&
                                            (change.record.kind === "pending" ||
                                                change.record.kind === "completed")
                                        ) {
                                            if (change.record.value.invocation.id !== ref.id)
                                                return yield* fault(
                                                    "InvalidResponse",
                                                    "Incoming action key differs from its ID."
                                                );
                                            yield* tx.put(table, ref.id, change.record.value);
                                        } else yield* tx.delete(table, ref.id);
                                        return;
                                    }
                                    const v = yield* view(ref.objectType);
                                    if (change.kind === "put")
                                        yield* tx.put(deliveryRows, deliveryKey(ref), true);
                                    else yield* tx.delete(deliveryRows, deliveryKey(ref));
                                    if (!v.inherited)
                                        return yield* fault(
                                            "InvalidResponse",
                                            "A committed source published an override."
                                        );
                                    if (change.kind === "remove") {
                                        if (changedView) {
                                            // Leaving a view is not evidence that an unrelated
                                            // cached object was deleted. Match snapshot repair:
                                            // repair the new selected region, retaining other
                                            // rows without their old completeness proof.
                                            if (!(yield* matchesSelection(ref.objectType, v, ref.key)))
                                                return;
                                        }
                                        yield* tx.delete(v.inherited, ref.key);
                                    } else if (change.record.kind === "override")
                                        yield* putIncomingRow(
                                            tx,
                                            v,
                                            definitions.get(ref.objectType)!.primaryKey,
                                            encryptedProperties.get(ref.objectType)!,
                                            ref.key,
                                            change.record
                                        );
                                    yield* touch(tx, ref.objectType, ref.key);
                                    updateRoots(ref.objectType, ref.key);
                                })
                            )
                        )
                        .pipe(Effect.andThen(base.flush()), Effect.withSpan("Replica.delivery.applyRecords"));
                    if (batch.kind === "snapshot" || changedView) {
                        const previousSelection = new Set<string>(
                            current.deliverySelection ? JSON.parse(current.deliverySelection) : []
                        );
                        const addedSubsets = batch.metadata.coverage
                            .map((entry) => entry.subset)
                            .filter((subset) => !previousSelection.has(subsetKey(subset)));
                        yield* Effect.gen(function* () {
                            // Membership is small metadata in this transaction.
                            // Reading it once avoids a separately guarded lookup
                            // for every cached row during view repair.
                            const installed = new Set((yield* tx.query(deliveryRows)).map((row) => row.key));
                            // An authorized selection is the full grant for this cache. Unrestricted
                            // deliveries can keep unrelated rows under the ordinary GC policy.
                            for (const [objectType, v] of views) {
                                for (const [kind, table] of [
                                    ["base", v.base],
                                    ["override", v.inherited],
                                ] as const) {
                                    if (!table) continue;
                                    // A view change outside a snapshot repairs only the region it
                                    // adds (see `repairCandidates`), so it costs that region, not
                                    // the whole cache. A snapshot also retains every row's
                                    // attachments, and the sparse override table stays a scan.
                                    const candidates =
                                        selectionOnly || batch.kind === "snapshot" || kind === "override"
                                            ? undefined
                                            : yield* repairCandidates(
                                                  tx,
                                                  objectType,
                                                  v,
                                                  addedSubsets,
                                                  installed
                                              );
                                    let after: Key | undefined;
                                    for (;;) {
                                        const keys = candidates
                                            ? candidates
                                            : yield* tx.keys(
                                                  table as Table<ObjectValue | Override<ObjectValue>>,
                                                  { after, limit: 128 }
                                              );
                                        for (const key of keys)
                                            yield* boundary(
                                                Effect.gen(function* () {
                                                    let removed = false;
                                                    if (
                                                        !installed.has(deliveryKey({ kind, objectType, key }))
                                                    ) {
                                                        const refreshed =
                                                            selectionOnly ||
                                                            installed.has(
                                                                deliveryKey({
                                                                    kind:
                                                                        kind === "base" ? "override" : "base",
                                                                    objectType,
                                                                    key,
                                                                })
                                                            ) ||
                                                            (yield* matchesSelection(objectType, v, key));
                                                        if (refreshed) {
                                                            removed = true;
                                                            yield* tx.delete(
                                                                table as Table<
                                                                    ObjectValue | Override<ObjectValue>
                                                                >,
                                                                key
                                                            );
                                                            if (
                                                                kind === "base" &&
                                                                v.inherited &&
                                                                !installed.has(
                                                                    deliveryKey({
                                                                        kind: "override",
                                                                        objectType,
                                                                        key,
                                                                    })
                                                                )
                                                            )
                                                                yield* tx.delete(v.inherited, key);
                                                        }
                                                    }
                                                    if (batch.kind === "snapshot" || removed)
                                                        updateRoots(objectType, key);
                                                })
                                            );
                                        if (candidates || keys.length < 128) break;
                                        after = keys.at(-1);
                                    }
                                }
                            }
                        }).pipe(Effect.withSpan("Replica.delivery.repairSnapshot"));
                    }
                    // Retain only the final composed baseline, once per changed
                    // identity. Inherited records can change or disappear after
                    // a base record, so earlier per-record reconciliation repeats
                    // work and can temporarily protect the wrong attachment.
                    yield* Effect.gen(function* () {
                        for (const [objectType, changed] of rootUpdates) {
                            // Nothing to retain for a type that cannot hold attachments: skip
                            // reading its rows back.
                            if (!options.blobs || !attachmentTypes.has(objectType)) continue;
                            const v = views.get(objectType)!;
                            const keys = [...changed];
                            for (let offset = 0; offset < keys.length; offset += 128) {
                                const page = keys.slice(offset, offset + 128);
                                const bases = new Map(
                                    (yield* tx.getMany(v.base, page)).map((row) => [row.key, row.value])
                                );
                                const inherited = v.inherited
                                    ? new Map(
                                          (yield* tx.getMany(v.inherited, page)).map((row) => [
                                              row.key,
                                              row.value,
                                          ])
                                      )
                                    : undefined;
                                yield* retainBaseBlobs(
                                    tx,
                                    objectType,
                                    page.map((key) => {
                                        const entry = inherited?.get(key);
                                        return {
                                            key,
                                            value: bases.get(key),
                                            additional: entry?.deleted ? undefined : entry?.value,
                                        };
                                    })
                                );
                            }
                        }
                    }).pipe(Effect.withSpan("Replica.delivery.retainAttachments"));
                    // Several offset demands can share the same retained prefix. Encode
                    // each once and write each matching coverage key only once.
                    const retained = new Map<string, Map<string, CompiledSubset>>();
                    for (const [key, { subset }] of demands) {
                        const prefix = subsetKey({ ...subset, query: retentionQuery(subset.query) });
                        let group = retained.get(prefix);
                        if (!group) retained.set(prefix, (group = new Map()));
                        group.set(key, subset);
                    }
                    for (const entry of batch.metadata.coverage) {
                        const failure =
                            entry.failure &&
                            new BackendError({
                                operation: "replica.parent",
                                kind: entry.failure.kind,
                                message: entry.failure.message,
                                retryable: false,
                            });
                        const id = subsetKey(entry.subset);
                        const targets = new Map(retained.get(id));
                        if (!targets.has(id)) targets.set(id, entry.subset);
                        for (const [key, subset] of targets) {
                            if (failure) deliveredFailures.set(key, failure);
                            else deliveredFailures.delete(key);
                            yield* tx.put(coverage, key, {
                                subset,
                                complete: entry.complete || entry.cached === true,
                                invalidated: !entry.complete,
                                snapshotCursor: batch.metadata.cursor,
                                updatedAt: yield* Clock.currentTimeMillis,
                            });
                        }
                    }
                    // The rule a loaded window follows (see prepareSnapshotIn): a complete
                    // window holding fewer rows than its limit holds every row its filter
                    // matches. The parent delivered all of the window's rows, so fewer local
                    // matches than the limit prove the window short. The child can then
                    // answer reads of that filter itself, such as a live query's boundary
                    // and continuation reads, instead of waiting on its parent.
                    const delivered = new Set(
                        batch.metadata.coverage.map((entry) => subsetKey(entry.subset))
                    );
                    for (const entry of batch.metadata.coverage) {
                        const query = entry.subset.query;
                        // A filled base prefix cannot prove the whole filter. Parents
                        // without this hint and overlaid views still use the local count.
                        if (!entry.complete || entry.filledWindow || query?.limit === undefined) continue;
                        if (query.offset || query.after !== undefined || query.limit === 0) continue;
                        const base = (yield* view(entry.subset.objectType)).base;
                        const matches = query.where
                            ? yield* tx.query(base, { where: query.where, limit: query.limit })
                            : yield* tx.keys(base, { limit: query.limit });
                        const whole = shortWindowFilter(query, true, matches.length);
                        if (whole === false) continue;
                        const proved: CompiledSubset = {
                            objectType: entry.subset.objectType,
                            ...(whole ? { query: whole } : {}),
                        };
                        const key = subsetKey(proved);
                        if (delivered.has(key)) continue;
                        yield* tx.put(coverage, key, {
                            subset: proved,
                            complete: true,
                            invalidated: false,
                            snapshotCursor: batch.metadata.cursor,
                            updatedAt: yield* Clock.currentTimeMillis,
                        });
                    }
                    yield* tx.put(positions.progress, progressKey, {
                        ...current,
                        cursor: batch.metadata.cursor,
                        deliverySelection,
                        deliveryMembershipVersion: 1,
                        deliveryResident: true,
                        deliveryRefresh: undefined,
                    });
                    if (parentSession) {
                        const selected = current.parentViewIdentity
                            ? Table.make<{ actionIds: readonly string[] }>({ name: "view-identity" }).decode(
                                  current.parentViewIdentity
                              )
                            : undefined;
                        // Positive outcomes remain valid in an older same-row target.
                        // Its absence cannot establish expiry for newer interests.
                        yield* settleParentActions(
                            tx,
                            (yield* tx.query(importedPending)).map((row) => row.value),
                            (yield* tx.query(importedCompleted)).map((row) => row.value),
                            currentInterests ? selected?.actionIds : undefined
                        );
                        yield* tx.put(imported, "head", {
                            sourceId,
                            revision: batch.metadata.revision,
                            resident: true,
                            view: { generation: batch.metadata.generation },
                        });
                    }
                    yield* rebase(tx);
                })
            ),
    });
    const acquireDemand = Effect.fnUntraced(function* (subset: CompiledSubset) {
        yield* view(subset.objectType);
        const prepared = yield* Effect.try({
            try: () => {
                evaluateQuery([], subset.query ?? {});
                const definition = definitions.get(subset.objectType)!;
                const codec = Table.make<CompiledSubset>({ name: "subset-copy" });
                return {
                    indexes: indexesForQuery(subset.query ?? {}, options.ir, definition),
                    key: subsetKey(subset),
                    copy: codec.decode(codec.encode(subset)),
                };
            },
            catch: (cause) => fault("InvalidRequest", "Invalid subset query.", cause),
        });
        for (const index of prepared.indexes)
            yield* access(tables.ensureIndex(views.get(subset.objectType)!.base, index, { automatic: true }));
        const { key, copy } = prepared;
        yield* retain(subset.objectType, "remote", key, copy);
        yield* Effect.makeSpanScoped("Replica.demand", {
            root: true,
            attributes: { activity: "subscription", objectType: subset.objectType },
        });
        if (deliveryActive) {
            yield* wakeState;
            return;
        }
        // A one-shot parent read holds the entire selection through capture.
        if (options.live === false || parentSession) return;
        const document = objectDocument(objectSubset(copy.objectType, copy.query));
        const journal = journalFor(copy.objectType);
        const backendWatch = journal ? undefined : adapter.watch?.(document);
        const polling = journal ? undefined : planQueryPoll(adapter, document, options.demand?.refresh);
        const demand = demands.get(key)!;
        demand.watched = Boolean(backendWatch);
        if (backendWatch && isLeadingWindow(copy.query)) {
            const filter = filterKey(copy);
            let windows = windowsByFilter.get(filter);
            if (!windows) windowsByFilter.set(filter, (windows = new Set()));
            windows.add(demand);
        }
        demand.pollDisabled = !backendWatch && !polling;
        const pollIntervalMs = backendWatch ? undefined : polling?.intervalMs;
        if (pollIntervalMs !== undefined && (!Number.isFinite(pollIntervalMs) || pollIntervalMs < 100))
            return yield* fault("InvalidConfiguration", "Subset poll interval must be at least 100 ms.");
        const needsBaseline = backendWatch || polling?.checked;
        if (!needsBaseline && demand.watchReady) {
            yield* Deferred.succeed(demand.watchReady, undefined);
            yield* wakeState;
        }
        if (!backendWatch && !polling) return;
        let firstWatch = true;
        let quietOpening = false;
        demand.pollIntervalMs = pollIntervalMs;
        const invalidateCoverage = Effect.sync(() => coverageGenerations.set(copy.objectType, Symbol())).pipe(
            Effect.andThen(
                boundary(
                    tables.transaction((tx) =>
                        Effect.gen(function* () {
                            for (const cached of yield* tx.query(coverage, {
                                where: usableCoverageFor(copy.objectType),
                            }))
                                // Several subset watches can report the same source change.
                                // Keep the generation fence above, but do not rewrite every
                                // already-invalid proof for each callback.
                                if (!cached.value.invalidated)
                                    yield* tx.put(coverage, cached.key, {
                                        ...cached.value,
                                        invalidated: true,
                                    });
                        })
                    )
                )
            ),
            Effect.withSpan("Replica.invalidateCoverage", { attributes: { objectType: copy.objectType } })
        );
        const resetCoverage = boundary(
            tables.transaction((tx) =>
                Effect.gen(function* () {
                    const records = yield* tx.query(coverage, {
                        where: usableCoverageFor(copy.objectType),
                    });
                    // A short watch maintains the separate filter proof until its
                    // limit fills. Never infer that proof again from the original
                    // page's row count after an exact change.
                    const maintained = records
                        .filter((record) => stillWatched(record, demand))
                        .map((record) => record.value.subset);
                    let invalidated = false;
                    for (const record of records) {
                        if (
                            !record.value.invalidated &&
                            !maintained.some((proof) => coversSubset(record.value.subset, proof))
                        ) {
                            yield* tx.put(coverage, record.key, { ...record.value, invalidated: true });
                            invalidated = true;
                        }
                    }
                    return {
                        invalidated,
                        maintained: maintained.some((proof) => coversSubset(copy, proof)),
                    };
                })
            )
        );
        yield* Effect.forkScoped(
            superviseWatch({
                acquire: () =>
                    Effect.gen(function* () {
                        const initial = firstWatch;
                        firstWatch = false;
                        if (needsBaseline && !initial) demand.watchReady = yield* Deferred.make<void>();
                        const acquisition =
                            backendWatch && (initial ? backendWatch : adapter.watch?.(document));
                        if (backendWatch && !acquisition)
                            return yield* fault(
                                "InvalidConfiguration",
                                "Subset watch is no longer available."
                            );
                        const stream = acquisition ? yield* acquisition : yield* polling!.acquire;
                        if (needsBaseline) {
                            // Acquisition closes the missed-event gap. Fence an old
                            // finite read before repairing this watch's own proof.
                            if (!initial || demand.installed !== 0) demand.revision++;
                            const reset = yield* resetCoverage;
                            // The initial view already requested a capture. An opening watch
                            // with no installed proof or invalidations adds no client data.
                            quietOpening = initial && !reset.invalidated && !reset.maintained;
                        }
                        yield* Effect.acquireRelease(
                            Effect.sync(() => {
                                demand.watchers++;
                            }).pipe(Effect.andThen(diagnostics.changed)),
                            () =>
                                Effect.sync(() => {
                                    demand.watchers--;
                                }).pipe(Effect.andThen(diagnostics.changed))
                        );
                        return stream;
                    }),
                canRun: canSync,
                authentication,
                onValue: (event) =>
                    Effect.gen(function* () {
                        if (backendWatch && event && typeof event === "object") {
                            const applied = yield* applyWatchChanges(copy.objectType, event.changes);
                            yield* Effect.annotateCurrentSpan("applied", applied);
                            if (applied) {
                                yield* notify;
                                yield* diagnostics.changed;
                                return;
                            }
                        }
                        if (serveStale && !backendWatch) {
                            // A poll tick says only that this demand is due.
                            yield* markRevalidate(new Set([copy.objectType]), false, [
                                copy,
                                demand.coveredBy,
                            ]);
                            yield* diagnostics.changed;
                            return;
                        }
                        // Fence this watch's old request synchronously. A reset
                        // repairs its own missed events; unrelated healthy watches
                        // retain their proofs and their in-flight type generation.
                        if (!demand.loadFailure || demand.loadFailure.error.retryable) demand.revision++;
                        const maintained =
                            event === "reset"
                                ? (yield* resetCoverage).maintained
                                : (yield* invalidateCoverage, false);
                        yield* Effect.annotateCurrentSpan("reusedCoverage", maintained);
                        yield* diagnostics.changed;
                        yield* wakeState;
                    }).pipe(
                        Effect.withSpan("Replica.watchHint", {
                            attributes: {
                                objectType: copy.objectType,
                                hint:
                                    event === "reset"
                                        ? "reset"
                                        : event && typeof event === "object"
                                          ? "changes"
                                          : "invalidate",
                            },
                        })
                    ),
                onError: (error, attempt) =>
                    Effect.sync(() => {
                        // Only an attempt that was delivering hints can have dropped one.
                        // A watch that never opened or never reported a change leaves
                        // its snapshot valid: mark the demand unmaintained so coverage
                        // falls back to age-based revalidation instead of reloading now.
                        // Successful re-acquisitions still repair the gap (see acquire).
                        const denied = error?.kind === "Forbidden" || error?.kind === "Unauthenticated";
                        const missed = error !== undefined && (denied || (attempt?.delivered ?? true));
                        if (missed || (!error && demand.watchFailure)) demand.revision++;
                        if (denied) demand.loadFailure = { revision: demand.revision, error };
                        demand.watchFailure = error;
                        return missed;
                    }).pipe(
                        Effect.flatMap((missed) =>
                            missed
                                ? invalidateCoverage.pipe(Effect.catch(service.reportReplicationFailure))
                                : Effect.void
                        ),
                        Effect.andThen(diagnostics.changed),
                        Effect.andThen(
                            demand.watchReady ? Deferred.succeed(demand.watchReady, undefined) : Effect.void
                        ),
                        Effect.andThen(wakeState),
                        Effect.andThen(
                            !error && quietOpening && demand.installed === 0 ? notifyReaders : localNotify
                        )
                    ),
                // A provider that rejects this watch outright is not retried. Fall back
                // to the route's poll policy when configured; otherwise coverage ages out.
                onTerminal: (error) =>
                    backendWatch && polling && error.kind !== "Forbidden" && error.kind !== "Unauthenticated"
                        ? Effect.gen(function* () {
                              const configuredInterval = polling.intervalMs;
                              demand.pollIntervalMs = configuredInterval;
                              yield* diagnostics.changed;
                              for (;;) {
                                  yield* Effect.sleep(configuredInterval);
                                  if (serveStale) {
                                      yield* markRevalidate(new Set([copy.objectType]), false, [
                                          copy,
                                          demand.coveredBy,
                                      ]).pipe(Effect.catch(service.reportReplicationFailure));
                                      continue;
                                  }
                                  demand.revision++;
                                  yield* invalidateCoverage.pipe(
                                      Effect.catch(service.reportReplicationFailure)
                                  );
                                  yield* wakeState;
                              }
                          })
                        : Effect.void,
            }).pipe(
                whileOnline(connectivity),
                Effect.withSpan("Replica.watchSubset", {
                    root: true,
                    attributes: { activity: "subscription", objectType: copy.objectType },
                })
            ),
            { startImmediately: true }
        );
    });
    const demandCodec = Table.make<CompiledSubset>({ name: "demand" });
    const demandCache = yield* makeDemandCache({
        // Live replicas keep a released subset's demand briefly, so a consumer that
        // comes straight back (a remount, a view replaced by resubscribing) reuses its
        // load and watch. A one-shot replica has nothing running to keep.
        policy: {
            ...options.demand,
            idleRetentionMs,
        },
        acquire: (key) => acquireDemand(demandCodec.decode(key)),
        // Kept for the idle window only if the replica holds a confirmation of it, in stored
        // coverage. That survives a restart, so a restarted replica keeps its previous run's
        // loaded view; a subset that never loaded has only a fetch to cancel.
        retainIdle: (key) =>
            access(tables.read((tx) => cachedCoverageFor(tx, demandCodec.decode(key)))).pipe(
                Effect.map((covered) => covered !== undefined),
                Effect.orElseSucceed(() => true)
            ),
    });
    const waitForDelivery = (
        subset: CompiledSubset | undefined,
        resultType: "cached" | "complete" = "complete"
    ) =>
        Effect.scoped(
            Effect.gen(function* () {
                if (!deliveryActive) return;
                if (parentSession) yield* awaitAuthentication;
                if (!(yield* canSync)) return;
                // Subscribe before inspecting state: installation can finish between
                // the read and the wait. Readiness is scoped, not a ten-second IO budget.
                const updates = yield* PubSub.subscribe(events);
                for (;;) {
                    if (parentSession) yield* awaitAuthentication;
                    if (!(yield* canSync)) return;
                    if (replicationError?.recovery === "stop")
                        return yield* fault(replicationError.kind, replicationError.message);
                    const refused = subset && deliveredFailures.get(subsetKey(subset));
                    if (refused) return yield* refused;
                    // A subset nobody demands any more will not be delivered: return, as a
                    // replica that loads for itself does when a demand is released.
                    if (subset && !demands.has(subsetKey(subset))) return;
                    const installed = yield* receiver.installed;
                    const proof =
                        subset && installed?.metadata
                            ? yield* access(
                                  tables.read((tx) =>
                                      resultType === "cached"
                                          ? cachedCoverageFor(tx, subset)
                                          : coverageFor(tx, subset)
                                  )
                              )
                            : undefined;
                    if (
                        installed?.metadata &&
                        (subset
                            ? // An unrelated demand/action interest can replace the selected
                              // generation without invalidating this query's installed rows.
                              proof?.complete === true && (resultType === "cached" || !proof.invalidated)
                            : parentSession
                              ? installed.metadata.generation === (yield* requestedView()).generation
                              : yield* Effect.flatMap(requestedView(), (selected) =>
                                    access(
                                        tables.read((tx) =>
                                            Effect.forEach(selected.selection.subsets, (selectedSubset) =>
                                                service.hasCoverage(tx, selectedSubset)
                                            ).pipe(Effect.map((covered) => covered.every(Boolean)))
                                        )
                                    )
                                ))
                    ) {
                        const demand = subset && demands.get(subsetKey(subset));
                        if (
                            subset &&
                            demand &&
                            proof &&
                            !proof.invalidated &&
                            subsetKey(proof.subset) !== subsetKey(subset)
                        ) {
                            demand.installed = demand.revision;
                            demand.coveredBy = proof.subset;
                            demand.coverageProof = {
                                reason: isWholeCollection(proof.subset.query) ? "collection" : "query",
                                maintainedBy: "watch",
                            };
                        }
                        return;
                    }
                    yield* PubSub.take(updates);
                }
            })
        );
    const openingWatches = (requested?: ReadonlySet<string>) =>
        [...demands].filter(
            ([key, demand]) =>
                (requested === undefined || requested.has(key)) &&
                demand.installed !== demand.revision &&
                demand.watchReady !== undefined &&
                !Deferred.isDoneUnsafe(demand.watchReady)
        );
    // Admit demands their existing coverage already proves, from one read
    // transaction and without the publication gate. Loads, refreshes and outbox
    // dispatch keep the gate; admission installs no rows, it only records a proof
    // that a sync pass would also accept. A stale proof wakes the state loop, which
    // revalidates it in the background. Anything unproven takes the gated path.
    const admitCovered = (subsets: readonly CompiledSubset[]) =>
        Effect.gen(function* () {
            // Journal-backed sources keep pull-before-serve; delivery and protocol
            // children have their own readiness paths.
            if (subsets.some((subset) => journalFor(subset.objectType)) || parentSession || deliveryActive)
                return false;
            if (replicationError?.recovery === "stop") return false;
            const selected: DemandRef[] = [];
            for (const subset of subsets) {
                const key = subsetKey(subset);
                const demand = demands.get(key);
                // Unacquired subsets and terminal failures report through a sync pass.
                if (
                    !demand ||
                    (demand.loadFailure?.revision === demand.revision && !demand.loadFailure.error.retryable)
                )
                    return false;
                // Capture fences before the first asynchronous storage operation.
                selected.push(demandRef(key, demand));
            }
            const { proven, stale } = yield* proveDemands(selected, true);
            if (stale) yield* wakeState;
            return proven.every(Boolean);
        });
    // Only a fresh fetch needs the acquisition barrier. Recheck after taking the
    // gate, and wait outside it so a slow subscription cannot block other views
    // or action publication. Cached/offline reads keep their existing behavior.
    const syncReady = (requested?: ReadonlySet<string>) =>
        Effect.scoped(
            Effect.gen(function* () {
                const updates = yield* PubSub.subscribe(events);
                for (;;) {
                    yield* runStateSync(requested);
                    if (!(yield* canSync)) return;
                    const pending = openingWatches(requested);
                    if (pending.length === 0) return;
                    yield* Effect.raceFirst(
                        Effect.forEach(
                            pending,
                            ([, demand]) =>
                                Effect.raceFirst(
                                    Deferred.await(demand.watchReady!),
                                    Deferred.await(demand.released)
                                ),
                            { concurrency: "unbounded", discard: true }
                        ),
                        PubSub.take(updates)
                    );
                }
            })
        );
    // One selected view can contain many subsets. A state pass already checks
    // aggregate demand; repeating it per subset only serializes the same work.
    const syncSelection = (
        subsets: readonly CompiledSubset[],
        resultType: "cached" | "complete" = "complete"
    ) => {
        if (subsets.length === 0) return Effect.void;
        return deliveryActive
            ? wakeState.pipe(
                  Effect.andThen(
                      Effect.forEach(subsets, (subset) => waitForDelivery(subset, resultType), {
                          discard: true,
                      })
                  )
              )
            : parentSession
              ? service.refreshParent(parentSession)
              : admitCovered(subsets).pipe(
                    Effect.flatMap((admitted) =>
                        admitted ? Effect.void : syncReady(new Set(subsets.map(subsetKey)))
                    )
                );
    };
    // A serial owner holds the publication gate while dispatching. Its sync pass already
    // declines to install rows while an action is unsettled. A child must be able to
    // inspect that very prediction without waiting behind the dispatch. Subscribe before
    // checking to cover a send starting as we queue for the gate.
    const syncForSnapshot = (subsets: readonly CompiledSubset[]) => {
        const sync = syncSelection(subsets);
        if (detachedLoads || parentSession || deliveryActive) return sync;
        return Effect.raceFirst(
            sync,
            Effect.scoped(
                Effect.gen(function* () {
                    const changes = yield* PubSub.subscribe(events);
                    while (!(yield* service.pending).some(unsettled)) yield* PubSub.take(changes);
                })
            )
        );
    };
    // Live client deliveries by client, so a view change edits the open subscription
    // instead of replacing it (see `updateClientView`).
    const liveClientViews = new Map<
        string,
        { readonly update: (view: PlannedView) => Effect.Effect<void, BackendError> }
    >();
    // A view sent before its subscription reached this replica (over RPC the stream
    // opens a round trip later). The subscription starts from it when it opens.
    const earlyClientViews = new Map<string, PlannedView>();
    // A result can be released against older evidence, but never against a
    // different visible revision. A newly confirmed empty page advances proof
    // even if it did not change a single row.
    const queryEvidence = Effect.fnUntraced(function* (
        tx: ReadTransaction,
        subset: CompiledSubset,
        revision: number
    ): Effect.fn.Return<Evidence, OntologyStorageError | BackendError> {
        if ((yield* visibleRevision(tx)) !== revision) return "local";
        if (subset.query?.limit === 0) return "complete";
        const { objectType, query } = subset;
        const first = { objectType, query: { ...query, limit: 1 } };
        const journal = journalFor(objectType);
        const cursor = journal ? (yield* position(tx)).cursor : undefined;
        let best: Cursor | undefined;
        const consider = Effect.fnUntraced(function* (record: Coverage) {
            if (!record.complete || record.invalidated || (journal && record.barrierCursor !== undefined))
                return false;
            const supplied = record.subset;
            if (!hasWindow(supplied.query)) return coversSubset(subset, supplied);
            if (!coversSubset(first, supplied)) return false;
            if (journal && record.snapshotCursor !== cursor) return false;
            let end = record.windowEnd;
            if (!end) {
                const window = supplied.query!;
                if (window.limit === undefined) return true;
                // Parent deliveries and journal reads track membership without
                // a stored sort boundary. Never derive it from local predictions.
                if (record.rowKeys && !journal) return true;
                const v = views.get(objectType);
                if (!v) return false;
                const [row] = yield* loadBaseline(tx, v, {
                    ...window,
                    limit: 1,
                    offset: (window.offset ?? 0) + window.limit - 1,
                });
                if (!row) return true;
                end = cursorOf(row, window);
            }
            if (!best || compareCursors(best, end, query ?? {}) < 0) best = end;
            return false;
        });
        const exact = yield* tx.get(coverage, subsetKey(subset));
        if (exact && (yield* consider(exact))) return "complete";
        if (!best)
            for (const { value } of yield* tx.query(coverage, { where: usableCoverageFor(objectType) }))
                if (yield* consider(value)) return "complete";
        return best ?? "local";
    });
    const visibleRevision = (tx: ReadTransaction) =>
        tx.get(stateHead, "head").pipe(Effect.map((head) => head?.visibleRevision ?? 0));
    let queryOwner: string | undefined;
    const viewIdentity = () =>
        (queryOwner ??= queryBinding([
            ownSourceId,
            sourceId,
            // Binding to both protects against schema drift and
            // a cache rebuild under an identical contract (e.g.
            // a provider id changed). Never synchronously hash
            // a multi-megabyte definition on the first query.
            schemaHash,
            progressKey,
            accessDigest,
            options.context,
        ]));
    const publicReader = (tx: ReadTransaction): import("@party-stack/ontology-backend/query").QueryReader => {
        const { loadSubset } = reader(tx, false);
        return {
            ir: options.ir,
            loadSubset: (type, query) =>
                Effect.map(loadSubset(type, query), (rows) => publicRows(type, rows)),
        };
    };

    const service: ReplicaService = {
        resultCoverage: yield* makeResultCoverage(open, (key) => {
            const answer = queryViews.result(viewIdentity(), key, ownSourceId);
            return {
                read: access(answer.read),
                write: (roots, current) => access(answer.write(roots, () => !closed && current())),
            };
        }),
        proxyInvalidation: { writeGeneration: 0, invalidatedGeneration: 0, dirtyTypes: [] },
        reportWatchFailure: (error) =>
            Effect.sync(() => {
                changeWatchFailure = error;
            }).pipe(
                Effect.andThen(diagnostics.changed),
                Effect.andThen(wakeState),
                Effect.andThen(
                    error
                        ? Effect.logWarning("Replica change subscription failed", {
                              kind: error.kind,
                              retryable: error.retryable,
                          })
                        : Effect.void
                )
            ),
        localTransaction: (body) =>
            access(tables.transaction((tx) => body(tx, reader(tx, false)))).pipe(Effect.tap(() => notify)),
        visibleChanges: access(PubSub.subscribe(visibleEvents)).pipe(
            Effect.map((subscription) =>
                Stream.fromSubscription(subscription).pipe(
                    Stream.filter((event) => event.previous !== event.revision),
                    Stream.as(undefined)
                )
            )
        ),
        residentQuery: residentQuery({
            ir: options.ir,
            context: options.context,
            changes: access(PubSub.subscribe(visibleEvents)),
            checkpoint: (document, inputs) =>
                access(
                    queryViews.operator(
                        viewIdentity(),
                        ownSourceId,
                        { ir: options.ir, context: options.context },
                        document,
                        inputs,
                        publicReader,
                        open
                    )
                ),
            snapshot: (read) =>
                access(
                    tables.read((tx) =>
                        Effect.flatMap(visibleRevision(tx), (revision) => read(revision, publicReader(tx)))
                    )
                ),
        }),
        visibleRevision,
        readVisibleRevision: access(tables.read(visibleRevision)),
        defaultResultType: options.live === false ? "complete" : "cached",
        retire: (error) =>
            Effect.andThen(
                Effect.sync(() => {
                    closedWith = error;
                }),
                Deferred.fail(retired, error)
            ),
        retired: Deferred.await(retired),
        hasCoverage: (tx, subset) =>
            Effect.gen(function* () {
                const proof = yield* coverageFor(tx, subset);
                return proof?.complete === true && !proof.invalidated;
            }),
        outboxWakeups: outboxWake,
        reportReplicationFailure: (error) =>
            Effect.gen(function* () {
                const recovery = error && deliveryRecovery(error);
                replicationError =
                    error && recovery !== "selection"
                        ? { kind: error.kind, message: error.message, recovery: recovery! }
                        : undefined;
                yield* localNotify;
            }),
        evidence: (subset, revision) => access(tables.read((tx) => queryEvidence(tx, subset, revision))),
        observeRows: (objectType, query, settings) =>
            Stream.suspend(() => {
                const cache =
                    settings?.checkpoint && !query?.offset
                        ? queryViews.open(viewIdentity(), objectType, query, ownSourceId)
                        : undefined;
                return observeRows({
                    objectType,
                    query,
                    changes: access(PubSub.subscribe(visibleEvents)).pipe(
                        Effect.map((subscription) => {
                            const events = Stream.fromSubscription(subscription);
                            return settings?.evidence
                                ? events
                                : events.pipe(Stream.filter((commit) => commit.previous !== commit.revision));
                        })
                    ),
                    read: (body) => access(tables.read(body)),
                    snapshot: (tx, scan, initial) =>
                        Effect.gen(function* () {
                            const v = views.get(objectType);
                            if (!v)
                                return yield* new OntologyStorageError({
                                    operation: "replica.observe",
                                    reason: new ConfigurationError({ message: "Unknown object type." }),
                                });
                            const revision = yield* visibleRevision(tx);
                            const restored =
                                cache && initial ? yield* cache.restore(tx, v, revision) : undefined;
                            return { revision, rows: restored ?? (yield* loadVisible(tx, v, scan)) };
                        }),
                }).pipe(
                    Stream.tap((batch) => (cache ? access(cache.advance(batch)) : Effect.void)),
                    Stream.map((batch) => ({ ...batch, rows: publicRows(objectType, batch.rows) }))
                );
            }),
        subscribe: (document, policy, resume) =>
            traceDelivery(
                Effect.gen(function* () {
                    const { subsets } = yield* compileSubscription(options.ir, document, options.context);
                    const selection = { subsets, actionIds: [] };
                    for (const subset of selection.subsets) yield* service.demand(subset);
                    yield* syncSelection(selection.subsets);
                    return yield* committedDeliveries.open({
                        policy: { retentionMs: options.clients?.deliveryRetentionMs, ...policy },
                        resume,
                        // Not the definition: a stream outlives a reopen under a new one, which
                        // invalidates only the changed types' delivered rows.
                        binding: JSON.stringify([ownSourceId]),
                        identity: selectionIdentity(selection),
                        changes: service.subscribeChanges,
                        capture: (tx, emit) =>
                            boundary(captureSelection(tx, { generation: 1, selection }, emit, false)),
                    });
                })
            ),
        subscribeClient: (session, requested, policy, resume) =>
            traceDelivery(
                Effect.gen(function* () {
                    const clientId = session.client.clientId;
                    // Register before any other setup: an update arriving meanwhile
                    // is applied once setup finishes rather than lost.
                    let ready = false;
                    let queued = earlyClientViews.get(clientId);
                    earlyClientViews.delete(clientId);
                    let update: ((view: PlannedView) => Effect.Effect<void, BackendError>) | undefined;
                    const live = {
                        update: (view: PlannedView) =>
                            ready && update
                                ? update(view)
                                : Effect.sync(() => {
                                      if (!queued || view.generation > queued.generation) queued = view;
                                  }),
                    };
                    yield* Effect.acquireRelease(
                        Effect.sync(() => liveClientViews.set(clientId, live)),
                        () =>
                            Effect.sync(() => {
                                if (liveClientViews.get(clientId) === live) liveClientViews.delete(clientId);
                            })
                    );
                    const selected = yield* planView(requested);
                    yield* access(tables.transaction((tx) => clients.select(tx, session, selected)));
                    // The selected stream owns upstream demand too: no parallel
                    // lease RPC can silently lose interest while delivery stays open.
                    // Each subset holds its own lease, so a view update keeps the
                    // subsets it still selects and releases only the ones it drops.
                    const subscription = yield* Effect.scope;
                    const leases = new Map<string, Scope.Closeable>();
                    const hold = Effect.fnUntraced(function* (subset: CompiledSubset) {
                        const key = subsetKey(subset);
                        if (leases.has(key)) return;
                        const lease = yield* Scope.fork(subscription);
                        yield* service.demand(subset).pipe(Scope.provide(lease));
                        leases.set(key, lease);
                    });
                    for (const subset of selected.selection.subsets) yield* hold(subset);
                    let current = selected;
                    const viewChanged = yield* Queue.sliding<void>(1);
                    // A subset whose load failed for good goes to the client with its coverage
                    // (see captureSelection): deliver again rather than end the stream, so the
                    // client's other subsets keep syncing.
                    const reportRefused =
                        (subsets: readonly CompiledSubset[]) =>
                        (error: BackendError): Effect.Effect<void, BackendError> =>
                            subsets.some((subset) => {
                                const demand = demands.get(subsetKey(subset));
                                return (
                                    demand?.loadFailure?.revision === demand?.revision &&
                                    demand?.loadFailure?.error.retryable === false
                                );
                            })
                                ? Queue.offer(viewChanged, undefined).pipe(Effect.asVoid)
                                : Effect.fail(error);
                    // Serialize updates: each one acquires before it releases.
                    const updating = yield* Semaphore.make(1);
                    // The first new lease can wait behind a capture's storage transaction.
                    // Let that capture see the replacement before it publishes the old view.
                    let acquiring: PlannedView | undefined;
                    update = (view: PlannedView) =>
                        updating.withPermits(1)(
                            Effect.gen(function* () {
                                if (view.generation <= current.generation) return;
                                acquiring = view;
                                const added = view.selection.subsets.filter(
                                    (subset) => !leases.has(subsetKey(subset))
                                );
                                for (const subset of added) yield* hold(subset);
                                // Captures read the view inside their own transaction, so a
                                // capture never selects an older generation than the client's.
                                current = view;
                                yield* access(tables.transaction((tx) => clients.select(tx, session, view)));
                                const kept = new Set(view.selection.subsets.map(subsetKey));
                                for (const [key, lease] of leases)
                                    if (!kept.has(key)) {
                                        leases.delete(key);
                                        yield* Scope.close(lease, Exit.void);
                                    }
                                // Give the worker's queued watch updates a turn after the lease
                                // changes, before synchronous coverage reads can delay sending.
                                // The existing watch barrier still protects fresh loads.
                                // A zero-duration Effect sleep only yields within the scheduler.
                                if (
                                    tables.withAsyncPageRead &&
                                    added.some((subset) => {
                                        const ready = demands.get(subsetKey(subset))?.watchReady;
                                        return ready && !Deferred.isDoneUnsafe(ready);
                                    })
                                )
                                    yield* Effect.sleep(1);
                                // Start loading the added subsets before announcing the view: a load
                                // first proves coverage in a small read, which would otherwise queue
                                // behind the delivery's capture of the rows already here.
                                yield* syncSelection(added).pipe(
                                    Effect.catch(reportRefused(added)),
                                    Effect.catch(() => Effect.void),
                                    Effect.forkIn(subscription, { startImmediately: true })
                                );
                                yield* Queue.offer(viewChanged, undefined);
                            }).pipe(
                                Effect.ensuring(
                                    Effect.sync(() => {
                                        acquiring = undefined;
                                    })
                                )
                            )
                        );
                    ready = true;
                    if (queued && queued.generation > current.generation) yield* update(queued);
                    // Publish existing base/optimistic/action state immediately. Data
                    // refresh may be gated behind a submitting action; acceptance
                    // must remain deliverable while that action is still in flight.
                    const delivery = yield* speculativeDeliveries.open({
                        policy: { retentionMs: options.clients?.deliveryRetentionMs, ...policy },
                        resume,
                        binding: JSON.stringify([ownSourceId, session.client.clientId]),
                        identity: selectionIdentity(selected),
                        rowSelection: JSON.stringify(
                            [...new Set(selected.selection.subsets.map(subsetKey))].sort()
                        ),
                        changes: Effect.map(access(PubSub.subscribe(clientChanges)), (changes) =>
                            Stream.merge(
                                Stream.merge(Stream.fromSubscription(changes), Stream.fromQueue(viewChanged)),
                                Stream.fromPubSub(refusedLoads)
                            )
                        ),
                        retrySuperseded: (generation) =>
                            generation < (acquiring ?? current).generation
                                ? updating.withPermits(1)(Effect.void)
                                : undefined,
                        renew: (tx) => boundary(clients.select(tx, session, current)).pipe(Effect.asVoid),
                        capture: (tx, emit, checkpoint) =>
                            boundary(
                                Effect.gen(function* () {
                                    const view = current;
                                    yield* clients.select(tx, session, view);
                                    const meta = yield* captureSelection(tx, view, emit, true, checkpoint);
                                    return {
                                        ...meta,
                                        client: yield* clients.deliver(tx, session, meta.revision),
                                    };
                                })
                            ),
                    });
                    return {
                        ...delivery,
                        frames: delivery.frames.pipe(
                            Stream.mergeEffect(
                                syncSelection(selected.selection.subsets).pipe(
                                    Effect.catch(reportRefused(selected.selection.subsets))
                                )
                            )
                        ),
                    };
                })
            ),
        updateClientView: (session, requested) =>
            Effect.flatMap(planView(requested), (view) => {
                const clientId = session.client.clientId;
                const live = liveClientViews.get(clientId);
                if (live) return live.update(view);
                // Its subscription may still be on the way. If it never arrives, the client
                // sees its stream end and subscribes again with its current view anyway.
                const early = earlyClientViews.get(clientId);
                if (!early || view.generation > early.generation) {
                    earlyClientViews.delete(clientId);
                    earlyClientViews.set(clientId, view);
                    if (earlyClientViews.size > 1_024)
                        earlyClientViews.delete(earlyClientViews.keys().next().value!);
                }
                return Effect.void;
            }),
        updateParentView: (source, session) =>
            Effect.gen(function* () {
                if (!source.updateView || !session) return undefined;
                const selected = yield* requestedView();
                yield* source.updateView(session, clientView(selected));
                deliveryProgress.subscribed = {
                    generation: selected.generation,
                    at: yield* Clock.currentTimeMillis,
                };
                yield* diagnostics.changed;
                return selected.generation;
            }),
        parentDeliveryGeneration: requestedView().pipe(Effect.map((selected) => selected.generation)),
        openParentDelivery: (backend = adapter) =>
            Effect.gen(function* () {
                const source = bindParent(backend);
                yield* awaitAuthentication;
                const selected = clientView(yield* requestedView());
                const current = yield* access(tables.read(position));
                if (current.deliveryMembershipVersion !== 1 || current.deliveryResident === false)
                    yield* receiver.forget;
                const resume = yield* receiver.resume;
                const refresh = resume && !source && current.deliveryRefresh;
                if (refresh) yield* receiver.discardPartial;
                const session = source ? yield* sessionFor(source) : undefined;
                const subscription = yield* backend.liveQuery!(selected.query, {
                    delivery: {
                        resume: refresh ? { ...resume!, refresh: true } : resume,
                        client: session && { session, generation: selected.generation },
                    },
                });
                parentDeliveryFloor = source?.updateView ? selected.generation : undefined;
                deliveryProgress.subscriptions++;
                deliveryProgress.subscribed = {
                    generation: selected.generation,
                    at: yield* Clock.currentTimeMillis,
                };
                yield* diagnostics.changed;
                return {
                    generation: selected.generation,
                    session,
                    subscription,
                };
            }),
        resetParentDelivery: receiver.forget,
        receiveDelivery: Effect.fn("Replica.receiveDelivery")(function* (frame, generation) {
            if (parentSession && frame.end) yield* requestedView();
            // A committed frame may include an edit whose reply was lost. A
            // speculative parent settles its own action IDs in the frame, but
            // a committed source must wait for local reconciliation. Subscribe
            // before checking and never hold the gate while waiting for a retry.
            const receive =
                parentSession || !frame.end
                    ? receiver.receive(frame)
                    : Effect.scoped(
                          Effect.gen(function* () {
                              const changes = yield* PubSub.subscribe(events);
                              const install = gate.withPermit(
                                  Effect.gen(function* () {
                                      const requested = yield* requestedView();
                                      if (generation !== undefined && requested.generation !== generation)
                                          return yield* fault(
                                              "ViewReplaced",
                                              "Delivery selection was superseded."
                                          );
                                      if (requested.unsettled) return;
                                      return { result: yield* receiver.receive(frame) };
                                  })
                              );
                              for (;;) {
                                  const done = yield* install;
                                  if (done) return done.result;
                                  yield* PubSub.take(changes);
                              }
                          })
                      );
            const result = yield* receive.pipe(Effect.provideService(deliveryGeneration, generation));
            if (result && !result.duplicate && frame.end)
                deliveryProgress.lastFrame = {
                    sequence: result.position.sequence,
                    kind: frame.kind,
                    generation,
                    coverage: result.metadata.coverage
                        .filter((entry) => entry.complete)
                        .map((entry) => entry.subset.objectType),
                    receivedAt: yield* Clock.currentTimeMillis,
                };
            if (result && !result.duplicate) {
                for (const demand of demands.values())
                    if (
                        result.metadata.coverage.some(
                            (entry) =>
                                entry.complete &&
                                (subsetKey({
                                    ...demand.subset,
                                    query: retentionQuery(demand.subset.query),
                                }) === subsetKey(entry.subset) ||
                                    (entry.subset.objectType === demand.subset.objectType &&
                                        isWholeCollection(entry.subset.query)))
                        )
                    )
                        demand.installed = demand.revision;
                yield* notify;
                yield* wake;
            }
            return result;
        }),
        dehydrate: (subset) =>
            access(
                tables.read((tx) =>
                    Effect.gen(function* () {
                        if (parentSession) return;
                        const proof = yield* coverageFor(tx, subset);
                        const journal = journalFor(subset.objectType);
                        if (
                            !proof?.complete ||
                            proof.invalidated ||
                            proof.revalidate ||
                            (journal && proof.barrierCursor !== undefined)
                        )
                            return;
                        const cursor = journal ? (yield* position(tx)).cursor : undefined;
                        if (journal && (cursor === undefined || proof.snapshotCursor === undefined)) return;
                        const rows = publicRows(
                            subset.objectType,
                            yield* reader(tx, true).loadSubset(subset.objectType, subset.query)
                        );
                        return encodeHydration({
                            binding: binding(),
                            subset,
                            snapshot: { complete: true, rows, cursor },
                        });
                    })
                )
            ),
        snapshotSubset: (subset, confirmed = true) =>
            access(
                tables.read((tx) =>
                    Effect.gen(function* () {
                        const proof = yield* coverageFor(tx, subset);
                        return {
                            rows: publicRows(
                                subset.objectType,
                                yield* reader(tx, confirmed).loadSubset(subset.objectType, subset.query)
                            ),
                            complete: proof?.complete === true && !proof.invalidated,
                            cursor: (yield* position(tx)).cursor,
                        };
                    })
                )
            ),
        ir: options.ir,
        mode: parentSession ? "protocol" : "adapter",
        connectivity,
        connection,
        status: Effect.gen(function* () {
            const pending = yield* access(tables.read(pendingIn));
            const outbox: Record<string, number> = {};
            for (const entry of pending) outbox[entry.state] = (outbox[entry.state] ?? 0) + 1;
            return {
                sourceId: ownSourceId,
                upstreamId: sourceId,
                mode: parentSession ? ("protocol" as const) : ("adapter" as const),
                sync: syncPath,
                delivery: deliveryActive
                    ? {
                          requestedGeneration: yield* requestedView().pipe(
                              Effect.map((selected) => selected.generation)
                          ),
                          subscribedGeneration: deliveryProgress.subscribed?.generation,
                          subscribedAt: deliveryProgress.subscribed?.at,
                          subscriptions: deliveryProgress.subscriptions,
                          lastFrame: deliveryProgress.lastFrame,
                      }
                    : undefined,
                networkOnline: yield* network.online,
                authentication: connection?.state,
                definition: { hash: schemaHash },
                ...diagnostics.snapshot(),
                replicationError,
                watchError: changeWatchFailure && {
                    kind: changeWatchFailure.kind,
                    message: changeWatchFailure.message,
                    retryable: changeWatchFailure.retryable,
                },
                outbox,
                demands: [...demands.values()].map((demand) => ({
                    ...demand.subset,
                    ...demandCache.state(subsetKey(demand.subset)),
                    watchers: demand.watchers,
                    loadError: demand.loadFailure && {
                        kind: demand.loadFailure.error.kind,
                        message: demand.loadFailure.error.message,
                        retryable: demand.loadFailure.error.retryable,
                    },
                    watchError: demand.watchFailure && {
                        kind: demand.watchFailure.kind,
                        message: demand.watchFailure.message,
                        retryable: demand.watchFailure.retryable,
                    },
                    revision: demand.revision,
                    installed: demand.installed,
                    waitingFor:
                        demand.installed === demand.revision
                            ? undefined
                            : deliveryActive
                              ? ("delivery" as const)
                              : parentSession
                                ? ("parent" as const)
                                : ("load" as const),
                    coveredBy: demand.installed === demand.revision ? demand.coveredBy : undefined,
                    coverageProof: demand.installed === demand.revision ? demand.coverageProof : undefined,
                })),
            };
        }).pipe(Effect.withSpan("Replica.engineStatus")),
        cacheUsage: access(options.tables.read(usage.measure)).pipe(
            Effect.map((measured) => ({
                bytes: measured.bytes,
                byObjectType: [...views].map(([objectType, view]) => ({
                    objectType,
                    bytes: [view.base, ...(view.inherited ? [view.inherited] : []), view.overrides].reduce(
                        (total, table) => total + (measured.byTable[table.name] ?? 0),
                        0
                    ),
                })),
                maxBytes: objectCacheGc?.maxBytes,
                targetBytes: objectCacheGc?.targetBytes,
            })),
            Effect.withSpan("Replica.cacheUsage")
        ),
        statusChanges: Stream.unwrap(
            Effect.map(diagnostics.subscribe, (changes) => Stream.concat(Stream.succeed(undefined), changes))
        ),
        statuses: Stream.suspend(() => service.statusChanges).pipe(Stream.mapEffect(() => service.status)),
        sourceId: ownSourceId,
        ...readOutside(false),
        encryptedCache: {
            get: (value) =>
                access(
                    tables.read((tx) =>
                        Effect.gen(function* () {
                            const source = value.source;
                            if (
                                !source ||
                                !encryptedProperties.get(source.objectType)?.includes(source.property)
                            )
                                return;
                            const v = yield* view(source.objectType);
                            const row = yield* getBaseline(tx, v, source.primaryKey);
                            const current = row?.[source.property] as Encrypted | undefined;
                            return current?.ciphertext === value.ciphertext ? cachedCopy(current) : undefined;
                        })
                    )
                ),
            put: (value, local) =>
                access(
                    tables.transaction((tx) =>
                        Effect.gen(function* () {
                            const source = value.source;
                            if (
                                !source ||
                                !encryptedProperties.get(source.objectType)?.includes(source.property)
                            )
                                return;
                            const v = yield* view(source.objectType);
                            const row = yield* getBaseline(tx, v, source.primaryKey);
                            const current = row?.[source.property] as Encrypted | undefined;
                            // A late response cannot recreate an evicted row or cache against a newer value.
                            if (!row || current?.ciphertext !== value.ciphertext) return;
                            const cached = { ...row, [source.property]: withCachedCopy(current, local) };
                            if (v.inherited && (yield* tx.get(v.inherited, source.primaryKey)))
                                yield* tx.put(v.inherited, source.primaryKey, {
                                    deleted: false,
                                    value: cached,
                                });
                            else yield* tx.put(v.base, source.primaryKey, cached);
                        })
                    )
                ),
        },
        confirmed: readOutside(true),
        changes: Stream.fromPubSub(events),
        subscribeChanges: access(PubSub.subscribe(events)).pipe(Effect.map(Stream.fromSubscription)),
        pending: access(tables.read(pendingIn)),
        pendingActions: access(tables.read(pendingEntries)),
        parentState: access(tables.read(parentStateIn)),
        snapshotState: access(tables.read((tx) => snapshotStateIn(tx))),
        openClient: (resume) => access(options.tables.transaction((tx) => clients.open(tx, resume))),
        readClient: (session, requested, consistency) =>
            Effect.scoped(
                Effect.gen(function* () {
                    const view = requested && (yield* planView(requested));
                    if (view && consistency === "replica" && view.selection.subsets.length) {
                        // Reject expired sessions before acquiring upstream work. Revalidate inside
                        // capture as another request may have replaced this view while we waited.
                        yield* access(tables.transaction((tx) => clients.select(tx, session, view)));
                        for (const subset of view.selection.subsets) yield* service.demand(subset);
                        yield* syncForSnapshot(view.selection.subsets);
                    }
                    return yield* access(
                        options.tables.transaction((tx) =>
                            Effect.gen(function* () {
                                yield* clients.select(tx, session, view);
                                const state = yield* snapshotStateIn(tx, view);
                                const client = yield* clients.deliver(tx, session, state.revision);
                                const proofs =
                                    view &&
                                    (yield* Effect.forEach(view.selection.subsets, (subset) =>
                                        Effect.gen(function* () {
                                            const proof = yield* coverageFor(tx, subset);
                                            const cached = proof?.complete
                                                ? proof
                                                : yield* cachedCoverageFor(tx, subset);
                                            return {
                                                subset,
                                                complete: proof?.complete === true && !proof.invalidated,
                                                ...(cached ? { cached: true } : {}),
                                            };
                                        })
                                    ));
                                return { state, client, ...(proofs ? { coverage: proofs } : {}) };
                            })
                        )
                    );
                })
            ),
        submitClient: Effect.fn("Replica.submitClient")(function* (request: ClientSubmission) {
            yield* open;
            if (!request.invocation.id || request.invocation.attachmentUploads?.length)
                return yield* fault(
                    "InvalidRequest",
                    "Protocol submissions require an invocation ID and staged attachment handles."
                );
            const planned = request.view && (yield* planView(request.view));
            if (
                planned &&
                !inspectsAll(planned.selection) &&
                !planned.selection.actionIds.includes(request.invocation.id)
            )
                return yield* fault("InvalidRequest", "The submission view must include its action outcome.");
            const fingerprint = Table.make<unknown>({ name: "submission-identity" }).encode({
                invocation: request.invocation,
                optimistic: request.optimistic,
            });
            yield* access(
                tables.transaction((tx) =>
                    Effect.gen(function* () {
                        yield* clients.select(tx, request.session, planned);
                        return yield* clients.admit(tx, request.session, request.sequence, fingerprint, () =>
                            Effect.gen(function* () {
                                if (request.stagedAttachments?.length) {
                                    const declared = new Set(attachmentIds(request.invocation));
                                    if (request.stagedAttachments.some((id) => !declared.has(id)))
                                        return yield* fault(
                                            "InvalidRequest",
                                            "Staged attachments must belong to the submitted action."
                                        );
                                    if (!options.blobs)
                                        return yield* fault(
                                            "NotImplemented",
                                            "Attachment storage is unavailable."
                                        );
                                    yield* options.blobs
                                        .in(tx)
                                        .requireBytes(request.stagedAttachments)
                                        .pipe(
                                            Effect.mapError(
                                                (cause) =>
                                                    new BackendError({
                                                        operation: "replica.submit.attachments",
                                                        kind:
                                                            cause instanceof BlobStorageError &&
                                                            cause.kind === "NotFound"
                                                                ? "NotFound"
                                                                : "Unavailable",
                                                        retryable: true,
                                                        actionOutcome: "not-committed",
                                                        message:
                                                            "Required staged attachments must be transferred before acceptance.",
                                                        cause,
                                                    })
                                            )
                                        );
                                }
                                return yield* enqueueIn(tx, request.invocation, {
                                    optimistic: request.optimistic,
                                });
                            })
                        );
                    })
                )
            );
            yield* notify;
            yield* wake;
        }),
        acknowledgeDelivery: (position, speculative = true) =>
            (speculative ? speculativeDeliveries : committedDeliveries).acknowledge(position),
        acknowledgeClient: (session, revision, through, viewGeneration) =>
            access(
                options.tables.transaction((tx) =>
                    clients.acknowledge(tx, session, revision, through, viewGeneration)
                )
            ).pipe(Effect.asVoid),
        collectClientGarbage: access(options.tables.transaction((tx) => clients.expire(tx))).pipe(
            Effect.map((ids) => ids.length)
        ),
        refreshParent: Effect.fn("Replica.refreshParent")(function* (source: BoundParent) {
            if (!(yield* canSync)) return;
            const session = yield* sessionFor(source);
            const read = Effect.fnUntraced(function* (lease: ClientSession) {
                return yield* source.read(
                    lease,
                    clientView(yield* requestedView()),
                    options.live === false ? "replica" : "local"
                );
            });
            const response = yield* read(session).pipe(
                Effect.catch((error) => {
                    if (error.kind !== "SessionExpired" && error.kind !== "SessionReplaced")
                        return Effect.fail(error);
                    parentLease = undefined;
                    return Effect.gen(function* () {
                        const renewed = yield* sessionFor(source);
                        return yield* read(renewed);
                    });
                })
            );
            yield* adoptClientState(source, response);
        }),
        receiveParentState: Effect.fn("Replica.receiveParentState")(function* (
            snapshot: ReplicaStateSnapshot,
            requestedActionIds?: readonly string[],
            proofs?: ClientState["coverage"]
        ) {
            yield* open;
            if (!parentSession)
                return yield* fault("NotImplemented", "This Replica uses the backend adapter interface.");
            if (snapshot.sourceId !== sourceId)
                return yield* fault("SourceMismatch", "Parent source changed; reset explicitly.");
            if (!sameDefinitionContract(snapshot.definition))
                return yield* fault(
                    "SchemaMismatch",
                    "Parent definition changed; migrate or reset explicitly."
                );
            if (!Number.isSafeInteger(snapshot.revision) || snapshot.revision < 1)
                return yield* fault("InvalidResponse", "Invalid parent revision.");
            if (
                snapshot.view &&
                (!Number.isSafeInteger(snapshot.view.generation) || snapshot.view.generation < 1)
            )
                return yield* fault("InvalidResponse", "Invalid parent view generation.");
            const digest = yield* snapshotDigest(snapshot);
            const fresh = yield* boundary(
                tables.transaction((tx) =>
                    Effect.gen(function* () {
                        const head = yield* tx.get(imported, "head");
                        if (
                            (snapshot.view?.generation ?? 0) < (head?.view?.generation ?? 0) ||
                            (head && snapshot.revision < head.revision)
                        )
                            return false;
                        if (
                            head &&
                            snapshot.revision === head.revision &&
                            (snapshot.view?.generation ?? 0) === (head.view?.generation ?? 0) &&
                            head.digest &&
                            head.digest !== digest
                        )
                            return yield* fault("Conflict", "Parent reused a revision for different state.");
                        for (const result of snapshot.completed) {
                            const local = yield* tx.get(outbox, result.invocation.id);
                            if (!local || !result.receipt) continue;
                            if (
                                result.receipt.operationId !== local.invocation.id ||
                                (result.requestIdentity !== local.requestIdentity &&
                                    result.requestIdentity !==
                                        Table.make<ActionRequest>({ name: "invocation" }).encode(
                                            local.invocation
                                        ))
                            )
                                return yield* fault(
                                    "Conflict",
                                    "Parent result differs from the local action."
                                );
                            yield* tx.put(outbox, result.invocation.id, {
                                ...local,
                                receipt: result.receipt,
                                state: "acknowledged",
                            });
                        }
                        return true;
                    })
                )
            );
            if (!fresh) return;

            const installCoverage = (tx: Transaction) =>
                Effect.gen(function* () {
                    let changed = false;
                    for (const proof of proofs ?? []) {
                        const matched = [
                            proof.subset,
                            ...[...demands.values()]
                                .filter(
                                    (demand) =>
                                        subsetKey({
                                            ...demand.subset,
                                            query: retentionQuery(demand.subset.query),
                                        }) === subsetKey(proof.subset)
                                )
                                .map((demand) => demand.subset),
                        ];
                        for (const subset of matched) {
                            const key = subsetKey(subset);
                            const previous = yield* tx.get(coverage, key);
                            const complete = proof.complete || proof.cached === true;
                            const invalidated = !proof.complete;
                            if (
                                previous?.complete !== complete ||
                                Boolean(previous?.invalidated) !== invalidated
                            )
                                changed = true;
                            yield* tx.put(coverage, key, {
                                subset,
                                complete,
                                invalidated,
                                updatedAt: yield* Clock.currentTimeMillis,
                            });
                        }
                    }
                    return changed;
                });
            const changed = yield* boundary(
                tables.transaction((tx) =>
                    Effect.gen(function* () {
                        const prior = yield* tx.get(imported, "head");
                        const priorView = prior?.view?.generation ?? 0;
                        const nextView = snapshot.view?.generation ?? 0;
                        if (nextView < priorView) return false;
                        if (prior && snapshot.revision < prior.revision) return false;
                        if (prior && nextView === priorView && snapshot.revision === prior.revision) {
                            const previousDigest =
                                prior.digest ?? (yield* snapshotDigest((yield* parentStateIn(tx))!));
                            if (previousDigest !== digest)
                                return yield* fault(
                                    "Conflict",
                                    "Parent reused a revision for different state."
                                );
                            if (prior.resident !== false) {
                                if (!prior.digest) yield* tx.put(imported, "head", { ...prior, digest });
                                return yield* installCoverage(tx);
                            }
                        }
                        const objectTypes = new Set(snapshot.objects.map((object) => object.objectType));
                        if (objectTypes.size !== views.size || snapshot.objects.length !== views.size)
                            return yield* fault(
                                "InvalidResponse",
                                "The proof requires a complete snapshot of all modeled types."
                            );
                        for (const object of snapshot.objects) {
                            const v = yield* view(object.objectType);
                            const primaryKey = definitions.get(object.objectType)!.primaryKey;
                            const inherited = v.inherited!;
                            const preserved = new Map<Key, ObjectValue>();
                            const properties = encryptedProperties.get(object.objectType)!;
                            const preservedOverrides = new Map<Key, ObjectValue>();
                            if (properties.length) {
                                for (const row of object.base)
                                    preserved.set(
                                        row.key,
                                        preserveCachedCopies(
                                            yield* tx.get(v.base, row.key),
                                            row.value,
                                            properties
                                        )
                                    );
                                for (const row of object.overrides)
                                    if (!row.value.deleted)
                                        preservedOverrides.set(
                                            row.key,
                                            preserveCachedCopies(
                                                yield* getBaseline(tx, v, row.key),
                                                row.value.value,
                                                properties
                                            )
                                        );
                            }
                            yield* clearRowBlobs(tx, object.objectType, "base");
                            yield* tx.clear(v.base);
                            yield* tx.clear(inherited);
                            for (const row of object.base) {
                                if (row.value[primaryKey] !== row.key)
                                    return yield* fault(
                                        "InvalidResponse",
                                        "Parent base key does not match its row."
                                    );
                                yield* tx.put(v.base, row.key, preserved.get(row.key) ?? row.value);
                                yield* touch(tx, object.objectType, row.key);
                            }
                            for (const row of object.overrides) {
                                yield* touch(tx, object.objectType, row.key);
                                if (!row.value.deleted) {
                                    if (row.value.value[primaryKey] !== row.key)
                                        return yield* fault(
                                            "InvalidResponse",
                                            "Parent projection key does not match its row."
                                        );
                                }
                                yield* tx.put(
                                    inherited,
                                    row.key,
                                    row.value.deleted
                                        ? row.value
                                        : {
                                              deleted: false,
                                              value: preservedOverrides.get(row.key) ?? row.value.value,
                                          }
                                );
                            }
                        }
                        for (const object of snapshot.objects) {
                            const v = views.get(object.objectType)!;
                            for (const key of new Set(
                                [...object.base, ...object.overrides].map((row) => row.key)
                            ))
                                yield* retainRowBlobs(
                                    tx,
                                    object.objectType,
                                    key,
                                    yield* tx.get(v.base, key),
                                    "base",
                                    yield* getBaseline(tx, v, key)
                                );
                        }
                        yield* settleParentActions(
                            tx,
                            snapshot.pending,
                            snapshot.completed,
                            requestedActionIds
                        );
                        yield* tx.clear(importedPending);
                        yield* tx.clear(importedCompleted);
                        for (const entry of snapshot.pending)
                            yield* tx.put(importedPending, entry.invocation.id, entry);
                        for (const entry of snapshot.completed)
                            yield* tx.put(importedCompleted, entry.invocation.id, entry);
                        yield* tx.put(imported, "head", {
                            sourceId: snapshot.sourceId,
                            revision: snapshot.revision,
                            ...(snapshot.definition === signature ? {} : { definition: snapshot.definition }),
                            digest,
                            resident: true,
                            ...(snapshot.view ? { view: snapshot.view } : {}),
                        });
                        yield* tx.clear(coverage);
                        yield* installCoverage(tx);
                        yield* rebase(tx);
                        return true;
                    })
                )
            );
            if (changed) {
                yield* notify;
                yield* wakeOutbox;
            }
        }),
        syncParent: (source) =>
            (deliveryActive ? Effect.void : service.refreshParent(source)).pipe(
                Effect.andThen(service.forwardParentActions(source))
            ),
        forwardParentActions: Effect.fn("Replica.forwardParentActions", { root: true })(
            function* (source: BoundParent) {
                yield* open;
                if (!(yield* canSync)) return;
                yield* Effect.annotateCurrentSpan("stage", "open-parent-session");
                if (replicationError?.recovery === "stop")
                    return yield* fault(replicationError.kind, replicationError.message);
                const initialSession = yield* sessionFor(source);
                const first = (yield* access(tables.read(pendingIn))).find(
                    (entry) => entry.state !== "acknowledged"
                );
                if (
                    first?.nextAttemptAt !== undefined &&
                    first.nextAttemptAt > (yield* Clock.currentTimeMillis)
                )
                    return;
                // A lost reply/restart can leave a submission already accepted by the
                // parent. Recover that evidence before retrying; new writes need no prefetch.
                if (
                    first?.submission &&
                    (first.state === "sending" ||
                        first.failureOutcome === "unknown" ||
                        initialSession.acceptedThrough >= first.submission.sequence)
                )
                    yield* service.refreshParent(source);
                const session = yield* sessionFor(source);
                for (;;) {
                    if (!(yield* canSync)) return;
                    yield* Effect.annotateCurrentSpan("stage", "claim-action");
                    const entry = yield* access(
                        tables.transaction((tx) =>
                            Effect.gen(function* () {
                                const head = (yield* pendingIn(tx)).find(
                                    (entry) => entry.state !== "acknowledged"
                                );
                                if (!head || (head.state !== "queued" && head.state !== "sending")) return;
                                if (
                                    head.nextAttemptAt !== undefined &&
                                    head.nextAttemptAt > (yield* Clock.currentTimeMillis)
                                )
                                    return;
                                let claimed: PendingAction = {
                                    ...head,
                                    state: "sending",
                                    attempts: head.attempts + 1,
                                    failure: undefined,
                                    failureOutcome: head.failureOutcome === "unknown" ? "unknown" : undefined,
                                };
                                if (!head.submission) {
                                    const state = yield* position(tx);
                                    const sequence = (state.parentSubmissionSequence ?? 0) + 1;
                                    if (!Number.isSafeInteger(sequence))
                                        return yield* fault(
                                            "Internal",
                                            "Client submission sequence exhausted."
                                        );
                                    claimed = {
                                        ...claimed,
                                        submission: { clientId: session.client.clientId, sequence },
                                    };
                                    yield* tx.put(positions.progress, progressKey, {
                                        ...state,
                                        parentSubmissionSequence: sequence,
                                    });
                                } else if (head.submission.clientId !== session.client.clientId)
                                    return yield* fault(
                                        "Conflict",
                                        "Unresolved action belongs to another parent client; reconcile it before resubmission."
                                    );
                                yield* tx.put(outbox, head.invocation.id, claimed);
                                return claimed;
                            })
                        )
                    );
                    if (!entry) return;
                    yield* Effect.annotateCurrentSpan({
                        operationId: entry.invocation.id,
                        stage: "parent-acceptance",
                    });
                    yield* notify;
                    const result = yield* Effect.result(
                        Effect.gen(function* () {
                            const submission: ClientSubmission = {
                                session: yield* sessionFor(source),
                                sequence: entry.submission!.sequence,
                                invocation: entry.invocation,
                                optimistic: entry.optimistic,
                                view: clientView(yield* requestedView()),
                            };
                            yield* requests.dispatch(Effect.suspend(() => source.submit(submission)));
                        })
                    );
                    if (result._tag === "Failure") {
                        yield* access(
                            tables.transaction((tx) =>
                                Effect.gen(function* () {
                                    const current = yield* tx.get(outbox, entry.invocation.id);
                                    // A concurrent state import may already have handed this off.
                                    if (!current) return;
                                    yield* recordFailure(
                                        tx,
                                        current,
                                        result.failure,
                                        source.supportsIdempotency
                                    );
                                    yield* rebase(tx);
                                })
                            )
                        );
                        yield* notify;
                        return yield* result.failure;
                    }
                    // A read failure after acceptance is a synchronization failure.
                    // Never turn it into a failed submission or replay the action.
                    yield* access(
                        tables.transaction((tx) =>
                            Effect.gen(function* () {
                                const current = yield* tx.get(outbox, entry.invocation.id);
                                if (current && !current.includedInBase)
                                    yield* tx.put(outbox, entry.invocation.id, {
                                        ...current,
                                        state: "acknowledged",
                                    });
                            })
                        )
                    );
                    yield* notify;
                    if (!deliveryActive) {
                        yield* service.refreshParent(source);
                        if (
                            (yield* service.pending).some(
                                (item) => item.invocation.id === entry.invocation.id
                            )
                        )
                            return yield* fault(
                                "Unavailable",
                                "Parent acceptance is not yet present in the received state."
                            );
                    }
                }
            },
            (work) => gate.withPermits(1)(diagnostics.sync(work))
        ),
        receipt: (id) =>
            access(
                tables.read((tx) =>
                    Effect.gen(function* () {
                        return (
                            (yield* tx.get(completed, id))?.receipt ??
                            (yield* tx.get(importedCompleted, id))?.receipt
                        );
                    })
                )
            ),
        actionStatus: (id) =>
            access(
                tables.read((tx) =>
                    Effect.gen(function* () {
                        const parent = yield* tx.get(imported, "head");
                        const upstream = yield* tx.get(importedPending, id);
                        const upstreamResult = yield* tx.get(importedCompleted, id);
                        const result = yield* tx.get(completed, id);
                        const terminal = result ?? upstreamResult;
                        const local = yield* tx.get(outbox, id);
                        const owned = local && !local.includedInBase;
                        const first =
                            owned && local.state === "queued" ? yield* firstBlockedIn(tx) : undefined;
                        const pending = owned
                            ? pendingForView(local, first)
                            : (upstream ?? (local && publicAction(local)));
                        const blocker =
                            typeof pending?.blockedBy === "string"
                                ? (first ?? (yield* tx.get(importedPending, pending.blockedBy)))
                                : undefined;
                        return {
                            pending,
                            blockedBy: blocker
                                ? {
                                      id: blocker.invocation.id,
                                      name: blocker.invocation.name,
                                      failure: blocker.failure,
                                  }
                                : undefined,
                            receipt: result?.receipt ?? upstreamResult?.receipt,
                            error: terminal?.failure
                                ? new BackendError({
                                      operation: "action.wait",
                                      kind: terminal.failure,
                                      message: terminal.failureMessage ?? "Action was discarded.",
                                      retryable: terminal.failureRetryable ?? false,
                                      actionOutcome: terminal.failureOutcome,
                                      issues: terminal.failureIssues,
                                  })
                                : undefined,
                            parentAcceptance:
                                // A successful Accept response is durable evidence even
                                // before the parent's selected state includes the action.
                                (parentSession && local?.state === "acknowledged") ||
                                (parent && (upstream || upstreamResult || local?.includedInBase))
                                    ? { sourceId: parent?.sourceId ?? sourceId }
                                    : undefined,
                        };
                    })
                )
            ),
        awaitAction: (id, settings) =>
            Effect.scoped(
                Effect.gen(function* () {
                    yield* service.retainActions([id]);
                    const interest = yield* waiting.watch(id);
                    for (;;) {
                        // Snapshot the signal before reading. A commit between the
                        // read and the wait will already have completed this signal.
                        const signal = interest.signal;
                        const status = yield* service.actionStatus(id);
                        yield* Effect.annotateCurrentSpan({
                            state: status.pending?.state,
                            receipt: Boolean(status.receipt),
                            errorKind: status.error?.kind,
                            parentAccepted: Boolean(status.parentAcceptance),
                        });
                        if (status.receipt?.outcome === "committed") return status.receipt;
                        if (
                            settings?.until === "accepted" &&
                            (status.parentAcceptance ||
                                status.pending?.receipt ||
                                (!parentSession && status.pending))
                        )
                            return status.pending?.receipt;
                        if (status.error) return yield* status.error;
                        const entry = status.pending;
                        if (!entry) return yield* fault("NotFound", "Action is no longer retained.");
                        if (entry.state === "blocked")
                            return yield* new BackendError({
                                operation: "action.wait",
                                kind: entry.failure ?? "Internal",
                                message:
                                    entry.failureMessage ??
                                    (entry.retryRequiresAcknowledgement === true
                                        ? "Remote outcome is unknown; reconcile or explicitly acknowledge a retry."
                                        : "Action is blocked; resolve its cause and retry or remove it."),
                                retryable: entry.failureRetryable ?? false,
                                actionOutcome: entry.failureOutcome,
                                issues: entry.failureIssues,
                            });
                        if (entry.blockedBy) {
                            const blocker = status.blockedBy;
                            const earlier = blocker
                                ? `action ${blocker.name} (${blocker.id})`
                                : "an earlier action";
                            return yield* new BackendError({
                                operation: "action.wait",
                                kind: "Conflict",
                                message: `This action remains queued until ${earlier} is retried, reconciled or removed.`,
                                retryable: false,
                                blockedBy: blocker,
                            });
                        }
                        yield* Deferred.await(signal);
                    }
                })
            ).pipe(
                Effect.withSpan("Replica.awaitAction", {
                    attributes: {
                        activity: "subscription",
                        operationId: id,
                        until: settings?.until ?? "confirmed",
                    },
                })
            ),
        reconcile: (id, receipt) =>
            access(
                tables.transaction((tx) =>
                    Effect.gen(function* () {
                        const entry = yield* tx.get(outbox, id);
                        if (!entry) return yield* fault("NotFound", "Action is no longer pending.");
                        if (entry.includedInBase || entry.state === "sending" || receipt.operationId !== id)
                            return yield* fault("Conflict", "Receipt does not match a recoverable action.");
                        yield* tx.put(outbox, id, {
                            ...entry,
                            receipt,
                            state: "acknowledged",
                            failure: undefined,
                            failureMessage: undefined,
                            nextAttemptAt: undefined,
                        });
                    })
                )
            ).pipe(
                Effect.tap(() => notify),
                Effect.tap(() => wakeOutbox)
            ),
        wake,
        readCovered: Effect.fn("Replica.readCovered")(function* (subset: CompiledSubset) {
            // As for gate-free admission: journal-backed sources pull before they serve, and
            // delivery and protocol children have their own readiness.
            if (journalFor(subset.objectType) || parentSession || deliveryActive) return undefined;
            if (replicationError?.recovery === "stop") return undefined;
            yield* view(subset.objectType);
            yield* Effect.try({
                try: () => evaluateQuery([], subset.query ?? {}),
                catch: (cause) => fault("InvalidRequest", "Invalid subset query.", cause),
            });
            const now = yield* currentTime;
            return yield* access(
                tables.read((tx) =>
                    Effect.gen(function* () {
                        const proof = yield* coverageProofIn(
                            tx,
                            adapter,
                            now,
                            subset,
                            yield* tx.query(coverage, {
                                where: usableCoverageFor(subset.objectType),
                            })
                        );
                        if (!proof || proof.stale) return undefined;
                        return publicRows(
                            subset.objectType,
                            yield* reader(tx, true).loadSubset(subset.objectType, subset.query)
                        );
                    })
                )
            );
        }),
        syncSubset: (subset, settings) =>
            settings?.resultType === "cached"
                ? access(tables.read((tx) => cachedCoverageFor(tx, subset))).pipe(
                      Effect.flatMap((cached) => (cached ? Effect.void : syncSelection([subset], "cached")))
                  )
                : syncSelection([subset]),
        syncOnce: syncOnce.pipe(Effect.andThen(waitForDelivery(undefined))),
        enqueue: Effect.fn("Replica.enqueue", { root: true })(function* (
            invocation: ActionRequest,
            settings?: { optimistic?: boolean }
        ) {
            yield* open;
            if (!invocation.id) return yield* fault("InvalidRequest", "An invocation ID is required.");
            if (invocation.attachmentUploads?.length)
                return yield* fault(
                    "NotImplemented",
                    "Persist attachment handles in the outbox; stage bytes through the blob service before dispatch."
                );
            const entry = yield* access(tables.transaction((tx) => enqueueIn(tx, invocation, settings)));
            yield* notify;
            yield* wakeOutbox;
            return entry;
        }),
        acknowledgeParentRemoval: (id) =>
            access(
                tables.transaction((tx) =>
                    Effect.gen(function* () {
                        if ((yield* tx.get(outbox, id))?.includedInBase) yield* deletePending(tx, id);
                    })
                )
            ).pipe(Effect.tap(() => notify)),
        remove: (id) =>
            Effect.suspend(() =>
                access(
                    tables.transaction((tx) =>
                        Effect.gen(function* () {
                            const entry = yield* tx.get(outbox, id);
                            if (
                                entry &&
                                (entry.includedInBase ||
                                    entry.state === "sending" ||
                                    entry.state === "acknowledged")
                            )
                                return yield* fault(
                                    "Conflict",
                                    "An action that is being sent or awaiting confirmation cannot be removed."
                                );
                            if (!entry) return false;
                            yield* deletePending(tx, id);
                            yield* rebase(tx);
                            return entry.failureOutcome === "unknown";
                        })
                    )
                )
            ).pipe(
                // The removed action may still have committed, so reread what it could have changed.
                Effect.tap((unresolved) => (unresolved ? revalidateAfterUnknownOutcome : Effect.void)),
                Effect.tap(() => notify),
                Effect.tap(() => wake),
                Effect.asVoid
            ),
        edit: (id, invocation) =>
            Effect.suspend(() =>
                access(
                    tables.transaction((tx) =>
                        Effect.gen(function* () {
                            const entry = yield* tx.get(outbox, id);
                            if (
                                !entry ||
                                entry.includedInBase ||
                                (entry.attempts > 0 && entry.failureOutcome !== "not-committed") ||
                                invocation.id !== id ||
                                entry.state === "sending" ||
                                entry.state === "acknowledged" ||
                                entry.retryRequiresAcknowledgement === true
                            )
                                return yield* fault(
                                    "Conflict",
                                    "Only queued actions or actions rejected without committing can be edited."
                                );
                            if (options.blobs)
                                yield* options.blobs
                                    .in(tx)
                                    .retain(blobOwner(id), [
                                        ...attachmentIds(entry.invocation),
                                        ...attachmentIds(invocation),
                                    ]);
                            yield* tx.put(outbox, id, {
                                ...entry,
                                incompatibleRevision: undefined,
                                invocation: { ...invocation, replay: entry.invocation.replay },
                                requestIdentity: Table.make<ActionRequest>({
                                    name: "identity",
                                }).encode(invocation),
                                state: "queued",
                                failure: undefined,
                                failureMessage: undefined,
                                failureIssues: undefined,
                                // Editing requires a known-uncommitted request; the new
                                // payload has not been dispatched. Keep that evidence even
                                // though attempts includes earlier rejected payloads.
                                failureOutcome: "not-committed",
                                failureRetryable: undefined,
                                retryRequiresAcknowledgement: false,
                                nextAttemptAt: undefined,
                                retryFromAttempt: entry.attempts,
                            });
                            if (hasSubmissions) yield* tx.delete(submissions, id);
                            yield* rebase(tx);
                            if (options.customActions?.has(invocation.name))
                                yield* rememberCustom(tx, (yield* tx.get(outbox, id))!);
                        })
                    )
                )
            ).pipe(
                Effect.tap(() => notify),
                Effect.tap(() => wakeOutbox)
            ),
        retry: (id) =>
            Effect.suspend(() =>
                access(
                    tables.transaction((tx) =>
                        Effect.gen(function* () {
                            const entry = yield* tx.get(outbox, id);
                            if (!entry) return;
                            if (entry.includedInBase || entry.receipt || entry.state === "acknowledged")
                                return;
                            if (entry.incompatibleRevision)
                                return yield* fault(
                                    "SchemaMismatch",
                                    "Review and edit the old request before retrying."
                                );
                            if (entry.state === "sending")
                                return yield* fault("Conflict", "An action is currently being dispatched.");
                            yield* tx.put(outbox, id, {
                                ...entry,
                                state: "queued",
                                retryFromAttempt: entry.attempts,
                                nextAttemptAt: undefined,
                                failure: undefined,
                                failureMessage: undefined,
                                failureIssues: undefined,
                                failureRetryable: undefined,
                                retryRequiresAcknowledgement: false,
                            });
                            yield* rebase(tx);
                        })
                    )
                )
            ).pipe(
                Effect.tap(() => notify),
                Effect.tap(() => wakeOutbox)
            ),
        markDemandedStale: Effect.suspend(() => {
            if (parentSession || fullJournal) return Effect.void;
            const types = new Set(
                [...demands.values()]
                    .map((demand) => demand.subset.objectType)
                    .filter((type) => !journalFor(type))
            );
            // Unlike a poll tick, an explicit request fences loads already in flight.
            if (serveStale) return access(markRevalidate(types, true));
            // Fence snapshots already in flight, as a watch invalidation does.
            for (const type of types) coverageGenerations.set(type, Symbol());
            return access(
                tables.transaction((tx) =>
                    Effect.gen(function* () {
                        for (const row of yield* tx.query(coverage))
                            if (types.has(row.value.subset.objectType) && !row.value.invalidated)
                                yield* tx.put(coverage, row.key, { ...row.value, invalidated: true });
                    })
                )
            );
        }).pipe(Effect.withSpan("Replica.markDemandedStale")),
        invalidate: (objectTypes) =>
            access(
                tables.transaction((tx) =>
                    Effect.gen(function* () {
                        for (const row of yield* tx.query(coverage))
                            if (!objectTypes || objectTypes.includes(row.value.subset.objectType))
                                yield* tx.delete(coverage, row.key);
                        for (const demand of demands.values())
                            if (!objectTypes || objectTypes.includes(demand.subset.objectType))
                                demand.revision++;
                    })
                )
            ).pipe(Effect.andThen(wakeState)),
        demand: Effect.fnUntraced(function* (subset, limits, observe) {
            const key = yield* Effect.try({
                try: () => subsetKey(subset),
                catch: (cause) => fault("InvalidRequest", "Invalid subset query.", cause),
            });
            yield* Effect.addFinalizer(() => diagnostics.changed);
            if (limits)
                yield* Effect.acquireRelease(
                    Effect.sync(() => {
                        const request = { limits };
                        let readers = readBounds.get(key);
                        if (!readers) readBounds.set(key, (readers = new Set()));
                        readers.add(request);
                        return request;
                    }),
                    (request) =>
                        Effect.sync(() => {
                            const readers = readBounds.get(key);
                            readers?.delete(request);
                            if (!readers?.size) readBounds.delete(key);
                        })
                );
            yield* demandCache.acquire(key);
            // Report the canonical request actually leased. This coalesces
            // omitted options and IN lists with a different order exactly as
            // status does, without handing out a mutable engine-owned scan.
            if (observe)
                yield* Effect.acquireRelease(
                    Effect.sync(() => observe(demandCodec.decode(key))),
                    (stop) => Effect.sync(stop)
                );
            yield* diagnostics.changed;
        }),
        retainLocal: (objectType, query) =>
            Effect.gen(function* () {
                const subset = { objectType, query };
                const key = yield* Effect.try({
                    try: () => {
                        evaluateQuery([], query ?? {});
                        return subsetKey(subset);
                    },
                    catch: (cause) => fault("InvalidRequest", "Invalid local query.", cause),
                });
                yield* retain(objectType, "reader", `reader:${key}`, subset);
            }),
        retainActions: (ids) =>
            Effect.acquireRelease(
                Effect.gen(function* () {
                    yield* open;
                    if (ids)
                        yield* Schema.decodeUnknownEffect(Schema.Array(Schema.NonEmptyString))(ids).pipe(
                            Effect.mapError((cause) =>
                                fault("InvalidRequest", "Invalid action inspection IDs.", cause)
                            )
                        );
                    const key = crypto.randomUUID();
                    actionInterests.set(key, ids ? [...new Set(ids)] : undefined);
                    yield* localNotify;
                    return key;
                }),
                (key) =>
                    Effect.sync(() => {
                        actionInterests.delete(key);
                    }).pipe(Effect.andThen(localNotify))
            ).pipe(Effect.asVoid),
        pin: (objectType, key, pinned) =>
            access(
                Effect.flatMap(view(objectType), () =>
                    pinned
                        ? tables.put(pins, identity(objectType, key), { objectType, key })
                        : tables.delete(pins, identity(objectType, key))
                )
            ).pipe(Effect.tap(() => localNotify)),
        ensureIndex: (objectType, index) =>
            access(Effect.flatMap(view(objectType), (v) => tables.ensureIndex(v.base, index))),
        collectGarbage: Effect.fn("Replica.collectGarbage")(function* (settings?: ObjectCacheSweepOptions) {
            const limit = settings?.maxCandidates ?? 100;
            const max = objectCacheGc?.maxBytes;
            const before = max === undefined ? 0 : yield* access(options.tables.read(usage.total));
            const target =
                objectCacheGc?.targetBytes ?? (max === undefined ? undefined : Math.floor(max * 0.8));
            const pressure =
                max !== undefined &&
                (before > max || Boolean((yield* access(tables.get(sweep, "position")))?.reclaiming));
            if (pressure && (yield* demandCache.evictIdle()) > 0)
                yield* Queue.offer(cachePressure, undefined);
            const age = pressure ? 0 : (settings?.minUnusedAgeMs ?? DEFAULT_MIN_UNUSED_AGE_MS);
            if (
                !Number.isSafeInteger(limit) ||
                limit < 1 ||
                limit > 10000 ||
                !Number.isFinite(age) ||
                age < 0
            )
                return yield* fault("InvalidRequest", "Invalid GC bounds.");
            const now = yield* Clock.currentTimeMillis;
            const removed = yield* access(
                tables.transaction((tx) =>
                    Effect.gen(function* () {
                        // Client demand is owned here through RPC scopes/session leases.
                        // Acquisition and collection share the metadata transaction.
                        // Released demand past the idle window can no longer be held again.
                        for (const root of yield* tx.query(roots))
                            if (
                                root.value.releasedAt !== undefined &&
                                root.value.releasedAt <= now - idleRetentionMs
                            )
                                yield* tx.delete(roots, root.key);
                        const cursor = (yield* tx.get(sweep, "position"))?.after;
                        const candidates = yield* tx.query(retention, {
                            where: lte(field("accessedAt"), now - age),
                            orderBy: [{ field: field("accessedAt") }],
                            limit,
                            after: cursor,
                        });
                        const pending = new Set([
                            ...(yield* pendingIn(tx)).map((entry) => entry.invocation.id),
                            ...(yield* acceptedIn(tx)).map((row) => row.value.invocation.id),
                        ]);
                        const markers = Effect.fnUntraced(function* (objectType: string) {
                            const v = views.get(objectType)!;
                            const queries: Query[] = [];
                            for (const root of yield* tx.query(roots, {
                                where: eq(field("objectType"), objectType),
                            })) {
                                // Released demand no longer protects its rows.
                                if (root.value.releasedAt !== undefined) continue;
                                queries.push(root.value.query ?? {});
                            }
                            for (const root of yield* tx.query(actionQueries, {
                                where: eq(field("subset", "objectType"), objectType),
                            })) {
                                if (pending.has(root.value.action))
                                    queries.push(root.value.subset.query ?? {});
                            }
                            const unique = new Map(
                                queries.map((query) => [subsetKey({ objectType, query }), query])
                            );
                            return yield* Effect.forEach(unique.values(), (query) => markQuery(tx, v, query));
                        });
                        const rootCache = new Map<string, Effect.Success<ReturnType<typeof markers>>>();
                        let count = 0;
                        let remaining = pressure ? yield* usage.total(tx) : 0;
                        for (const row of candidates) {
                            if (pressure && remaining <= target!) break;
                            const record = row.value;
                            const v = views.get(record.objectType)!;
                            const confirmed = yield* tx.get(v.base, record.key);
                            const baseline = yield* getBaseline(tx, v, record.key);
                            const inherited = v.inherited
                                ? yield* tx.get(v.inherited, record.key)
                                : undefined;
                            const value = confirmed ?? baseline;
                            if (!value && !inherited) {
                                yield* tx.delete(retention, row.key);
                                continue;
                            }
                            let marked = rootCache.get(record.objectType);
                            if (!marked) {
                                marked = yield* markers(record.objectType);
                                rootCache.set(record.objectType, marked);
                            }
                            const visible = yield* getVisible(tx, v, record.key);
                            const rooted =
                                value !== undefined &&
                                marked.some((mark) =>
                                    mark(
                                        { key: record.key, value },
                                        visible === undefined
                                            ? undefined
                                            : { key: record.key, value: visible },
                                        baseline === undefined
                                            ? undefined
                                            : { key: record.key, value: baseline }
                                    )
                                );
                            const actionProtected = (yield* tx.query(actionRows, {
                                where: eq(field("identity"), identity(record.objectType, record.key)),
                            })).some((root) => pending.has(root.value.action));
                            if (
                                rooted ||
                                actionProtected ||
                                (yield* tx.get(pins, identity(record.objectType, record.key))) ||
                                record.accessedAt > now - age
                            )
                                continue;
                            yield* retainRowBlobs(tx, record.objectType, record.key, undefined, "base");
                            if (confirmed !== undefined)
                                remaining -= usage.size(v.base as Table<unknown>, confirmed);
                            if (inherited !== undefined && v.inherited)
                                remaining -= usage.size(v.inherited as Table<unknown>, inherited);
                            yield* tx.delete(v.base, record.key);
                            if (v.inherited) yield* tx.delete(v.inherited, record.key);
                            if (
                                (yield* tx.get(
                                    deliveryRows,
                                    deliveryKey({
                                        kind: "base",
                                        objectType: record.objectType,
                                        key: record.key,
                                    })
                                )) ||
                                (v.inherited &&
                                    (yield* tx.get(
                                        deliveryRows,
                                        deliveryKey({
                                            kind: "override",
                                            objectType: record.objectType,
                                            key: record.key,
                                        })
                                    )))
                            ) {
                                const current = yield* position(tx);
                                yield* tx.put(positions.progress, progressKey, {
                                    ...current,
                                    deliveryResident: false,
                                    parentViewIdentity: undefined,
                                });
                            }
                            const head = yield* tx.get(imported, "head");
                            if (head) yield* tx.put(imported, "head", { ...head, resident: false });
                            yield* tx.delete(retention, row.key);
                            for (const cached of yield* tx.query(coverage, {
                                where: eq(field("subset", "objectType"), record.objectType),
                            }))
                                if (
                                    cached.value.rowKeys?.includes(record.key) ||
                                    (value !== undefined &&
                                        affectsCoverage(
                                            { key: record.key, value },
                                            cached.value.subset.query
                                        ))
                                )
                                    yield* tx.delete(coverage, cached.key);
                            count++;
                        }
                        const last = candidates.at(-1);
                        yield* tx.put(sweep, "position", {
                            reclaiming: pressure && remaining > target!,
                            after:
                                candidates.length < limit || !last
                                    ? undefined
                                    : { values: [last.value.accessedAt], key: last.key },
                        });
                        return count;
                    })
                )
            );
            if (removed) yield* notify;
            return removed;
        }),
    };
    // A restarted delivery-fed replica resumes with the view it had. The previous run's demand is
    // held idle, as a released subset is, so its first delivery does not report rows the app is
    // about to ask for again as gone, and send them once more. Demand nobody claims back expires
    // after `idleRetentionMs`, and the view shrinks then. A subset that no longer fits the
    // definition is skipped.
    if (deliveryActive)
        for (const subset of previousDemand)
            yield* Effect.scoped(service.demand(subset)).pipe(Effect.catch(() => Effect.void));
    if (deliveryActive) yield* connectReplicaDelivery(service, adapter, { authentication });
    if (options.startSync !== false && !parentSession) {
        const dataPollIntervalMs = options.pollIntervalMs ?? 5000;
        if (!Number.isFinite(dataPollIntervalMs) || dataPollIntervalMs < 100)
            return yield* fault("InvalidConfiguration", "Sync poll interval must be at least 100 ms.");
        yield* Effect.forkScoped(
            Effect.forever(
                Effect.gen(function* () {
                    yield* runStateSync(undefined, true).pipe(Effect.catch(() => Effect.void));
                    const now = yield* Clock.currentTimeMillis;
                    const delay =
                        syncRetry && syncRetry.at > now && replicationError?.recovery !== "stop"
                            ? Math.min(dataPollIntervalMs, Math.max(1, syncRetry.at - now))
                            : dataPollIntervalMs;
                    yield* options.pollIntervalMs !== undefined || (syncRetry && syncRetry.at > now)
                        ? Effect.raceFirst(Queue.take(queue), Effect.sleep(delay))
                        : Queue.take(queue);
                })
            )
        );
        yield* Effect.forkScoped(
            Effect.forever(
                Effect.gen(function* () {
                    yield* Queue.clear(outboxWake);
                    const result = yield* Effect.result(
                        Effect.annotateCurrentSpan("stage", "waiting-for-publication-gate").pipe(
                            Effect.andThen(
                                detachedLoads
                                    ? Effect.annotateCurrentSpan("stage", "processing").pipe(
                                          Effect.andThen(drainInTurns())
                                      )
                                    : gate.withPermit(
                                          Effect.annotateCurrentSpan("stage", "processing").pipe(
                                              Effect.andThen(drainOutbox())
                                          )
                                      )
                            ),
                            Effect.withSpan("Replica.outboxWork", { root: true })
                        )
                    );
                    if (result._tag === "Failure")
                        yield* Effect.logWarning("Outbox processing failed", {
                            kind: result.failure.kind,
                            retryable: result.failure.retryable,
                        });
                    const first = nextDispatch(yield* boundary(tables.read(pendingIn)));
                    if (!first || first.state === "blocked" || !(yield* canSync)) {
                        return yield* Queue.take(outboxWake);
                    }
                    const now = yield* Clock.currentTimeMillis;
                    const retryAt =
                        first.nextAttemptAt !== undefined && first.nextAttemptAt > now
                            ? first.nextAttemptAt
                            : result._tag === "Failure" && result.failure.retryable
                              ? syncRetry?.error === result.failure
                                  ? syncRetry.at
                                  : now + Math.max(confirmationRetryDelayMs, result.failure.retryAfterMs ?? 0)
                              : result._tag === "Success" &&
                                  result.success &&
                                  "confirmationPending" in result.success
                                ? now + confirmationRetryDelayMs
                                : undefined;
                    if (retryAt === undefined) return yield* Queue.take(outboxWake);
                    if (first.receipt && first.nextAttemptAt !== retryAt)
                        yield* boundary(
                            tables.transaction((tx) =>
                                Effect.gen(function* () {
                                    const current = yield* tx.get(outbox, first.invocation.id);
                                    if (
                                        current?.receipt &&
                                        JSON.stringify(current.receipt) === JSON.stringify(first.receipt)
                                    )
                                        yield* tx.put(outbox, first.invocation.id, {
                                            ...current,
                                            nextAttemptAt: retryAt,
                                        });
                                })
                            )
                        );
                    const delay = Math.max(1, retryAt - now);
                    yield* Effect.raceFirst(Queue.take(outboxWake), Effect.sleep(delay));
                })
            )
        );
        if (!deliveryActive && commitFeed?.watch)
            yield* Effect.forkScoped(
                superviseWatch({
                    acquire: () => commitFeed.watch!,
                    canRun: canSync,
                    authentication,
                    onValue: () => wakeState,
                    onError: service.reportWatchFailure,
                }).pipe(
                    whileOnline(connectivity),
                    Effect.withSpan("Replica.watchChanges", {
                        root: true,
                        attributes: { activity: "subscription" },
                    })
                )
            );
    }
    // Enforce the stale-while-revalidate bound for readers that check only
    // `invalidated` (delivery capture, hasCoverage): coverage still due at the
    // bound becomes invalid, even when its revalidation keeps failing.
    if (serveStale && Number.isFinite(maxStaleAge))
        yield* Effect.forkScoped(
            Effect.forever(
                Effect.gen(function* () {
                    const now = yield* currentTime;
                    const swept = yield* boundary(
                        tables.transaction((tx) =>
                            Effect.gen(function* () {
                                let next: number | undefined;
                                const expired: string[] = [];
                                for (const row of yield* tx.query(coverage)) {
                                    if (!row.value.revalidate || row.value.invalidated) continue;
                                    const expiry = row.value.updatedAt + maxStaleAge;
                                    if (expiry > now) next = Math.min(next ?? expiry, expiry);
                                    else {
                                        yield* tx.put(coverage, row.key, { ...row.value, invalidated: true });
                                        expired.push(String(row.key));
                                    }
                                }
                                return { next, expired };
                            })
                        )
                    );
                    // A demand served stale through an expired confirmation is no longer proven.
                    // Its refresh may be unable to install for now (an unsettled action fences
                    // installs), and until one does it must not go on reporting that proof.
                    const expiredKeys = new Set(swept.expired);
                    for (const [key, demand] of demands)
                        if (
                            demand.installed === demand.revision &&
                            demand.coverageProof?.stale === true &&
                            expiredKeys.has(demand.coveredBy ? subsetKey(demand.coveredBy) : key)
                        ) {
                            demand.installed = 0;
                            demand.coveredBy = undefined;
                            demand.coverageProof = undefined;
                        }
                    if (swept.expired.length) yield* notify;
                    yield* swept.next === undefined
                        ? Queue.take(staleWake)
                        : Effect.raceFirst(Queue.take(staleWake), Effect.sleep(swept.next - now));
                }).pipe(
                    Effect.catch((error) =>
                        Effect.logWarning("Replica stale coverage sweep failed", { kind: error.kind }).pipe(
                            Effect.andThen(Effect.sleep(stateRetryDelayMs))
                        )
                    ),
                    Effect.withSpan("Replica.expireStaleCoverage")
                )
            )
        );
    if (options.startSync !== false && rewriting)
        yield* Effect.forkScoped(
            Effect.gen(function* () {
                while (rewriting) {
                    yield* Effect.yieldNow;
                    yield* rewritePage.pipe(
                        Effect.catch((error) =>
                            Effect.logWarning("Replica row rewrite interrupted", { kind: error.kind }).pipe(
                                Effect.andThen(Effect.sleep(maintenanceIntervalMs))
                            )
                        )
                    );
                }
            })
        );
    if (options.startSync !== false)
        yield* Effect.forkScoped(
            Effect.forever(
                maintain().pipe(
                    Effect.catch((error) =>
                        Effect.logWarning("Replica maintenance failed", { kind: error.kind })
                    ),
                    Effect.andThen(Effect.sleep(maintenanceIntervalMs))
                )
            )
        );
    yield* Stream.runForEach(network.changes, () => localNotify.pipe(Effect.andThen(wake))).pipe(
        Effect.forkScoped
    );
    let initialConnectionState = true;
    if (connection)
        yield* Stream.runForEach(connection.changes, (state) =>
            Effect.gen(function* () {
                const activated =
                    !initialConnectionState &&
                    state.status === "active" &&
                    connection.state.status === "active";
                initialConnectionState = false;
                if (activated) {
                    authenticationGeneration++;
                    for (const demand of demands.values())
                        if (demand.loadFailure?.error.kind === "Unauthenticated") {
                            demand.loadFailure = undefined;
                            demand.revision++;
                        }
                }
                if (activated && replicationError?.kind === "Unauthenticated") {
                    syncRetry = undefined;
                    yield* service.reportReplicationFailure(undefined);
                }
                yield* localNotify;
                yield* wake;
            })
        ).pipe(Effect.forkScoped);
    if (options.startSync !== false && objectCacheGc) {
        const collect = service.collectGarbage(objectCacheGc).pipe(Effect.asVoid);
        yield* Effect.forkScoped(
            Effect.forever(
                Effect.raceFirst(Effect.sleep(objectCacheGc.sweepIntervalMs), Queue.take(cachePressure)).pipe(
                    Effect.andThen(collect),
                    Effect.catch((error) => Effect.logWarning("Replica GC pass failed", { kind: error.kind }))
                )
            )
        );
    }
    // Run before interrupting workers or releasing tables on a successful open.
    // The earlier guard also covers a partially failed acquisition.
    yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
            closed = true;
        })
    );
    return service;
});
