import type { LiveQuery } from "../OntologyReplica.js";
import type { ActionRequest } from "@party-stack/ontology-backend";

export type OntologyOutboxStatus = import("@party-stack/ontology-backend/protocol").PendingAction["state"];

export interface OntologyActionRequest {
    actionTypeName: string;
    parameters: Record<string, unknown>;
    idempotencyKey: string;
    replay?: NonNullable<ActionRequest["replay"]>;
    /** How long one attempt to send this action may take, in milliseconds, overriding the
     * replica's `outbox.timeoutMs`. */
    timeoutMs?: number;
}

export interface OntologyOutboxEntry {
    id: string;
    sequence: number;
    request: OntologyActionRequest;
    visibility?: "confirmed" | "optimistic";
    status: OntologyOutboxStatus;
    createdAt: number;
    attempts: number;
    /** Forwarding retries belong to a different stage than upstream execution retries. */
    attemptStage?: "forwarding" | "execution";
    retryable: boolean;
    nextAttemptAt: number;
    lastError?: import("@party-stack/ontology-backend").BackendError;
    /** Whether this action's local prediction is reflected in the data you read.
     * `dropped`: not reflected locally. Either the latest replay failed (for example,
     * newer data changed what it reads; `predictionError` says why) and the action is
     * still pending and will be sent, or the queue is stopped at a blocked action (this
     * one or an earlier one) until it is retried or removed. `none` means there was no
     * local prediction. Visibility may be `confirmed`, the local implementation may be
     * absent, or a parent replica may be responsible for predicting the action. */
    prediction?: "applied" | "dropped" | "none";
    /** Why the prediction was dropped. */
    predictionError?: import("@party-stack/ontology-backend").BackendError;
}

export interface EnqueuedOntologyAction<Result = unknown> {
    entry: OntologyOutboxEntry;
    /** Immediate-parent acceptance; persistence depends on that parent's storage. */
    accepted: Promise<void>;
    /** Upstream commitment plus local read-back/journal settlement. */
    completed: Promise<Result>;
}

export interface OntologyOutbox {
    /** The owning view's full pending requests, including blocked edits. For
     * redacted summaries from its parent query system.PendingAction instead. */
    readonly entries: LiveQuery<OntologyOutboxEntry[]>;
    enqueue<Result = unknown>(
        request: Omit<OntologyActionRequest, "idempotencyKey"> & {
            idempotencyKey?: string;
        },
        options?: {
            visibility?: "confirmed" | "optimistic";
        }
    ): Promise<EnqueuedOntologyAction<Result>>;
    /** Resolves when the owner accepts the edit; entries update through replication. */
    edit(id: string, update: (request: OntologyActionRequest) => void): Promise<void>;
    /** Drops an action unless it is being sent or awaiting confirmation. If its last send may
     * have committed (`lastError.actionOutcome === "unknown"`), removal does not undo that;
     * confirm with the user first. */
    remove(id: string): Promise<void>;
    /** Resends a blocked action. If its last send may have committed
     * (`lastError.actionOutcome === "unknown"`), it may run twice; confirm with the user first. */
    retry(id: string): Promise<void>;
    /** Cancel/timeout the observation with an AbortSignal; the action remains queued. */
    wait<Result = unknown>(
        id: string,
        options?: {
            until?: "accepted" | "confirmed";
            signal?: AbortSignal;
        }
    ): Promise<Result | void>;
}
