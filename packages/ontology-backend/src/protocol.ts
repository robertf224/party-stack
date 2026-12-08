import { TypeDefSchema } from "@party-stack/ontology-spec/effect";
import { QuerySchema } from "@party-stack/ontology-storage";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect, Schema, SchemaGetter, SchemaIssue } from "effect";
import { ClientLeaseSchema, ClientSessionSchema } from "./clients.js";
import { ObjectSubsetSchema, ObjectSelectionSchema } from "./subset.js";
import { ActionReceiptSchema, BackendErrorKindSchema, ValidationIssueSchema } from "./index.js";
import type { ClientLease, ClientSession, ClientToken } from "./clients.js";
import type { ActionRequest, ActionReceipt, BackendError } from "./index.js";
import type { CompiledSubset } from "./subset.js";
import type { Row } from "@party-stack/ontology-storage";
import type { Override } from "@party-stack/ontology-storage/overlay";
import type { Scope, Stream } from "effect";

/** Logical action state shared by owned sources, intermediate replicas and clients. */
export interface PendingAction {
    readonly invocation: ActionRequest;
    readonly requestIdentity: string;
    readonly createdAt: number;
    readonly sequence: number;
    readonly state: "queued" | "sending" | "acknowledged" | "blocked";
    readonly optimistic: boolean;
    readonly attempts: number;
    /** Earlier action stopping this queue. A selected view carries true when it omits that action. */
    readonly blockedBy?: string | true;
    /** Total attempts at the last explicit retry; automatic retry budgets start here. */
    readonly retryFromAttempt?: number;
    readonly nextAttemptAt?: number;
    readonly failureMessage?: string;
    readonly failureIssues?: readonly import("./errors.js").ValidationIssue[];
    readonly completedAt?: number;
    /** The upstream cannot safely deduplicate another attempt; caller acknowledgment is required. */
    readonly retryRequiresAcknowledgement?: boolean;
    readonly failureOutcome?: "not-committed" | "unknown";
    readonly failureRetryable?: boolean;
    readonly receipt?: ActionReceipt;
    readonly failure?: BackendError["kind"];
    readonly submission?: { readonly clientId: string; readonly sequence: number };
    /** Whether the local prediction is reflected in visible state. `dropped` means it is
     * not reflected locally: its last replay failed (`predictionFailure` says why), or
     * the queue is stopped at a blocked action (this one or an earlier one).
     * `none` means it was never predicted here (confirmed visibility or a source prediction).
     * Absent on entries stored before this field existed; treat as `optimistic ? "applied" : "none"`. */
    readonly prediction?: "applied" | "dropped" | "none";
    readonly predictionFailure?: BackendError["kind"];
    readonly predictionMessage?: string;
}

/** Consistent logical state. Selected views limit membership, while authorization
 * and property/action projection remain the server's responsibility.
 */
export interface ReplicaStateSnapshot {
    readonly sourceId: string;
    readonly revision: number;
    readonly definition: string;
    readonly view?: { readonly generation: number };
    readonly objects: readonly {
        readonly objectType: string;
        readonly base: readonly Row<Record<string, unknown>>[];
        readonly overrides: readonly Row<Override<Record<string, unknown>>>[];
    }[];
    readonly pending: readonly PendingAction[];
    readonly completed: readonly PendingAction[];
}

/** Membership is evaluated against the source's composed visible state. Action
 * inspection is privileged and must be authorized independently of row access.
 */
export interface StateSelection {
    readonly subsets: readonly CompiledSubset[];
    readonly actionIds: readonly string[];
    /** Include the pending queue. Outcomes are selected by actionIds, including
     * pending actions already observed by the child, not the parent's full history. */
    readonly inspectActions?: boolean;
}
export interface ClientView {
    readonly generation: number;
    readonly selection: StateSelection;
}

export interface ClientState {
    readonly coverage?: readonly {
        readonly subset: CompiledSubset;
        readonly complete: boolean;
        /** Previously confirmed resident coverage; it may need background refresh. */
        readonly cached?: boolean;
    }[];
    readonly state: ReplicaStateSnapshot;
    readonly client: ClientLease;
}
export interface ClientSubmission {
    readonly session: ClientSession;
    readonly sequence: number;
    readonly invocation: ActionRequest;
    readonly optimistic: boolean;
    /** Newly staged child copies required before first acceptance; duplicates need no transfer. */
    readonly stagedAttachments?: readonly string[];
    readonly view?: ClientView;
}

/** A protocol source need not contain a Replica or an upstream outbox. Ordered
 * submission idempotency is scoped to a valid resumable client lease. A transport
 * must bind authorization and decode data before exposing this interface.
 */
export interface OntologySource {
    readonly sourceId: string;
    readonly outbox?: {
        readonly remove: (id: string) => Effect.Effect<void, BackendError>;
        readonly retry: (id: string) => Effect.Effect<void, BackendError>;
        readonly edit: (id: string, request: ActionRequest) => Effect.Effect<void, BackendError>;
    };
    readonly supportsIdempotency: boolean;
    readonly openClient: (resume?: ClientToken) => Effect.Effect<ClientLease, BackendError>;
    readonly read: (session: ClientSession, view?: ClientView) => Effect.Effect<ClientState, BackendError>;
    readonly subscribe?: (
        session: ClientSession,
        view: ClientView,
        policy?: import("./delivery.js").DeliveryPolicy,
        resume?: import("./delivery.js").DeliveryPosition
    ) => Effect.Effect<import("./delivery.js").DeliverySubscription, BackendError, Scope.Scope>;
    readonly acknowledgeDelivery?: (
        position: import("./delivery.js").DeliveryPosition
    ) => Effect.Effect<void, BackendError>;
    /** Change the view of this client's open state subscription in place. The source
     * acquires the added subsets before releasing removed ones and delivers the change
     * on the same stream. A source that cannot fails `ViewReplaced`, and the client
     * subscribes again with the new view. */
    readonly updateView?: (session: ClientSession, view: ClientView) => Effect.Effect<void, BackendError>;
    /** Acceptance only; selected delivery carries the resulting state. */
    readonly accept?: (request: ClientSubmission) => Effect.Effect<void, BackendError>;
    /** Snapshot-mode interest lease. The first element confirms acquisition;
     * failures/EOF remain observable, and closing the stream releases interest.
     * Replica supervision owns retries, not the transport.
     */
    readonly demand: (subset: CompiledSubset) => Stream.Stream<void, BackendError>;
    readonly subscribeChanges: Effect.Effect<Stream.Stream<void, BackendError>, BackendError, Scope.Scope>;
    readonly submit: (request: ClientSubmission) => Effect.Effect<ClientState, BackendError>;
    readonly acknowledge: (
        session: ClientSession,
        revision: number,
        through: number,
        viewGeneration?: number
    ) => Effect.Effect<void, BackendError>;
}

/** Row/action arrays represent keyed records, not their transport ordering. */
export const stateIdentity = (snapshot: ReplicaStateSnapshot): string => {
    const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    const rows = <A>(values: readonly Row<A>[]) =>
        [...values].sort((a, b) => compare(JSON.stringify(a.key), JSON.stringify(b.key)));
    const actions = (values: readonly PendingAction[]) =>
        [...values].sort((a, b) => compare(a.invocation.id, b.invocation.id));
    return Table.make({ name: "state-identity" }).encode({
        ...snapshot,
        objects: [...snapshot.objects]
            .sort((a, b) => compare(a.objectType, b.objectType))
            .map((object) => ({
                ...object,
                base: rows(object.base),
                overrides: rows(object.overrides),
            })),
        pending: actions(snapshot.pending),
        completed: actions(snapshot.completed),
    });
};

const Counter = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));
const PositiveCounter = Counter.check(Schema.isGreaterThan(0));
const KeySchema = Schema.Union([Schema.String, Schema.Finite]);
const ValueSchema = Schema.Record(Schema.String, Schema.Unknown);
export const ActionRequestSchema = Schema.Struct({
    id: Schema.NonEmptyString,
    name: Schema.NonEmptyString,
    parameters: ValueSchema,
    replay: Schema.optional(Schema.Struct({ now: Schema.String, seed: Schema.NonEmptyString })),
    timeoutMs: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
});
const AttachmentValueSchema = Schema.Struct({
    id: Schema.NonEmptyString,
    type: Schema.optional(Schema.String),
    source: Schema.optional(
        Schema.Struct({ objectType: Schema.String, primaryKey: KeySchema, property: Schema.String })
    ),
});
export const GenerateRequestSchema = Schema.Struct({
    model: Schema.NonEmptyString,
    instructions: Schema.optional(Schema.String),
    messages: Schema.Array(
        Schema.Struct({
            role: Schema.Literals(["user", "assistant"]),
            content: Schema.Array(
                Schema.Union([
                    Schema.Struct({ kind: Schema.Literal("text"), text: Schema.String }),
                    Schema.Struct({ kind: Schema.Literal("attachment"), attachment: AttachmentValueSchema }),
                ])
            ),
        })
    ),
    output: Schema.optional(TypeDefSchema),
    maxOutputTokens: Schema.optional(PositiveCounter),
});
export const GenerateResultSchema = Schema.Struct({
    value: Schema.Unknown,
    issues: Schema.Array(ValidationIssueSchema),
    usage: Schema.optional(
        Schema.Struct({ inputTokens: Schema.optional(Counter), outputTokens: Schema.optional(Counter) })
    ),
});
export const PendingActionSchema = Schema.Struct({
    invocation: ActionRequestSchema,
    requestIdentity: Schema.String,
    createdAt: Schema.Finite,
    sequence: PositiveCounter,
    state: Schema.Literals(["queued", "sending", "acknowledged", "blocked"]),
    optimistic: Schema.Boolean,
    attempts: Counter,
    blockedBy: Schema.optional(Schema.Union([Schema.NonEmptyString, Schema.Literal(true)])),
    retryFromAttempt: Schema.optional(Counter),
    nextAttemptAt: Schema.optional(Schema.Finite),
    failureMessage: Schema.optional(Schema.String),
    failureIssues: Schema.optional(Schema.Array(ValidationIssueSchema)),
    completedAt: Schema.optional(Schema.Finite),
    retryRequiresAcknowledgement: Schema.optional(Schema.Boolean),
    failureOutcome: Schema.optional(Schema.Literals(["not-committed", "unknown"])),
    failureRetryable: Schema.optional(Schema.Boolean),
    receipt: Schema.optional(ActionReceiptSchema),
    failure: Schema.optional(BackendErrorKindSchema),
    submission: Schema.optional(
        Schema.Struct({ clientId: Schema.NonEmptyString, sequence: PositiveCounter })
    ),
    prediction: Schema.optional(Schema.Literals(["applied", "dropped", "none"])),
    predictionFailure: Schema.optional(BackendErrorKindSchema),
    predictionMessage: Schema.optional(Schema.String),
});
export const CompiledSubsetSchema = Schema.Struct({
    objectType: Schema.NonEmptyString,
    query: Schema.optional(QuerySchema),
});
export const StateSelectionSchema = Schema.Struct({
    subsets: Schema.Array(CompiledSubsetSchema),
    actionIds: Schema.Array(Schema.NonEmptyString),
    inspectActions: Schema.optional(Schema.Boolean),
});
export const ClientViewSchema = Schema.Struct({
    generation: PositiveCounter,
    selection: StateSelectionSchema,
});
export const ReplicaStateSnapshotSchema = Schema.Struct({
    sourceId: Schema.NonEmptyString,
    revision: PositiveCounter,
    definition: Schema.NonEmptyString,
    view: Schema.optional(Schema.Struct({ generation: PositiveCounter })),
    objects: Schema.Array(
        Schema.Struct({
            objectType: Schema.NonEmptyString,
            base: Schema.Array(Schema.Struct({ key: KeySchema, value: ValueSchema })),
            overrides: Schema.Array(
                Schema.Struct({
                    key: KeySchema,
                    value: Schema.Union([
                        Schema.Struct({ deleted: Schema.Literal(true) }),
                        Schema.Struct({ deleted: Schema.Literal(false), value: ValueSchema }),
                    ]),
                })
            ),
        })
    ),
    pending: Schema.Array(PendingActionSchema),
    completed: Schema.Array(PendingActionSchema),
});
const ClientStateSchema = Schema.Struct({
    state: ReplicaStateSnapshotSchema,
    client: ClientLeaseSchema,
    coverage: Schema.optional(
        Schema.Array(
            Schema.Struct({
                subset: CompiledSubsetSchema,
                complete: Schema.Boolean,
                cached: Schema.optional(Schema.Boolean),
            })
        )
    ),
});
const ClientSubmissionSchema = Schema.Struct({
    session: ClientSessionSchema,
    sequence: PositiveCounter,
    invocation: ActionRequestSchema,
    optimistic: Schema.Boolean,
    stagedAttachments: Schema.optional(Schema.Array(Schema.NonEmptyString)),
    view: Schema.optional(ClientViewSchema),
});

// Reuse the storage value codec for bigint/Temporal/nested values rather than
// letting JSON or structured clone silently change the domain representation.
const values = Table.make<unknown>({ name: "ontology-protocol-value" });
export const protocolValueCodec = <A>(schema: Schema.Codec<A>): Schema.Codec<A, string> =>
    Schema.String.pipe(
        Schema.decodeTo(Schema.Unknown, {
            decode: SchemaGetter.transformEffect((input: string) =>
                Effect.try({
                    try: () => values.decode(input),
                    catch: () =>
                        new SchemaIssue.InvalidValue({ message: "Invalid ontology protocol encoding." }),
                })
            ),
            encode: SchemaGetter.transformEffect((input: unknown) =>
                Effect.try({
                    try: () => values.encode(input),
                    catch: () =>
                        new SchemaIssue.InvalidValue({ message: "Unsupported ontology protocol value." }),
                })
            ),
        }),
        Schema.decodeTo(Schema.toType(schema))
    );
export const ClientStateCodec = protocolValueCodec(ClientStateSchema);
export const ClientSubmissionCodec = protocolValueCodec(ClientSubmissionSchema);
export const ClientViewCodec = protocolValueCodec(ClientViewSchema);
export const CompiledSubsetCodec = protocolValueCodec(CompiledSubsetSchema);

export const StateSelectionCodec = protocolValueCodec(StateSelectionSchema);

export const ObjectSubsetCodec = protocolValueCodec(ObjectSubsetSchema);
export const ObjectSelectionCodec = protocolValueCodec(ObjectSelectionSchema);
