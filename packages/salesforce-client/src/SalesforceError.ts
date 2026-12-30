import { Schema } from "effect";

/** Salesforce answered with an error status. `errorCode` is Salesforce's, such as `INVALID_SESSION_ID`. */
export class ApiError extends Schema.TaggedError<ApiError>()("ApiError", {
    status: Schema.Int,
    errorCode: Schema.optional(Schema.String),
    message: Schema.String,
    /** The response body, parsed as JSON when it is JSON. */
    details: Schema.optional(Schema.Unknown),
}) {}

/** The request did not get a response, such as a dropped connection or a failed egress. */
export class TransportError extends Schema.TaggedError<TransportError>()("TransportError", {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
}) {}

/** Salesforce answered with a body that doesn't have the expected shape. */
export class InvalidResponse extends Schema.TaggedError<InvalidResponse>()("InvalidResponse", {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
}) {}

/** The client was configured with an unusable instance URL or API version. */
export class InvalidConfiguration extends Schema.TaggedError<InvalidConfiguration>()("InvalidConfiguration", {
    message: Schema.String,
}) {}

export const SalesforceErrorReason = Schema.Union([
    ApiError,
    TransportError,
    InvalidResponse,
    InvalidConfiguration,
]);
export type SalesforceErrorReason = typeof SalesforceErrorReason.Type;

/**
 * Every client operation fails with this error. Match on its `reason` with
 * `Effect.catchReason("SalesforceError", "ApiError", ...)`, or move the reasons into the error
 * channel with `Effect.unwrapReason("SalesforceError")`.
 */
export class SalesforceError extends Schema.TaggedError<SalesforceError>()("SalesforceError", {
    /** The operation that failed, such as `query` or `createRecord`. */
    operation: Schema.String,
    reason: SalesforceErrorReason,
}) {
    override get message(): string {
        return `${this.operation}: ${this.reason.message}`;
    }
}

/** A describe request can race a deletion or loss of access to one
 * resource. A general permission or authentication failure is different. */
export function isMissingDescription({ reason }: SalesforceError) {
    return (
        reason._tag === "ApiError" &&
        (reason.status === 404 ||
            (reason.status === 400 && reason.errorCode === "INVALID_TYPE") ||
            (reason.status === 403 &&
                (reason.errorCode === "INSUFFICIENT_ACCESS" ||
                    reason.errorCode === "INSUFFICIENT_ACCESS_OR_READONLY")))
    );
}
