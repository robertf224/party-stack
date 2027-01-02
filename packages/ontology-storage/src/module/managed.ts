import { Effect } from "effect";
import { configurationError, type OntologyStorageError } from "../errors.js";
import { columnLayouts } from "./columns.js";
import { prepareInstallation, fingerprint } from "./layout.js";
import type { TablesService, Transaction } from "../tables.js";
import type { ColumnLayout } from "./columns.js";
import type { ModuleState, ModuleRequest, Prepared, RevisionGuard } from "./layout.js";

/** All the logical and physical identities a store needs to prepare this
 * transition. The descriptor is serializable and contains no row data. */
export interface StorageChange {
    readonly namespace: string;
    readonly module: ModuleRequest["module"];
    readonly source: { readonly state: ModuleState; readonly columns: readonly ColumnLayout[] };
    readonly target: { readonly state: ModuleState; readonly columns: readonly ColumnLayout[] };
}

export const storageChange = (prepared: Prepared): StorageChange => ({
    namespace: prepared.model.namespace,
    module: prepared.plan.module,
    source: {
        state: prepared.previous!,
        columns: columnLayouts({ state: prepared.previous!, model: prepared.source! }),
    },
    target: { state: prepared.state, columns: columnLayouts(prepared) },
});

/** Read-only preview, for instance to plan publication membership for a
 * future set of physical tables. A subsequent deployment rechecks the guard. */
export const planStorageChange = Effect.fn("Module.planStorageChange")(function* (
    options: Omit<ModuleRequest, "expected" | "adopt"> & { tables: TablesService; expected: RevisionGuard }
) {
    const plan = yield* options.tables.read((tx) => prepareInstallation(tx, options));
    if (!plan.previous || !plan.source)
        return yield* configurationError("module", "Storage changes require an installed module.");
    return storageChange(plan);
});

/** Automatic and gated providers must keep serving the original source
 * through local activation, including writes after a lost response. Atomic
 * providers stage the change and finish it inside the activation transaction. */
export type ManagedPlan = (
    | { readonly cutover: "atomic" }
    | { readonly cutover: "gated" | "automatic"; readonly keepsSourceLive: true }
) & {
    /** Immutable provider instructions. Never put credentials here. */
    readonly payload?: string;
};
export interface ManagedRequest {
    readonly operationId: string;
    readonly step: StorageChange;
    readonly plan: ManagedPlan;
    readonly providerId?: string;
    readonly desired: "prepared" | "active" | "cancelled";
}
export interface ManagedObservation {
    readonly phase: "preparing" | "ready" | "activating" | "active" | "cancelling" | "cancelled";
    readonly providerId?: string;
}
export interface ManagedChange {
    /** Stable identity of this executor, including its target and plan version. */
    readonly id: string;
    /** Read-only. Declining here selects the built-in implementation. */
    readonly plan: (step: StorageChange) => Effect.Effect<ManagedPlan | undefined, OntologyStorageError>;
    /** Outside a Tables transaction. Deduplicate by namespace + operationId,
     * even if no providerId was returned. Concurrent calls and lost replies
     * must converge. Never undo a terminal result on a late prepare. */
    readonly reconcile: (request: ManagedRequest) => Effect.Effect<ManagedObservation, OntologyStorageError>;
    /** Check actual physical readiness under the writer fence. For atomic
     * plans, finish the change here. Use only the current local transaction.
     * A failure rolls back the entire activation. */
    readonly activate: (
        tx: Transaction,
        request: ManagedRequest
    ) => Effect.Effect<void, OntologyStorageError>;
}
export interface ManagedProgress {
    readonly driver: string;
    readonly cutover: ManagedPlan["cutover"];
    readonly desired: ManagedRequest["desired"];
    readonly observed?: ManagedObservation["phase"];
    readonly providerId?: string;
}

export interface ManagedReservation {
    readonly signature: string;
    readonly plan: ManagedPlan;
    readonly progress: ManagedProgress;
    /** The provider may have received an irreversible cutover command. */
    readonly activationRequested?: true;
}

const invalid = (message: string) => configurationError("module.provider", message);
export const physicalSignature = (step: StorageChange) => fingerprint([step.source, step.target]);

export const chooseProvider = Effect.fnUntraced(function* (
    driver: ManagedChange,
    step: StorageChange
): Effect.fn.Return<ManagedReservation | undefined, OntologyStorageError> {
    if (!driver.id) return yield* invalid("Supply a stable migration provider ID.");
    const plan = yield* driver.plan(step);
    if (!plan) return undefined;
    if (
        plan.cutover !== "atomic" &&
        ((plan.cutover !== "gated" && plan.cutover !== "automatic") || plan.keepsSourceLive !== true)
    )
        return yield* invalid("External changes must keep the source current through local activation.");
    if (plan.payload !== undefined && typeof plan.payload !== "string")
        return yield* invalid("Expected a serializable provider payload.");
    // Persist only the plan fields. A provider can attach local handles to its own response.
    const base =
        plan.cutover === "atomic"
            ? { cutover: plan.cutover }
            : { cutover: plan.cutover, keepsSourceLive: true as const };
    return {
        signature: physicalSignature(step),
        plan: { ...base, payload: plan.payload },
        progress: { driver: driver.id, cutover: plan.cutover, desired: "prepared" },
    };
});

/** A lost provider reply can mean an irreversible change. Commit the desired
 * state before calling the provider. A retry with the default preference
 * continues that intent rather than sending a conflicting request. */
export function setIntent(
    reservation: ManagedReservation,
    preference: ManagedRequest["desired"]
): ManagedReservation {
    const { progress } = reservation;
    const desired = preference === "prepared" ? progress.desired : preference;
    if (desired !== progress.desired && progress.desired === "cancelled")
        throw new Error("Cancellation is pending. Reconcile it first.");
    if (
        desired === "cancelled" &&
        (reservation.activationRequested ||
            progress.observed === "active" ||
            progress.observed === "activating")
    )
        throw new Error("Provider activation may already have occurred. Reconcile activation first.");
    const submit =
        desired === "active" &&
        (progress.cutover === "automatic" || (progress.cutover === "gated" && progress.observed === "ready"));
    if (desired === progress.desired && (!submit || reservation.activationRequested)) return reservation;
    return {
        ...reservation,
        progress: { ...progress, desired },
        ...(submit && { activationRequested: true as const }),
    };
}

export function command(
    reservation: ManagedReservation,
    step: StorageChange,
    operationId: string
): ManagedRequest {
    const {
        plan,
        progress: { providerId, desired },
    } = reservation;
    return {
        plan,
        step,
        operationId,
        providerId,
        desired: desired === "active" && !reservation.activationRequested ? "prepared" : desired,
    };
}

export function deploymentPhase({ progress, activationRequested }: ManagedReservation) {
    const { observed, desired } = progress;
    if (observed === "cancelled") return "cancelled";
    if (desired === "cancelled") return "cancelling";
    if (activationRequested) return "activating";
    if (observed === "active") return desired === "active" ? "activating" : "ready";
    return observed ?? "preparing";
}

export function acceptObservation(
    reservation: ManagedReservation,
    request: ManagedRequest,
    result: ManagedObservation
): ManagedReservation {
    const { progress } = reservation;
    if (
        result.providerId !== undefined &&
        (!result.providerId ||
            typeof result.providerId !== "string" ||
            (progress.providerId !== undefined && result.providerId !== progress.providerId))
    )
        throw new Error("The provider changed operation identity.");
    const observed = result.phase;
    if (!["preparing", "ready", "activating", "active", "cancelling", "cancelled"].includes(observed))
        throw new Error("Unknown migration provider response.");
    if (
        (observed === "active" || observed === "activating") &&
        progress.cutover !== "automatic" &&
        request.desired !== "active"
    )
        throw new Error("The provider switched without approval.");
    if ((observed === "cancelled" || observed === "cancelling") && request.desired !== "cancelled")
        throw new Error("Unexpected cancellation from the migration provider.");
    if (progress.observed === "active" && observed !== "active")
        throw new Error("The provider lost an activated change.");
    // An automatic physical switch can win a race with cancellation. Record
    // that result, keep the source serving and require explicit local approval.
    const lostCancel =
        progress.desired === "cancelled" && (observed === "active" || observed === "activating");
    return {
        ...reservation,
        progress: {
            ...progress,
            providerId: result.providerId ?? progress.providerId,
            observed,
            desired: lostCancel ? "prepared" : progress.desired,
        },
    };
}
