import { Context, Schema } from "effect";

export const RuntimePartitionSchema = Schema.Struct({
    /** Storage boundary selected by the trusted caller. */
    owner: Schema.String,
    /** Stable logical instance. Always use this to isolate data and resources. */
    namespace: Schema.String,
    /** Optional physical table family within an owner. Drivers may keep
     * independent stores when they cannot co-locate logical instances. */
    layout: Schema.optional(Schema.NonEmptyString),
});

/** Logical storage and optional physical layout selected before startup. */
export class RuntimePartition extends Context.Service<RuntimePartition, typeof RuntimePartitionSchema.Type>()(
    "@party-stack/runtime/RuntimePartition"
) {}
