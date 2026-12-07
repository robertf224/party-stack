import { Schema } from "effect";

/*
 * Reasons follow gitoxide's error classes, which describe how a caller can recover rather
 * than which call failed. Other layers map their own failures onto the same reasons: an
 * HTTP layer would report 404 as NotFound, 401 as Unauthenticated and 5xx as Retryable.
 */

/** A revision, reference, path or repository does not exist. Create it, fall back, or accept absence. */
export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", { message: Schema.String }) {}

/** The repository's state conflicts with the operation, as in a merge conflict or a rejected update. */
export class Conflict extends Schema.TaggedError<Conflict>()("Conflict", { message: Schema.String }) {}

/** The request was invalid, such as a malformed revision. Correct it rather than retrying. */
export class Validation extends Schema.TaggedError<Validation>()("Validation", { message: Schema.String }) {}

/** The layer cannot do this here, such as a missing native binding or an unsupported format. */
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

/** Repository data is malformed or inconsistent. */
export class Corruption extends Schema.TaggedError<Corruption>()("Corruption", { message: Schema.String }) {}

/** A limit was reached, such as memory or a configured allocation cap. */
export class ResourceExhaustion extends Schema.TaggedError<ResourceExhaustion>()("ResourceExhaustion", {
    message: Schema.String,
}) {}

/** A transient failure, such as a dropped connection. A bounded retry may succeed. */
export class Retryable extends Schema.TaggedError<Retryable>()("Retryable", { message: Schema.String }) {}

/** The operation was cancelled. Don't retry it automatically. */
export class Cancelled extends Schema.TaggedError<Cancelled>()("Cancelled", { message: Schema.String }) {}

/** The layer could not classify the failure. */
export class Unknown extends Schema.TaggedError<Unknown>()("Unknown", { message: Schema.String }) {}

export const GitErrorReason = Schema.Union([
    NotFound,
    Conflict,
    Validation,
    Unsupported,
    Unauthenticated,
    PermissionDenied,
    Corruption,
    ResourceExhaustion,
    Retryable,
    Cancelled,
    Unknown,
]);
export type GitErrorReason = typeof GitErrorReason.Type;

/**
 * Every `Git` operation fails with this error. Match on its `reason` with
 * `Effect.catchReason("GitError", "NotFound", ...)`, or move the reasons into the error
 * channel with `Effect.unwrapReason("GitError")`.
 */
export class GitError extends Schema.TaggedError<GitError>()("GitError", {
    /** The operation that failed, such as `commit` or `readFile`. */
    operation: Schema.String,
    reason: GitErrorReason,
}) {
    override get message(): string {
        return `${this.operation}: ${this.reason.message}`;
    }
}
