import { BackendError } from "@party-stack/ontology-backend";
import {
    ReferenceAddress,
    ReferencePath,
    type OntologyAddress,
} from "@party-stack/ontology-backend/description";
import { immutableDefinition } from "@party-stack/ontology-spec";
import { digestBytesSync } from "@party-stack/ontology-storage/blobs";
import { Effect, Schema } from "effect";
import { expectedBindingHeaders } from "./bindingFence.js";
import type { OntologyEndpoint, OntologyEndpointOptions, OntologyServerClient } from "./rpc.js";
import type { BoundOntology } from "@party-stack/ontology-host";
import type { Scope } from "effect";

/** RPC metadata also travels on the HTTP upload side channel. No user,
 * provider name, deployment name or credentials are accepted from the path. */
export const referenceHeader = "x-party-stack-ontology-references";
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
const validate = Schema.decodeUnknownEffect(ReferencePath, { onExcessProperty: "error" });
const decodeAddress = Schema.decodeUnknownEffect(ReferenceAddress, { onExcessProperty: "error" });
// A changed role requires fresh grants, but does not change the path to a
// retained download. Every hop still re-reads its property under today's claims.
const parent = (sourceId: string, context: Record<string, unknown> | undefined, key?: string) =>
    digestBytesSync(
        new TextEncoder().encode(
            JSON.stringify(key ? [sourceId, key] : expectedBindingHeaders({ sourceId, context }))
        )
    );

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
        if (parent(view.backend.sourceId, view.context, view.replicaIdentity?.key) !== hop.parent)
            return yield* changed();
        view = yield* view.open(hop.reference);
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
export function withReferences(select: Select, defaultName?: string): OntologyServerClient {
    const open = Effect.fn("OntologyServerClient.open")(function* (
        address?: OntologyAddress,
        options?: OntologyEndpointOptions
    ): Effect.fn.Return<OntologyEndpoint, BackendError, Scope.Scope> {
        const nested =
            address !== undefined && typeof address !== "string"
                ? yield* decodeAddress(address).pipe(Effect.mapError(invalid))
                : undefined;
        const name = typeof address === "string" ? address : nested ? nested.root : defaultName;
        const path = nested?.path ?? [];
        const encoded = nested ? encodeURIComponent(JSON.stringify(path)) : undefined;
        if (encoded && encoded.length > pathLimit) return yield* invalid();
        const client = yield* select(name, options, encoded);
        if (nested && !options?.resource && client.ir?.id !== path[path.length - 1]!.reference.ontology)
            return yield* changed();
        return {
            ...client,
            ...(nested && { address: immutableDefinition(nested) }),
            open: (reference) =>
                validate([
                    ...path,
                    {
                        parent: parent(
                            client.sourceId,
                            client.context,
                            client.description.replicaIdentity?.key
                        ),
                        reference,
                    },
                ]).pipe(
                    Effect.mapError(invalid),
                    Effect.flatMap((hops) => {
                        const next = immutableDefinition({
                            ...(name !== undefined && { root: name }),
                            path: hops,
                        });
                        return open(next).pipe(Effect.map((child) => ({ ...child, address: next })));
                    })
                ),
        };
    });
    return { ontology: open };
}
