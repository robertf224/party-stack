import { BackendError, projectBackendError } from "@party-stack/ontology-backend";
import type {
    ErrorProjection,
    ErrorProjectionContext,
    ValidationReport,
} from "@party-stack/ontology-backend";
import type { OntologyIR } from "@party-stack/ontology-spec";

export interface ErrorProjectionOptions {
    readonly errors?: ErrorProjection;
    /** The already projected schema, not the private authoritative definition. */
    readonly ir?: OntologyIR;
    readonly upstreamErrors?: boolean;
}
export const errorContext = (options: ErrorProjectionOptions, name?: string): ErrorProjectionContext => {
    const action = options.ir?.actionTypes.find((action) => action.name === name);
    return {
        upstream: options.upstreamErrors,
        ...(action && options.ir && { contract: { action, types: options.ir.types } }),
        parameters: action?.parameters.map((parameter) => parameter.name),
        objectReferenceParameters: action?.parameters
            .filter((parameter) => parameter.type.kind === "objectReference")
            .map((parameter) => parameter.name),
    };
};
export const projectValidationReport = (
    report: ValidationReport,
    options: ErrorProjectionOptions,
    name: string
): ValidationReport => {
    if (options.errors === "forward" || !report.certain || report.value.kind === "ok") return report;
    const error = projectBackendError(
        new BackendError({
            operation: "validate",
            kind: "ValidationFailed",
            message: "Submission failed validation.",
            issues: report.value.value,
            retryable: false,
        }),
        options.errors,
        errorContext(options, name)
    );
    return { certain: true, value: { kind: "err", value: error.issues ?? [{ message: error.message }] } };
};
