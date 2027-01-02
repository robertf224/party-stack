import type { BackendError } from "@party-stack/ontology-backend";
import type { QueryWrites, StateBinding, DurableResult } from "@party-stack/ontology-backend/query";
import type { OntologyStorageError } from "@party-stack/ontology-storage";
import type { Runtime } from "@party-stack/runtime";
import type { Effect, Scope } from "effect";

/** The earliest time this snapshot might change without a write, in epoch milliseconds. */
export interface QuerySnapshot<Row> {
    readonly rows: readonly Row[];
    readonly next?: number;
    /** Only these membership keys changed. Omission replaces the whole result. */
    readonly keys?: readonly string[];
    /** Join state changes to the membership transaction. */
    readonly commit?: DurableResult<Row>["commit"];
}

/** Subscribe before the first read. The notification must survive a crash
 * when the source supports atomic scheduling. */
export interface ObservedQuery<Row> {
    readonly read: Effect.Effect<QuerySnapshot<Row>, unknown>;
    /** The reader and its prior values belong to one subscriber. */
    readonly incremental?: (
        key: (row: Row) => string,
        state: Pick<StateBinding, "tables" | "scope">
    ) => (
        writes: Effect.Effect<QueryWrites | null, BackendError>,
        due: readonly string[]
    ) => Effect.Effect<QuerySnapshot<Row>, unknown>;
    /** Time until the next unconditional read, even without a watch event. */
    readonly recheckMs?: number;
    readonly observe: (
        invalidate: SubscriptionControl["invalidate"],
        changed?: (writes: QueryWrites) => SubscriptionControl["invalidate"]
    ) => Effect.Effect<void, BackendError, Scope.Scope | Runtime>;
}

/** One occurrence of a matching row. Use id as the idempotency key of the
 * receiving action. A crash can replay an attempt with this same id. */
export interface Occurrence {
    readonly id: string;
    readonly key: string;
    readonly attempt: number;
}

/** Reconcile a complete, current query result. Entries are keyed, not compared
 * by position. Only identity, timing and completion are stored. The input is
 * read afresh, even when retrying a failed run after a restart. */
export interface Subscriber<Row, E = unknown> {
    /** Stable within this runtime partition. Change it when replacing the rule. */
    readonly name: string;
    readonly query: Effect.Effect<readonly Row[], unknown> | ObservedQuery<Row>;
    /** A direct primary-key field permits targeted reads. Use a function for composite identities. */
    readonly key:
        | { [K in keyof Row & string]: Row[K] extends string ? K : never }[keyof Row & string]
        | ((row: Row) => string);
    /** Also dispatch for rows already present when first installed. A restart
     * always resumes the previous membership, pending work and retry timers. */
    readonly includeExisting?: boolean;
    /** One occurrence on entry, and another when this value changes. */
    readonly revision?: (row: Row) => string;
    /** Epoch milliseconds. Omit for immediate delivery. */
    readonly at?: (row: Row, enteredAt: number) => number;
    /** Recheck write preconditions at the destination, which may have moved
     * since the snapshot. This never runs inside the scheduling transaction. */
    readonly run: (row: Row, occurrence: Occurrence) => Effect.Effect<unknown, E>;
    /** Retry transient failures with bounded exponential backoff. A terminal
     * failure waits for a new revision, exit and re-entry, or an explicit retry. */
    readonly retryable?: (error: E) => boolean;
    /** Maximum action starts per pass. */
    readonly batchSize?: number;
    /** Maximum simultaneous actions within the budget. Defaults to one.
     * Increase only for independent entries whose completion order is irrelevant. */
    readonly concurrency?: number;
}

export interface RunState extends Occurrence {
    readonly revision: string;
    readonly enteredAt: number;
    readonly status: "pending" | "running" | "retrying" | "failed" | "completed" | "uncertain";
    readonly at: number;
    readonly retryAt?: number;
}

export interface SubscriptionControl {
    /** Schedule a fresh read. Joins a writer on this runtime's Tables. */
    readonly invalidate: Effect.Effect<void, OntologyStorageError>;
    /** Retry a failed occurrence without changing its identity. An uncertain
     * result needs reconciliation with the destination before any new action. */
    readonly retry: (key: string) => Effect.Effect<boolean, OntologyStorageError>;
    readonly state: (key: string) => Effect.Effect<RunState | undefined, OntologyStorageError>;
}
