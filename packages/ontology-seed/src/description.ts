import { Schema } from "effect";

const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0x7fffffff }));
const Scalar = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]);
const TextLength = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_048_576 }));
const Probability = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
export const SeedGenerator = Schema.Union([
    Schema.Struct({ kind: Schema.Literal("omit") }),
    Schema.Struct({ kind: Schema.Literal("paragraph"), minLength: TextLength, maxLength: TextLength }),
    Schema.Struct({
        kind: Schema.Literal("attachment"),
        mediaType: Schema.String,
        /** By default every row has its own id. Supply a pool size to exercise repeated references. */
        poolSize: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 0x7fffffff }))),
    }),
    Schema.Struct({ kind: Schema.Literal("choice"), values: Schema.NonEmptyArray(Scalar) }),
    Schema.Struct({ kind: Schema.Literal("integer"), min: Schema.Int, max: Schema.Int }),
    Schema.Struct({ kind: Schema.Literal("timestamp"), startMs: Schema.Int, stepMs: Schema.Int }),
    Schema.Struct({ kind: Schema.Literal("text"), template: Schema.String }),
    Schema.Struct({ kind: Schema.Literal("name") }),
    Schema.Struct({ kind: Schema.Literal("phone") }),
    Schema.Struct({
        kind: Schema.Literal("reference"),
        target: Schema.String,
        /** With this probability, choose among the first count keys. */
        hot: Schema.optional(
            Schema.Struct({
                count: Count,
                probability: Probability,
            })
        ),
    }),
]);

/** JSON data only. A saved scenario can be replayed without a clock, model or network. */
export const SeedDescription = Schema.Struct({
    version: Schema.Literal(1),
    seed: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffffffff })),
    /** Generate this many rows for each object type without a count override. */
    defaultCount: Schema.optional(Count),
    /** Chance to fill otherwise omitted optional fields. Overrides are always explicit. */
    optionalProbability: Schema.optional(Probability),
    /** Number of elements in generated lists. Defaults to an empty list. */
    listLength: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1000 }))),
    objects: Schema.Record(
        Schema.String,
        Schema.Struct({
            count: Count,
            /** Explicit primary keys in row order, useful for external IDs. */
            keys: Schema.optional(Schema.Array(Schema.Union([Schema.String, Schema.Int]))),
            properties: Schema.optional(Schema.Record(Schema.String, SeedGenerator)),
        })
    ),
});
export type SeedDescription = Schema.Schema.Type<typeof SeedDescription>;
export type SeedGenerator = Schema.Schema.Type<typeof SeedGenerator>;
