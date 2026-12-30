import { SourcedOntologyReference } from "@party-stack/ontology-spec/effect";
import { Schema, SchemaGetter } from "effect";
import { protocolValueCodec } from "./protocol.js";

/** Persist the route and readable properties, never the credentials or an
 * authorization decision. Each remote operation checks the whole path. */
export const ReferencePath = Schema.Array(
    Schema.Struct({ parent: Schema.NonEmptyString, reference: SourcedOntologyReference })
).check(Schema.isMinLength(1), Schema.isMaxLength(16));
export const ReferenceAddress = Schema.Struct({
    root: Schema.optional(Schema.String),
    path: ReferencePath,
});
export type ReferenceAddress = typeof ReferenceAddress.Type;
export type OntologyAddress = string | ReferenceAddress;

/** The authenticated binding and capabilities needed to reopen a protocol client. The definition
 * itself is served as meta ontology rows on the `meta` resource; the hashes identify it. */
const binding = {
    /** Version 3 unifies query and subscription RPCs. 2 serves the definition on the `meta` resource instead of here;
     * a retained version 1 description is still read, with the definition it was accepted with. */
    version: Schema.Literals([1, 2, 3]),
    /** Hash of the whole definition the endpoint serves. */
    definitionHash: Schema.optional(Schema.String),
    /** Hash of its contract (without presentation); requests and delivery frames carry it. */
    contractHash: Schema.optional(Schema.String),
    sourceId: Schema.NonEmptyString,
    /** Opaque local storage identity, scoped to the authenticated account and hosted instance. */
    replicaIdentity: Schema.optional(
        Schema.Struct({
            /** Stable through role changes. */
            key: Schema.NonEmptyString,
            /** Changes with trusted claims, including those hidden from the application. */
            access: Schema.NonEmptyString,
        })
    ),
    context: Schema.optional(protocolValueCodec(Schema.Record(Schema.String, Schema.Unknown))),
    supportsIdempotency: Schema.Boolean,
    actionCapabilities: Schema.optional(
        Schema.Array(
            Schema.Struct({
                name: Schema.String,
                supportsIdempotency: Schema.Boolean,
                objectAccess: Schema.optional(
                    Schema.Array(
                        Schema.Struct({
                            objectType: Schema.String,
                            parameter: Schema.optional(Schema.String),
                        })
                    )
                ),
                validate: Schema.Boolean,
                resolveParameters: Schema.Boolean,
            })
        )
    ),
    /** Watch RPC is enabled. The server plans each document at registration. */
    watch: Schema.optional(Schema.Boolean),
    /** The endpoint serves its system ontology (downloads and replica status) as the `system` resource. */
    system: Schema.optional(Schema.Boolean),
    /** The definition is also served as meta ontology rows on the `meta` resource. */
    meta: Schema.optional(Schema.Boolean),
    attachments: Schema.optional(Schema.Struct({ stage: Schema.Boolean })),
    encrypted: Schema.optional(Schema.Boolean),
};
const Current = Schema.Struct({
    ...binding,
    delivery: Schema.optional(Schema.Boolean),
    speculative: Schema.optional(Schema.Struct({ delivery: Schema.Boolean, updateView: Schema.Boolean })),
    changes: Schema.optional(
        Schema.Struct({
            mode: Schema.Literals(["journal", "projection"]),
            objectTypes: Schema.optional(Schema.Array(Schema.String)),
            watch: Schema.Boolean,
        })
    ),
    resolveActionParameters: Schema.optional(Schema.Boolean),
});

// Decode the old wire shape only at the storage boundary. A device can
// open its saved binding offline, then validate it against a fresh Describe.
const Legacy = Schema.Struct({
    ...binding,
    version: Schema.Literals([1, 2]),
    replication: Schema.Literals(["committed", "speculative"]),
    delivery: Schema.optional(Schema.Boolean),
    stateDelivery: Schema.optional(Schema.Boolean),
    changes: Schema.optional(Schema.Boolean),
    changeTypes: Schema.optional(Schema.Array(Schema.String)),
    watchChanges: Schema.optional(Schema.Boolean),
    actionParameterResolution: Schema.optional(Schema.Boolean),
});
export const OntologyDescriptionCodec = Schema.Union([Legacy, Current]).pipe(
    Schema.decodeTo(Schema.toType(Current), {
        decode: SchemaGetter.transform((value) => {
            if (!("replication" in value)) return value;
            const {
                replication,
                delivery,
                stateDelivery,
                changes,
                changeTypes,
                watchChanges,
                actionParameterResolution,
                ...rest
            } = value;
            return {
                ...rest,
                delivery,
                speculative:
                    replication === "speculative"
                        ? { delivery: !!stateDelivery, updateView: !!stateDelivery }
                        : undefined,
                changes:
                    changes || changeTypes
                        ? { mode: "journal" as const, objectTypes: changeTypes, watch: !!watchChanges }
                        : undefined,
                resolveActionParameters: actionParameterResolution,
            };
        }),
        encode: SchemaGetter.transform((value) => value),
    })
);
export type OntologyDescription = typeof OntologyDescriptionCodec.Type;
/** The protocol version servers describe and clients require from a fresh description. */
export const ontologyProtocolVersion = 3 as const;
