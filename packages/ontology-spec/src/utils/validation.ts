import type { TypedOntology } from "../author.js";
import type { OntologyIR } from "../ir/generated/types.js";
import type { ActionErrorCode, OntologyDefinition } from "../model.js";

export interface ValidationIssue {
    readonly message: string;
    readonly path?: readonly (string | number)[];
    readonly code?: string;
    readonly category?: "input" | "reference" | "custom";
    readonly source?: "parameter" | "submission" | "user-facing";
    readonly messageSource?: "standard" | "configured";
}

/** Narrow an issue from validateAction or a failed submission. Check the
 * runtime declaration too: a server may expose a newer set of codes. */
export function domainIssue<M extends OntologyDefinition, N extends keyof M["actionTypes"] & string>(
    ontology: TypedOntology<M>,
    action: N,
    issue: ValidationIssue
): issue is ValidationIssue & { readonly code: ActionErrorCode<M, N> };
export function domainIssue(
    ontology: OntologyIR,
    action: string,
    issue: ValidationIssue
): issue is ValidationIssue & { readonly code: string };
export function domainIssue(ontology: OntologyIR, action: string, issue: ValidationIssue) {
    return (
        issue.category === "custom" &&
        issue.source === "submission" &&
        issue.code !== undefined &&
        ontology.actionTypes.find((a) => a.name === action)?.checks?.some((c) => c.code === issue.code) ===
            true
    );
}
