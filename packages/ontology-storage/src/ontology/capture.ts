import type { OntologyStorageError } from "../errors.js";
import type { Key } from "../model.js";
import type { StorageModel } from "./model.js";
import type { Effect } from "effect";

/** The authority supplies a commit-ordered position. Positions may have gaps
 * (for example, an aborted PostgreSQL sequence allocation). The previous
 * committed position makes a missing WAL segment distinguishable from a gap. */
export interface CapturePosition {
    readonly previous: number;
    readonly revision: number;
    readonly operationId?: string;
    readonly committedAt: number;
}
export interface CaptureTag extends CapturePosition {
    /** Final disposition and order of touched keys. Values come from the log. */
    readonly keys: readonly {
        readonly objectType: string;
        readonly key: Key;
        readonly kind: "put" | "delete";
    }[];
}
export type CapturedChange =
    | {
          readonly kind: "put";
          readonly objectType: string;
          readonly key: Key;
          readonly value: Record<string, unknown>;
      }
    | { readonly kind: "delete"; readonly objectType: string; readonly key: Key };
export interface CapturedCommit extends CapturePosition {
    readonly changes: readonly CapturedChange[];
}

/** Capture covers one complete authority. A transaction editing several types
 * must be recoverable as a single batch, including its operation identity. */
export interface NativeCapture {
    /** Durable provider and log identity. Changing it under a binding is an error. */
    readonly id: string;
    /** Runs in the same write transaction as rows, head and receipt. Aborting
     * that transaction must discard the tag too. */
    readonly tag: (commit: CaptureTag) => Effect.Effect<void, OntologyStorageError>;
    /** A non-destructive read of (after, through] in commit order. Return
     * undefined for lost history. Fail on temporary lag. Never advance a
     * consumer position as a side effect of reading a page. */
    readonly read: (request: {
        readonly after: number;
        readonly through: number;
        readonly limit: number;
    }) => Effect.Effect<readonly CapturedCommit[] | undefined, OntologyStorageError>;
}

/** Called on open in the model's Tables transaction. Decline by returning
 * undefined on first use. Reopening requires the same provider. */
export type StoreCapture = (binding: {
    readonly source: string;
    readonly model: StorageModel;
    readonly generation: number;
}) => Effect.Effect<NativeCapture | undefined, OntologyStorageError>;
