import { Schema } from "effect";

/*
 * Reasons describe how a caller can recover, following the registry's error codes and HTTP
 * statuses, in the same classes as effect-git's GitError.
 */

/** A repository, manifest or blob does not exist. */
export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", { message: Schema.String }) {}

/** The request was invalid, such as a malformed reference or a rejected manifest. Correct it rather than retrying. */
export class Validation extends Schema.TaggedError<Validation>()("Validation", { message: Schema.String }) {}

/** The registry or this client cannot do this, such as an unsupported manifest type. */
export class Unsupported extends Schema.TaggedError<Unsupported>()("Unsupported", {
    message: Schema.String,
}) {}

/** Credentials are missing or were rejected. */
export class Unauthenticated extends Schema.TaggedError<Unauthenticated>()("Unauthenticated", {
    message: Schema.String,
}) {}

/** Credentials were accepted but do not allow this. */
export class PermissionDenied extends Schema.TaggedError<PermissionDenied>()("PermissionDenied", {
    message: Schema.String,
}) {}

/** Content did not match its digest or size. */
export class Corruption extends Schema.TaggedError<Corruption>()("Corruption", { message: Schema.String }) {}

/** A transient failure, such as a dropped connection, a rate limit or a 5xx. A bounded retry may succeed. */
export class Retryable extends Schema.TaggedError<Retryable>()("Retryable", { message: Schema.String }) {}

/** The failure could not be classified. */
export class Unknown extends Schema.TaggedError<Unknown>()("Unknown", { message: Schema.String }) {}

export const OciErrorReason = Schema.Union([
    NotFound,
    Validation,
    Unsupported,
    Unauthenticated,
    PermissionDenied,
    Corruption,
    Retryable,
    Unknown,
]);
export type OciErrorReason = typeof OciErrorReason.Type;

/**
 * Every registry operation fails with this error. Match on its `reason` with
 * `Effect.catchReason("OciError", "NotFound", ...)`, or move the reasons into the error channel
 * with `Effect.unwrapReason("OciError")`.
 */
export class OciError extends Schema.TaggedError<OciError>()("OciError", {
    /** The operation that failed, such as `getManifest` or `pushBlob`. */
    operation: Schema.String,
    /** The reference or repository it acted on. */
    target: Schema.String,
    reason: OciErrorReason,
}) {
    override get message(): string {
        return `${this.operation} ${this.target}: ${this.reason.message}`;
    }
}
