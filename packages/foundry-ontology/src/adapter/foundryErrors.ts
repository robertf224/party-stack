import { BackendError, classifyBackendFailure } from "@party-stack/ontology-backend";
import { Redacted, Schema } from "effect";

/**
 * Foundry errors meaning a request referenced part of the ontology Foundry couldn't find: it may
 * have been changed or removed, or the caller may not have access to it (Foundry hides what a
 * user can't see rather than refusing it). A replica that follows its definition checks the
 * metadata again and keeps the error if the definition did not change.
 */
const notFoundErrors: ReadonlySet<string> = new Set([
    "ObjectTypeNotFound",
    "LinkTypeNotFound",
    "ActionTypeNotFound",
    "PropertiesNotFound",
    "ParametersNotFound",
    "ActionEditedPropertiesNotFound",
]);

/** Foundry errors meaning a request used a property in a way Foundry doesn't allow. */
const changedUseErrors: ReadonlySet<string> = new Set([
    "InvalidPropertyType",
    "PropertiesNotSearchable",
    "PropertiesNotSortable",
]);

const Failure = Schema.Struct({
    errorName: Schema.optional(Schema.String),
    parameters: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    cause: Schema.optional(Schema.Unknown),
    reason: Schema.optional(Schema.Unknown),
});

/** Foundry's error, such as `PropertiesNotSortable`, and its parameters, when the failure carries one. */
export const foundryError = (
    cause: unknown
): { readonly name: string; readonly parameters: Readonly<Record<string, unknown>> } | undefined => {
    let candidate = cause;
    for (let depth = 0; depth < 5; depth++) {
        if (candidate instanceof BackendError) return undefined;
        const decoded = Schema.decodeUnknownOption(Failure)(candidate);
        if (decoded._tag === "None") return undefined;
        const name = decoded.value.errorName?.split(":").at(-1);
        if (name) return { name, parameters: decoded.value.parameters ?? {} };
        candidate = decoded.value.reason ?? decoded.value.cause;
    }
    return undefined;
};

/** The name of Foundry's error, such as `PropertiesNotSortable`, when the failure carries one. */
export const foundryErrorName = (cause: unknown) => foundryError(cause)?.name;

/** `classifyBackendFailure` plus Foundry's errors about a changed ontology. */
export function classifyFoundryFailure(operation: string, cause: unknown): BackendError {
    if (cause instanceof BackendError) return cause;
    const name = foundryErrorName(cause);
    if (name !== undefined && notFoundErrors.has(name))
        return new BackendError({
            operation,
            kind: "SchemaMismatch",
            retryable: false,
            message: "Foundry couldn't find this. It may have changed, or you may not have access.",
            cause: Redacted.make(cause),
        });
    if (name !== undefined && changedUseErrors.has(name))
        return new BackendError({
            operation,
            kind: "SchemaMismatch",
            retryable: false,
            message: "Foundry doesn't allow this use of a property, such as searching or sorting on it.",
            cause: Redacted.make(cause),
        });
    // Ontology changes are being applied; Foundry asks callers to retry in a few seconds.
    if (name === "OntologySyncing")
        return new BackendError({
            operation,
            kind: "Unavailable",
            retryable: true,
            retryAfterMs: 5_000,
            message: "Foundry is applying ontology changes.",
            cause: Redacted.make(cause),
        });
    return classifyBackendFailure(operation, cause);
}
