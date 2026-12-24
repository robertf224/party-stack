import { BackendError } from "@party-stack/ontology-backend";
import { SourcedOntologyReference } from "@party-stack/ontology-spec/effect";
import { digestBytesSync } from "@party-stack/ontology-storage/blobs";
import { Effect, Schema } from "effect";
import { expectedBindingHeaders } from "./bindingFence.js";
import type { OntologyEndpoint, OntologyEndpointOptions, OntologyServerClient } from "./rpc.js";
import type { BoundOntology } from "@party-stack/ontology-host";
import type { Scope } from "effect";

/** RPC metadata also travels on the HTTP upload side channel. No user,
 * provider name, deployment name or credentials are accepted from the path. */
export const referenceHeader = "x-party-stack-ontology-references";
const pathSchema = Schema.Array(
    Schema.Struct({ parent: Schema.NonEmptyString, reference: SourcedOntologyReference })
).check(Schema.isMinLength(1), Schema.isMaxLength(16));
const pathLimit = 8192;
const invalid = () =>
    new BackendError({
        operation: "ontology.open",
        kind: "InvalidRequest",
        retryable: false,
        message: "Invalid ontology reference path.",
    });
const changed = () =>
    new BackendError({
        operation: "ontology.open",
        kind: "SourceMismatch",
        retryable: false,
        message: "The parent ontology binding changed.",
    });
const validate = Schema.decodeUnknownEffect(pathSchema, { onExcessProperty: "error" });
const parent = (sourceId: string, context: Record<string, unknown> | undefined) =>
    digestBytesSync(new TextEncoder().encode(JSON.stringify(expectedBindingHeaders({ sourceId, context }))));

/** Reauthenticate the root normally, then follow only readable properties.
 * The parent fingerprint can reject a stale binding but can never grant one. */
export const followPath = Effect.fnUntraced(function* (root: BoundOntology, encoded: string) {
    if (encoded.length > pathLimit) return yield* invalid();
    const input = yield* Effect.try({
        try: () => JSON.parse(decodeURIComponent(encoded)) as unknown,
        catch: invalid,
    });
    const path = yield* validate(input).pipe(Effect.mapError(invalid));
    let view = root;
    for (const hop of path) {
        if (parent(view.backend.sourceId, view.context) !== hop.parent) return yield* changed();
        view = yield* view.ontologies.open(hop.reference);
    }
    return view;
});

type Select = (
    name?: string,
    options?: OntologyEndpointOptions,
    encoded?: string
) => Effect.Effect<OntologyEndpoint, BackendError, Scope.Scope>;

/** All transports keep one root selection. A child gets a fresh Describe and
 * its own definition fence, including for metadata and subsequent uploads. */
export function withReferences(select: Select): OntologyServerClient {
    const open = Effect.fn("OntologyServerClient.open")(function* (
        name?: string,
        options?: OntologyEndpointOptions,
        path: typeof pathSchema.Type = []
    ): Effect.fn.Return<OntologyEndpoint, BackendError, Scope.Scope> {
        const encoded = path.length ? encodeURIComponent(JSON.stringify(path)) : undefined;
        if (encoded && encoded.length > pathLimit) return yield* invalid();
        const client = yield* select(name, options, encoded);
        if (path.length && client.ir?.id !== path[path.length - 1]!.reference.ontology)
            return yield* changed();
        return {
            ...client,
            ontologies: {
                open: (reference) =>
                    validate([...path, { parent: parent(client.sourceId, client.context), reference }]).pipe(
                        Effect.mapError(invalid),
                        Effect.flatMap((next) => open(name, undefined, next))
                    ),
            },
        };
    });
    return { ontology: (name, options) => open(name, options) };
}
