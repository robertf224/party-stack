import { Schema } from "effect";
import { QueryIndexUsage } from "../indexUsage.js";
import { FieldSchema } from "../query/schema.js";
/** Validate persisted metadata before the planner or schema-version guard uses it. */
export const StoredIndexSchema = Schema.Struct({
    name: Schema.String,
    usage: Schema.optional(QueryIndexUsage),
    field: FieldSchema,
    unique: Schema.optional(Schema.Boolean),
    multiEntry: Schema.optional(Schema.Boolean),
    size: Schema.optional(Schema.Boolean),
    table: Schema.String,
    changeToken: Schema.optional(Schema.String),
    version: Schema.Int,
});
