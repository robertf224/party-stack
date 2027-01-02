import { Effect, Result as EffectResult, Schema, SchemaIssue, SchemaTransformation } from "effect";
import { Temporal } from "temporal-polyfill";
import { encodeUnknown, decodeUnknown } from "../json/index.js";
import type { Encrypted as EncryptedValue } from "../utils/values.js";

/** Embedded query literals need the same lossless JSON representation in
 * a receipt, generated SDK and RPC request. Unknown accepts any in-memory
 * value. The tagged wire codec still requires a valid portable JSON value. */
export const Unknown = Schema.declare((_value): _value is unknown => true, {
    toCodecJson: () =>
        Schema.link<unknown>()(
            Schema.Json,
            SchemaTransformation.transformEffect({
                decode: (value, options) =>
                    Effect.try({
                        try: () => decodeUnknown(value),
                        catch: () =>
                            new SchemaIssue.InvalidValue(
                                { expected: "a portable ontology value" },
                                value,
                                options
                            ),
                    }),
                encode: (value, options) =>
                    Effect.try({
                        try: () => Schema.decodeUnknownSync(Schema.Json)(encodeUnknown(value)),
                        catch: () =>
                            new SchemaIssue.InvalidValue(
                                { expected: "a portable ontology value" },
                                value,
                                options
                            ),
                    }),
            })
        ),
});
export const HandleSource = Schema.Struct({
    objectType: Schema.String,
    primaryKey: Schema.Union([Schema.String, Schema.Finite]),
    property: Schema.String,
});

const ontologyId = Schema.NonEmptyString.check(Schema.isTrimmed());

/** Opening a reference requires the owning property even for an otherwise valid handle. */
export const SourcedOntologyReference = Schema.Struct({
    ontology: ontologyId,
    id: Schema.NonEmptyString,
    source: HandleSource,
});

const storedReference = <S extends Schema.Top>(ontology: S) =>
    Schema.Struct({ ontology, id: Schema.NonEmptyString, source: Schema.optional(HandleSource) });

/** A stored handle always names its target, even when the property leaves it open. */
export function OntologyReference<const Id extends string>(
    ontology: Id
): ReturnType<typeof storedReference<Schema.Literal<Id>>>;
export function OntologyReference(ontology?: string): ReturnType<typeof storedReference<typeof ontologyId>>;
export function OntologyReference(ontology?: string) {
    return storedReference(ontology === undefined ? ontologyId : Schema.Literal(ontology));
}

export const Subscription = Schema.Struct({ subscriptionId: Schema.NonEmptyString });

export const SourcedEgressReference = Schema.Struct({
    egress: Schema.NonEmptyString,
    grant: Schema.NonEmptyString,
    source: HandleSource,
});
export const EgressReference = <const N extends string>(egress: N) =>
    Schema.Struct({
        egress: Schema.Literal(egress),
        grant: Schema.optional(Schema.NonEmptyString),
        source: Schema.optional(HandleSource),
    });

/** Validate only the handle. Parsing a record never decrypts its protected value. */
export function Encrypted<A, AI>(
    _plaintext: Schema.Codec<A, AI>
): Schema.Codec<EncryptedValue<A>, EncryptedValue<AI>> {
    return Schema.Struct({
        ciphertext: Schema.String,
        source: Schema.optional(HandleSource),
    });
}

/** Portable ontology results on the encoded side, Effect Result values on the type side. */
export function Result<A, AI, E, EI, RD = never, RE = never>(
    success: Schema.Codec<A, AI, RD, RE>,
    failure: Schema.Codec<E, EI, RD, RE>
) {
    return Schema.Union([
        Schema.Struct({ kind: Schema.Literal("ok"), value: success }),
        Schema.Struct({ kind: Schema.Literal("err"), value: failure }),
    ]).pipe(
        Schema.decodeTo(
            Schema.Result(Schema.toType(success), Schema.toType(failure)),
            SchemaTransformation.transform({
                decode: (value): EffectResult.Result<A, E> =>
                    value.kind === "ok" ? EffectResult.succeed(value.value) : EffectResult.fail(value.value),
                encode: (value) =>
                    EffectResult.isSuccess(value)
                        ? { kind: "ok" as const, value: value.success }
                        : { kind: "err" as const, value: value.failure },
            })
        )
    );
}

/** In-memory Temporal values; derive their ISO string representation with Schema.toCodecJson. */
export const TemporalDate = Schema.instanceOf(Temporal.PlainDate, {
    expected: "Temporal.PlainDate",
    toCodecJson: () =>
        Schema.link<Temporal.PlainDate>()(
            Schema.String,
            SchemaTransformation.transformEffect({
                decode: (value, options) =>
                    Effect.try({
                        try: () => Temporal.PlainDate.from(value, { overflow: "reject" }),
                        catch: () =>
                            new SchemaIssue.InvalidValue(
                                { expected: "an ISO Temporal date" },
                                value,
                                options
                            ),
                    }),
                encode: (value) => Effect.succeed(value.toString()),
            })
        ),
});

export const TemporalTimestamp = Schema.instanceOf(Temporal.Instant, {
    expected: "Temporal.Instant",
    toCodecJson: () =>
        Schema.link<Temporal.Instant>()(
            Schema.String,
            SchemaTransformation.transformEffect({
                decode: (value, options) =>
                    Effect.try({
                        try: () => Temporal.Instant.from(value),
                        catch: () =>
                            new SchemaIssue.InvalidValue(
                                { expected: "an ISO Temporal timestamp with an offset" },
                                value,
                                options
                            ),
                    }),
                encode: (value) => Effect.succeed(value.toString()),
            })
        ),
});
