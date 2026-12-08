import { Schema } from "effect";

export class NpmError extends Schema.TaggedError<NpmError>()("NpmError", {
    message: Schema.String,
}) {}

/** An npm command needed a one-time password, which it can only ask for in a terminal. */
export class NeedsOtp extends Schema.TaggedError<NeedsOtp>()("NeedsOtp", {
    message: Schema.String,
}) {}
