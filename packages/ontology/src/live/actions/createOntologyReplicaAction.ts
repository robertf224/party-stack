import type { OntologyReplicaWriteVisibility } from "../OntologyReplica.js";
import type { OntologyActionRequest } from "../outbox/types.js";
import type { OntologyApplyActionResult } from "./types.js";
import type { ActionRequest } from "@party-stack/ontology-backend";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { Uncertain } from "@party-stack/ontology-spec/utils";
import type { ValidationIssue } from "@party-stack/ontology-spec/utils";
import type { Result } from "@party-stack/ontology-spec/values";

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
    resolveParameters(parameters: Partial<Parameters>): Promise<Partial<Parameters>>;
    validate(parameters: Parameters): Promise<Uncertain<Result<void, readonly ValidationIssue[]>>>;
    validateDraft(
        parameters: Partial<Parameters>,
        options?: OntologyReplicaActionDraftValidationOptions<Parameters>
    ): Promise<Uncertain<Result<void, readonly ValidationIssue[]>>>;
};

export function createOntologyReplicaAction(options: {
    action: OntologyIR["actionTypes"][number];
    resolveParameters: (
        name: string,
        parameters: Record<string, unknown>
    ) => Promise<Record<string, unknown>>;
    submit(
        request: OntologyActionRequest,
        options?: OntologyReplicaActionOptions
    ): Promise<OntologyApplyActionResult>;
    validate(
        actionTypeName: string,
        parameters: Record<string, unknown>
    ): Promise<Uncertain<Result<void, readonly ValidationIssue[]>>>;
    validateDraft(
        actionTypeName: string,
        parameters: Record<string, unknown>,
        validationOptions?: OntologyReplicaActionDraftValidationOptions<Record<string, unknown>>
    ): Promise<Uncertain<Result<void, readonly ValidationIssue[]>>>;
}): OntologyReplicaAction {
    const apply: OntologyReplicaAction = async (providedParameters, executionOptions) => {
        const idempotencyKey = executionOptions?.idempotencyKey ?? crypto.randomUUID();
        return options.submit(
            {
                actionTypeName: options.action.name,
                parameters: providedParameters,
                idempotencyKey,
                replay: executionOptions?.replay,
                timeoutMs: executionOptions?.timeoutMs,
            },
            executionOptions
        );
    };
    apply.validate = async (providedParameters) => options.validate(options.action.name, providedParameters);
    apply.resolveParameters = (parameters) => options.resolveParameters(options.action.name, parameters);
    apply.validateDraft = async (parameters, validationOptions) =>
        options.validateDraft(options.action.name, parameters, validationOptions);
    return apply;
}
