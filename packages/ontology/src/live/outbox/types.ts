import type { ActionRequest } from "@party-stack/ontology-backend";
import type { Collection } from "@tanstack/db";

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
    /** The last send may have committed (for example, it timed out or the app closed during
     * it). Retrying may run the action twice, and removing it does not undo it. */
    outcomeUnknown?: boolean;
    lastError?: import("@party-stack/ontology-backend").BackendError;
    /** Whether this action's local prediction is reflected in the data you read.
     * `dropped`: not reflected locally. Either the latest replay failed (for example,
     * newer data changed what it reads; `predictionError` says why) and the action is
     * still pending and will be sent, or the queue is stopped at a blocked action (this
     * one or an earlier one) until it is retried or removed. `none`: it was never predicted here, either because its visibility is
     * `confirmed` or because a parent replica predicts it. */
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
    readonly collection: Collection<OntologyOutboxEntry, string>;
    enqueue<Result = unknown>(
        request: Omit<OntologyActionRequest, "idempotencyKey"> & {
            idempotencyKey?: string;
        },
        options?: {
            visibility?: "confirmed" | "optimistic";
        }
    ): Promise<EnqueuedOntologyAction<Result>>;
    /** Resolves when the owner accepts the edit; the collection updates through replication. */
    edit(id: string, update: (request: OntologyActionRequest) => void): Promise<void>;
    /** Drops an action unless it is being sent or awaiting confirmation. If its last send may
     * have committed (`outcomeUnknown`), removal does not undo that; confirm with the user first. */
    remove(id: string): Promise<void>;
    /** Resends a blocked action. If its last send may have committed (`outcomeUnknown`), it may
     * run twice; confirm with the user first. */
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
