import { Schema } from "effect";

export class RuntimeError extends Schema.TaggedError<RuntimeError>()("RuntimeError", {
    operation: Schema.String,
    cause: Schema.Defect(),
}) {}
