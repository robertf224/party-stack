import type { OntologyEffects } from "../effects.js";
import type { OntologyReplicaWriteVisibility } from "../OntologyReplica.js";
import type { OntologyApplyActionResult } from "./types.js";
import type { ActionRequest } from "@party-stack/ontology-backend";
import type { Uncertain } from "@party-stack/ontology-spec/utils";
import type { ValidationIssue } from "@party-stack/ontology-spec/utils";
import type { Result } from "@party-stack/ontology-spec/values";
import type { Effect } from "effect";

export interface OntologyReplicaActionOptions {
    idempotencyKey?: string;
    /** Portable inputs supplied by a forwarding ontology. */
    replay?: NonNullable<ActionRequest["replay"]>;
    visibility?: OntologyReplicaWriteVisibility;
    /** How long one attempt to send this action may take, in milliseconds, overriding the
     * replica's `outbox.timeoutMs`. */
    timeoutMs?: number;
}

export interface OntologyReplicaActionDraftValidationOptions<Parameters extends Record<string, unknown>> {
    knownParameters?: readonly (keyof Parameters)[];
}

export type OntologyReplicaAction<
    Parameters extends Record<string, unknown> = Record<string, unknown>,
    Return = unknown,
    Input extends Record<string, unknown> = Parameters,
> = {
    /** Queue in the replica's outbox, including offline. Visibility controls prediction;
     * the Promise resolves after authoritative confirmation and local reconciliation.
     */
    (parameters: Input, options?: OntologyReplicaActionOptions): Promise<OntologyApplyActionResult<Return>>;
    /** Resolve with the local outbox ID without waiting for the server. */
    enqueue(parameters: Input, options?: OntologyReplicaActionOptions): Promise<string>;
    resolveParameters(parameters: Partial<Parameters>): Promise<Partial<Parameters>>;
    validate(parameters: Parameters): Promise<Uncertain<Result<void, readonly ValidationIssue[]>>>;
    validateDraft(
        parameters: Partial<Parameters>,
        options?: OntologyReplicaActionDraftValidationOptions<Parameters>
    ): Promise<Uncertain<Result<void, readonly ValidationIssue[]>>>;
};

export function createOntologyReplicaAction(
    action: OntologyEffects["actions"][string],
    run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>
): OntologyReplicaAction {
    const apply: OntologyReplicaAction = (parameters, options) => run(action(parameters, options));
    apply.enqueue = (parameters, options) => run(action.enqueue(parameters, options));
    apply.validate = (parameters) => run(action.validate(parameters));
    apply.validateDraft = (parameters, options) => run(action.validateDraft(parameters, options));
    apply.resolveParameters = (parameters) => run(action.resolveParameters(parameters));
    return apply;
}
