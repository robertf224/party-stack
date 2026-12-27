import { BackendError, isUnknownActionOutcome } from "@party-stack/ontology-backend";
import { Clock, Effect } from "effect";
import type { ActionRequest, OntologyBackendService } from "@party-stack/ontology-backend";
import type { OwnedBackendService } from "@party-stack/ontology-backend/owned";
import type { OntologyIR } from "@party-stack/ontology-spec";

export type AutomationSource = {
    /** The service principal's authorized backend, for both reads and actions. */
    readonly backend: OntologyBackendService;
    /** Stable across activations. Change this when replacing a principal or upstream instance. */
    readonly identity: string;
    /** Upper bound on safe resubmission after an ambiguous reply. Defaults
     * to the owned receipt retention, or zero without a provider guarantee. */
    readonly resultRetentionMs?: number;
} & (
    | { readonly owner: OwnedBackendService; readonly recheckMs?: never }
    | { readonly owner?: never; readonly recheckMs: number }
);

export function receiptWindow({ owner, resultRetentionMs }: AutomationSource) {
    const window = owner
        ? Math.min(owner.storage.resultRetentionMs, resultRetentionMs ?? Infinity)
        : (resultRetentionMs ?? 0);
    // Persist a finite value even if the destination retains receipts forever.
    return window === Infinity ? Number.MAX_SAFE_INTEGER : window;
}

export function sourceIssue(ir: OntologyIR, source: AutomationSource) {
    const { backend, owner } = source;
    const windowMs = receiptWindow(source);
    if (windowMs < 0 || !Number.isSafeInteger(windowMs)) return "Invalid receipt retention.";
    if (!owner && (!Number.isSafeInteger(source.recheckMs) || source.recheckMs < 100))
        return "Configure a remote recheck interval of at least 100 milliseconds.";
    if (owner && backend.sourceId !== owner.sourceId)
        return "Reads and notifications must share an authority.";
    if (
        !source.identity.trim() ||
        (owner === backend &&
            (ir.policy || ir.context || owner.storage.ir.policy || owner.storage.ir.context))
    )
        return "Provide a stable, authorized principal.";
}

export interface Dispatch {
    readonly id: string;
    readonly signature: string;
    readonly at: number;
    readonly windowMs: number;
}

/** A restart may shorten a previously promised receipt window, never extend
 * it or reset its start time. A clock rollback cannot prove receipt freshness. */
export function dispatchMarker(prior: Dispatch | undefined, current: Dispatch): Dispatch | undefined {
    if (!prior) return current;
    const windowMs = Math.min(prior.windowMs, current.windowMs);
    if (
        prior.id !== current.id ||
        prior.signature !== current.signature ||
        current.at < prior.at ||
        current.at - prior.at >= windowMs
    )
        return;
    return { ...prior, windowMs };
}

const unconfirmed = (message: string) =>
    new BackendError({
        operation: "applyAction",
        kind: "InvalidResponse",
        retryable: false,
        actionOutcome: "unknown",
        message,
    });

/** Committing the marker and checking the current grant can take time. Check
 * the original deadline again at handoff, before starting a replay. */
export const dispatchAction = Effect.fnUntraced(function* (
    backend: OntologyBackendService,
    request: ActionRequest,
    replay?: Dispatch
) {
    if (replay) {
        const now = yield* Clock.currentTimeMillis;
        if (now < replay.at || now - replay.at >= replay.windowMs)
            return yield* unconfirmed("The action's receipt window expired before redelivery.");
    }
    const receipt = yield* backend.applyAction(request);
    if (receipt?.operationId !== request.id || receipt.outcome !== "committed")
        return yield* unconfirmed("The action receipt did not confirm this invocation.");
    return receipt;
});

export function retryTime(now: number, attempt: number, hint = 0) {
    const delay = Math.max(
        Math.min(300_000, 1000 * 2 ** Math.min(attempt - 1, 9)),
        Number.isFinite(hint) ? Math.ceil(hint) : 0
    );
    return Math.min(Number.MAX_SAFE_INTEGER, now + delay);
}

/** A later rejection says nothing about a previous attempt whose reply never arrived. */
export function afterFailure(
    error: BackendError,
    deadline: number,
    dispatch?: Dispatch,
    priorUnknown = false
) {
    const unknown = dispatch && (priorUnknown || isUnknownActionOutcome(error));
    if (
        unknown &&
        (!error.retryable || deadline < dispatch.at || deadline - dispatch.at >= dispatch.windowMs)
    )
        return { status: "uncertain" as const };
    if (!error.retryable) return { status: "failed" as const };
    return { status: "retrying" as const, dispatch: unknown ? dispatch : undefined };
}
