import { Context, Schema } from "effect";
import { ObjectSubsetSchema } from "./subsetSchema.js";
import type { AttachmentTypeDef } from "@party-stack/ontology-spec";
import type { ObjectSubset } from "@party-stack/ontology-spec/query/ir";
import type { attachment, Encrypted } from "@party-stack/ontology-spec/values";
import type { Cursor, Key, Row } from "@party-stack/ontology-storage";
import type { ByteInput, ByteRange } from "@party-stack/ontology-storage/blobs";
import type { Scope, Effect, Stream } from "effect";

export {
    ConnectionStateSchema,
    type ConnectionState,
    type ConnectionStatus,
    type ConnectionMonitor,
    type ConnectionLifecycle,
} from "./connection.js";
export {
    schemaValidationIssues,
    BackendError,
    BackendErrorKindSchema,
    backendErrorStatus,
    ValidationIssueSchema,
    ValidationReportSchema,
    unauthenticated,
    isUnauthenticatedError,
    classifyBackendFailure,
    projectBackendError,
    projectValidationIssue,
    isUnknownActionOutcome,
} from "./errors.js";
export type {
    BackendErrorKind,
    ReplicationErrorKind,
    ReplicationError,
    ErrorProjection,
    ErrorProjectionContext,
    ValidationReport,
    ValidationIssue,
    UnauthenticatedError,
    ApplyActionError,
    ValidateActionError,
    LoadSubsetError,
} from "./errors.js";
import { BackendError } from "./errors.js";
export {
    makeOntologyBackend,
    type ObjectRead,
    queryHandler,
    watchObjects,
    objectRead,
    structuralQueryKey,
    type QueryAdapter,
    liveQueryHandler,
    type BackendLiveQuery,
    type OpenDelivery,
    type RetainQuery,
    type MaintainQuery,
    type LiveQueryBatch,
    type LiveQueryChange,
    type BackendQuery,
    type DocumentQuery,
    type Scan,
    type QuerySupport,
} from "./query.js";

export { changePageOntology, queryChangePage, queryChanges } from "./changePage.js";
import type { ReadLimits } from "./readLimits.js";
export {
    defaultReadLimits,
    intersectReadLimits,
    requestedRows,
    namedRows,
    readBudget,
    readLimitExceeded,
    resolveReadLimits,
} from "./readLimits.js";
export type { ReadLimits } from "./readLimits.js";

export interface BackendSnapshot {
    /** Region represented by these rows, including any window already applied.
     * Omitted means the requested subset. A broader unwindowed region lets the
     * engine finish filtering/ordering/windowing and optionally cache extra objects.
     * Rows may include residual candidates outside this region; consumers discard
     * them before installing its objects or recording complete coverage.
     */
    readonly fulfilledSubset?: ObjectSubset;
    readonly rows: readonly Row<Record<string, unknown>>[];
    /** Complete for fulfilledSubset (or the request when omitted), including its window. */
    readonly complete: boolean;
    /** Rows fetched from the provider, before adapter-side filtering/windowing.
     * Diagnostic only; omitted when the adapter cannot report it. Not a DB scan count.
     */
    readonly fetchedRows?: number;
    /** Diagnostic provider filter, not a query-capability or coverage contract. */
    readonly pushdown?: SourceQueryPlan;
    /** Position coordinated with this snapshot, when the backend exposes a durable change stream. */
    readonly cursor?: string;
    /**
     * Set when a windowed request was answered from a looser filter than its own, which the
     * source applies while the exact one cannot: the rows are that looser filter's first rows in
     * the request's order, read only as far as this row (by the request's order, then key). Every
     * row the request matches up to it is among them; none after it was read. Rows that do not
     * match are discarded by the consumer. `makeOntologyBackend` keeps asking from here, with
     * larger windows, until the request's window is full, so its callers never see it.
     */
    readonly scannedThrough?: Cursor;
}
export const SourceQueryPlanSchema = Schema.Struct({
    source: Schema.String,
    /** Paths into the request's portable where tree: AND/OR child indices, NOT child 0, [] for the root. */
    predicates: Schema.Array(
        Schema.Struct({
            path: Schema.Array(Schema.Int),
            execution: Schema.Literals(["source", "candidate", "adapter", "engine"]),
        })
    ),
    sorting: Schema.Literals(["source", "adapter", "engine", "none"]),
    pagination: Schema.Literals(["source", "adapter", "engine", "none"]),
    rechecksFilter: Schema.Boolean,
    /** Optional native syntax for raw inspection. Consumers must not parse it to infer execution. */
    native: Schema.optional(Schema.Struct({ language: Schema.String, text: Schema.String })),
});
export type SourceQueryPlan = Schema.Schema.Type<typeof SourceQueryPlanSchema>;
export type ObjectChange = import("@party-stack/ontology-storage").CapturedChange;
export interface BackendCommit {
    readonly cursor: string;
    readonly changes: readonly ObjectChange[];
    readonly operationId?: string;
}
export interface BackendChangePage {
    readonly commits: readonly BackendCommit[];
    readonly cursor: string;
    readonly hasMore: boolean;
}
export interface AttachmentUpload {
    readonly attachment: attachment;
    readonly blob: ByteInput;
    readonly target?: AttachmentTypeDef;
}
export interface ActionRequest {
    /** Stable across retries. The source must separately guarantee keyed idempotency. */
    readonly id: string;
    readonly name: string;
    readonly parameters: Record<string, unknown>;
    readonly attachmentUploads?: readonly AttachmentUpload[];
    /** Portable replay inputs, preserved across rebases, forwarding and authoritative execution. */
    readonly replay?: { readonly now: string; readonly seed: string };
    /** How long one attempt to send this action may take, in milliseconds, overriding the
     * outbox's `timeoutMs`. For actions known to take long, such as large uploads. */
    readonly timeoutMs?: number;
}
export interface ActionReceipt {
    /** The submitted ActionRequest.id, also supplied as the application's idempotencyKey. */
    readonly operationId: string;
    /** Provider commitment is recorded before local read-back/reconciliation. Parent acceptance is separate. */
    readonly outcome: "committed";
    /** Encoded authoritative return value, interpreted using the action returnType. Never a journal payload. */
    readonly result?: unknown;
    readonly cursor?: string;
    /** Optional upstream execution ID. Never substitutes for our stable retry identity. */
    readonly providerOperationId?: string;
    /** Read-back targets for a committed non-journal action. Missing keys
     * means the whole type; an empty list means no modeled object changes.
     * Omission conservatively refreshes every modeled type.
     * Targets are complete unless affectedComplete is explicitly false.
     */
    readonly affected?: readonly {
        readonly objectType: string;
        readonly keys?: readonly Key[];
    }[];
    /** False when these are known targets but automation may have changed other
     * modeled records. Confirmation must not use them as an exhaustive edit list.
     */
    readonly affectedComplete?: boolean;
    readonly attachmentIdMappings?: readonly { readonly localId: string; readonly remoteId: string }[];
}
const KeySchema = Schema.Union([Schema.String, Schema.Finite]);
export const ObjectChangeSchema = Schema.Union([
    Schema.Struct({
        kind: Schema.Literal("put"),
        objectType: Schema.String,
        key: KeySchema,
        value: Schema.Record(Schema.String, Schema.Unknown),
    }),
    Schema.Struct({ kind: Schema.Literal("delete"), objectType: Schema.String, key: KeySchema }),
]);
export const ActionReceiptSchema = Schema.Struct({
    operationId: Schema.String,
    outcome: Schema.Literal("committed"),
    result: Schema.optional(Schema.Unknown),
    cursor: Schema.optional(Schema.String),
    providerOperationId: Schema.optional(Schema.String),
    affected: Schema.optional(
        Schema.Array(
            Schema.Struct({ objectType: Schema.String, keys: Schema.optional(Schema.Array(KeySchema)) })
        )
    ),
    affectedComplete: Schema.optional(Schema.Boolean),
    attachmentIdMappings: Schema.optional(
        Schema.Array(Schema.Struct({ localId: Schema.String, remoteId: Schema.String }))
    ),
});
export const BackendCommitSchema = Schema.Struct({
    cursor: Schema.String,
    changes: Schema.Array(ObjectChangeSchema),
    operationId: Schema.optional(Schema.String),
});
export const BackendSnapshotSchema = Schema.Struct({
    fulfilledSubset: Schema.optional(ObjectSubsetSchema),
    fetchedRows: Schema.optional(Schema.Number),
    pushdown: Schema.optional(SourceQueryPlanSchema),
    rows: Schema.Array(
        Schema.Struct({ key: KeySchema, value: Schema.Record(Schema.String, Schema.Unknown) })
    ),
    complete: Schema.Boolean,
    cursor: Schema.optional(Schema.String),
    scannedThrough: Schema.optional(
        Schema.declare<Cursor>(
            (input): input is Cursor =>
                typeof input === "object" &&
                input !== null &&
                Array.isArray((input as Cursor).values) &&
                (typeof (input as Cursor).key === "string" || typeof (input as Cursor).key === "number")
        )
    ),
});
export const BackendChangePageSchema = Schema.Struct({
    commits: Schema.Array(BackendCommitSchema),
    cursor: Schema.String,
    hasMore: Schema.Boolean,
});

export interface BackendAttachments {
    /** Optional authoritative staging before a subsequent action references the handle. */
    readonly stage?: (
        value: attachment,
        bytes: ByteInput,
        options?: { readonly target?: AttachmentTypeDef }
    ) => Effect.Effect<attachment, BackendError>;
    /** Keep the caller Scope open through consumption; closing it cancels an unconsumed download too. */
    readonly read: (
        value: attachment,
        options?: ByteRange
    ) => Effect.Effect<ByteInput, BackendError, Scope.Scope>;
    readonly metadata: (
        value: attachment,
        options?: { readonly select?: readonly ("size" | "type" | "name" | "dimensions")[] }
    ) => Effect.Effect<
        {
            readonly size?: number;
            readonly type?: string;
            readonly name?: string;
            readonly dimensions?: { readonly width: number; readonly height: number };
        },
        BackendError
    >;
}
export {
    EncryptedValueSchema,
    DecryptedValueSchema,
    encryptedPropertyCodec,
    encryptedParameterCodec,
    protectEncryption,
    EncryptRequestSchema,
    makePropertyDecryption,
} from "./encrypted.js";
export type { DecryptedValue, EncryptRequest } from "./encrypted.js";

export interface BackendEncryptedValues {
    /** Seal a value for this principal and parameter before submitting or
     * queuing an action. A receipt never needs the original plaintext. */
    readonly encrypt?: (
        input: import("./encrypted.js").EncryptRequest
    ) => Effect.Effect<Encrypted, BackendError>;

    /** Explicit operation. Ordinary record loads return handles and never decrypt them. */
    readonly decrypt: (
        value: Encrypted<unknown>
    ) => Effect.Effect<import("./encrypted.js").DecryptedValue, BackendError>;
}
/** One object a watch reports, in the watched subset's object type.
 * - `put`: the object is now in the subset with this complete value.
 * - `exit`: the object left the subset. It may have changed or been deleted; the
 *   replica reads it back by primary key to tell which.
 * - `delete`: the object no longer exists anywhere.
 */
export type SubsetWatchChange =
    | { readonly kind: "put"; readonly key: Key; readonly value: Record<string, unknown> }
    | { readonly kind: "exit"; readonly key: Key }
    | { readonly kind: "delete"; readonly key: Key };
/** A reset requests repair after starting/restarting a watch; it does not
 * assert that data changed. Ordinary void hints always invalidate coverage.
 * `changes` describes exactly what changed, so the replica can apply it without
 * reloading the subset. Report only what is certain: a `put` must carry every
 * property; anything less precise must be an invalidation hint instead.
 */
export type SubsetWatchEvent = void | "reset" | { readonly changes: readonly SubsetWatchChange[] };

export type { SpeculativeReplication } from "./protocol.js";

/** A complete ordering guarantee from the authority. Actions with disjoint
 * keys can commit in either order, independently of the other's success.
 * Include reads, policy dependencies and indirect effects. Omit objectAccess
 * entirely when the full set of types is unknown. This is stronger than a
 * receipt's report of affected objects, which describes only writes. */
export interface ActionObjectAccess {
    readonly objectType: string;
    /** Parameter holding one primary key or a list of keys. Omit to cover
     * every object of this type, including keys that don't exist yet. */
    readonly parameter?: string;
}

/** Capabilities advertised by a bound action. A client must not infer the
 * safety of retrying one action from another, or from a parent session. */
export interface ActionCapability {
    readonly objectAccess?: readonly ActionObjectAccess[];
    readonly name: string;
    readonly supportsIdempotency: boolean;
    readonly validate: boolean;
    readonly resolveParameters: boolean;
}
export interface ActionBinding {
    readonly objectAccess?: readonly ActionObjectAccess[];
    readonly supportsIdempotency: boolean;
    readonly apply: (request: Omit<ActionRequest, "name">) => Effect.Effect<ActionReceipt, BackendError>;
    readonly validate?: (
        parameters: Record<string, unknown>,
        options?: { readonly knownParameters?: readonly string[] }
    ) => Effect.Effect<import("./errors.js").ValidationReport, BackendError>;
    readonly resolveParameters?: (
        parameters: Record<string, unknown>
    ) => Effect.Effect<Record<string, unknown>, BackendError>;
}
export const supportsActionRetry = (
    backend: Pick<OntologyBackendService, "actionCapabilities" | "supportsIdempotency">,
    name: string
) =>
    backend.actionCapabilities === undefined
        ? backend.supportsIdempotency
        : backend.actionCapabilities.some((action) => action.name === name && action.supportsIdempotency);

export { makeQueryCheck, type QueryCheck } from "./poll.js";
export { requestBudget, type RequestBudget } from "./requestBudget.js";
export interface OntologyBackendService {
    /** Concurrent finite requests across replicas of this binding. By
     * default each binding has six slots. A shared budget carries no data. */
    readonly requestBudget?: import("./requestBudget.js").RequestBudget;
    /** When present this is authoritative per action. An adapter replacing
     * applyAction must also replace any inherited capabilities. Use [] when
     * revoking the upstream retry guarantee for every action. */
    readonly actionCapabilities?: readonly ActionCapability[];
    /** A child uses this for synchronization and outbox handoff when available.
     * Ordinary query and action methods retain their committed semantics. */
    readonly speculative?: import("./protocol.js").SpeculativeReplication;
    readonly name: string;
    /** Stable identity for the source whose cursors and receipts this binding returns. */
    readonly sourceId: string;
    /** Durable keyed idempotency within the configured receipt-retention window:
     * repeated IDs return the recorded result, with
     * conflicting payloads rejected. The guarantee must survive source restart.
     * Merely receiving an ID, or an action being naturally idempotent, is insufficient.
     */
    readonly supportsIdempotency: boolean;
    /**
     * The networks this source is on, such as `"internet"`: its replica syncs while a device link
     * reaching one of them is available (the runtime's `networkLinks`). Omitted means the internet. A
     * source on the same device (in the same process, a worker or a message port) is on none, so
     * its replicas sync whatever the device's links report.
     */
    readonly networks?: readonly string[];
    /**
     * Limits on physical reads by this planner. In-process readers can narrow them.
     * Each side of an RPC plans its own reads independently.
     */
    readonly readLimits?: ReadLimits;
    /** Indexed bounded local maintenance; the backend owner schedules it. */
    readonly maintenance?: Effect.Effect<void, BackendError>;
    /** Local planner decision for one fragment. "unsupported" still allows
     * residual evaluation. The provider's query() remains the execution boundary. */
    readonly supports?: import("./query.js").QueryAdapter["supports"];
    /** Query IR produces a projection. An object selection asks the same planner
     * for complete keyed rows and the position observed with them. */
    readonly query: import("./query.js").BackendQuery;
    /** A native result stream can answer projections without retaining objects.
     * With a delivery request, atomically maintain a set of complete objects
     * and (for an authorized session) its selected prediction and action rows. */
    readonly liveQuery?: import("./query.js").BackendLiveQuery;
    /** A durable receiver can acknowledge a position after reconnecting.
     * Only these modes accept retained live queries. */
    readonly acknowledgeDelivery?: {
        readonly committed?: import("./delivery.js").DeliverySubscription["acknowledge"];
        readonly speculative?: import("./delivery.js").DeliverySubscription["acknowledge"];
    };
    /** Read-only defaults and edit prefills; never invokes the action. */
    readonly resolveActionParameters?: (
        name: string,
        parameters: Record<string, unknown>
    ) => Effect.Effect<Record<string, unknown>, BackendError>;
    /** Acquire a demand-scoped watch before reading its snapshot. Completion proves
     * registration and buffering are active, even before the returned stream is pulled.
     * The acquiring Scope owns registration and release. Undefined means polling.
     * Reconnect within the same stream must fail or emit reset/invalidation;
     * reacquisition establishes a new readiness boundary for a fresh read.
     * Must cover every change relevant to the requested subset; broader watches
     * may emit extra hints. It does not maintain broader fulfilledSubset coverage.
     */
    readonly watch?: (
        document: import("@party-stack/ontology-spec").QueryDocument
    ) => Effect.Effect<Stream.Stream<SubsetWatchEvent, BackendError>, BackendError, Scope.Scope> | undefined;
    /** Describe a cheap version observation covering the entire document or
     * decline it. Queries in one authorized dataset can return the same check.
     * A changed or unknown version asks the planner to repeat its read. */
    readonly check?: (
        document: import("@party-stack/ontology-spec").QueryDocument
    ) => import("./poll.js").QueryCheck | undefined;
    /** Recommended demand refresh defaults. Caller configuration wins; healthy
     * watches/journals keep coverage current independently of snapshot age. */
    readonly refresh?: (subset: ObjectSubset) =>
        | {
              readonly pollIntervalMs?: number | false;
              readonly maxCoverageAgeMs?: number;
          }
        | undefined;
    readonly validateAction?: (
        name: string,
        parameters: Record<string, unknown>,
        options?: { readonly knownParameters?: readonly string[] }
    ) => Effect.Effect<import("./errors.js").ValidationReport, BackendError>;
    readonly applyAction: (invocation: ActionRequest) => Effect.Effect<ActionReceipt, BackendError>;
    /** Run a function with normalized handles. Inline files and locally staged handles
     * supply byte sources in upload order. Read each once before returning. Calls
     * without uploads omit the third argument. */
    readonly executeFunction: (
        name: string,
        parameters: Record<string, unknown>,
        attachmentUploads?: readonly AttachmentUpload[]
    ) => Effect.Effect<unknown, BackendError>;
    /** A cold finite-lifetime invocation. Each item matches the stream's declared
     * element type. Stopping the consumer releases the invocation. */
    readonly streamFunction?: (
        name: string,
        parameters: Record<string, unknown>
    ) => Stream.Stream<unknown, BackendError>;
    readonly changes?: {
        /** A journal replays commits in order up to its retention bound. A projection catches up to
         * today's authorized state in one coalesced batch. Its opaque cursor
         * never names an upstream commit or proves action completion. */
        readonly mode: "journal" | "projection";
        /** A single ordered feed. Omission covers every type.
         * Scoped snapshots must carry a coordinated cursor for each covered type. */
        readonly objectTypes?: readonly string[];
        readonly pull: (options: {
            readonly cursor?: string;
            readonly limit?: number;
        }) => Effect.Effect<BackendChangePage, BackendError>;
        /** Acquire registered, buffered wake-up hints in the caller's Scope before
         * pulling durable changes. Stream consumption does not initiate registration.
         * Call pull to recover changes after reconnect or restart. */
        readonly watch?: Effect.Effect<Stream.Stream<void, BackendError>, BackendError, Scope.Scope>;
    };
    readonly attachments?: BackendAttachments;
    readonly encrypted?: BackendEncryptedValues;
}

/** Backend protocol independent of TanStack collections and client lifecycle management. */
export class OntologyBackend extends Context.Service<OntologyBackend, OntologyBackendService>()(
    "@party-stack/ontology-backend/OntologyBackend"
) {}
