import type { PendingAction } from "@party-stack/ontology-backend/protocol";

/** First resolve any admitted attempt whose result may have been lost,
 * then reconcile every saved receipt. An earlier sibling that was rejected
 * prevents new work, but cannot abandon another action already in flight. */
export function nextDispatch(entries: readonly PendingAction[]) {
    return entries.find(unresolvedDispatch) ?? entries.find((a) => a.receipt) ?? entries[0];
}

export function unresolvedDispatch(action: PendingAction) {
    return action.state === "sending" || (action.state === "queued" && action.failureOutcome === "unknown");
}
