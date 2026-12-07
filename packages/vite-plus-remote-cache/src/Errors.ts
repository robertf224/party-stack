import { Schema } from "effect";

/*
 * Each error is one HTTP status of the remote cache protocol. Clients classify failures by
 * status alone, so messages stay short and never echo request data.
 */

/** The request is malformed: invalid CBOR, unknown fields, a bad multipart body. */
export class BadRequest extends Schema.TaggedError<BadRequest>()("BadRequest", { message: Schema.String }) {}

/** Credentials are missing, invalid or expired. */
export class Unauthenticated extends Schema.TaggedError<Unauthenticated>()("Unauthenticated", {
    message: Schema.String,
}) {}

/** Valid credentials that the project's policy doesn't allow. */
export class Forbidden extends Schema.TaggedError<Forbidden>()("Forbidden", { message: Schema.String }) {}

/** An unknown route or project, no matching entry, or a missing blob. */
export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", { message: Schema.String }) {}

/** A field, part or request exceeds a configured limit. */
export class PayloadTooLarge extends Schema.TaggedError<PayloadTooLarge>()("PayloadTooLarge", {
    message: Schema.String,
}) {}

/** Storage or a dependency is unavailable, or the request ran out of time. */
export class Unavailable extends Schema.TaggedError<Unavailable>()("Unavailable", {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
}) {}

export type RemoteCacheError =
    | BadRequest
    | Unauthenticated
    | Forbidden
    | NotFound
    | PayloadTooLarge
    | Unavailable;

/** The HTTP status for each error. */
export const statusOf = (error: RemoteCacheError): number => {
    switch (error._tag) {
        case "BadRequest":
            return 400;
        case "Unauthenticated":
            return 401;
        case "Forbidden":
            return 403;
        case "NotFound":
            return 404;
        case "PayloadTooLarge":
            return 413;
        case "Unavailable":
            return 503;
    }
};
