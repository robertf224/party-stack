import { BackendError, queryHandler } from "@party-stack/ontology-backend";
import {
    ReferenceAddress,
    type OntologyDescription,
    type OntologyAddress,
} from "@party-stack/ontology-backend/description";
import { immutableDefinition, type OntologyIR } from "@party-stack/ontology-spec";
import { replicaOwner } from "@party-stack/ontology-spec/utils";
import { ontologyDefinitionContractHash } from "@party-stack/ontology-storage";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect, Option, Ref, Schema, Scope, Stream, SynchronizedRef } from "effect";
import { failure, identity } from "./deployments.js";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type {
    ReplicaRegistration,
    ReplicaRegistrationCommon,
    makeReplicaPartitionCatalog,
} from "@party-stack/ontology-replica/registry";

/** Only these capabilities are needed to reopen a remote replica. A server client
 * already satisfies the interface, as can an in-process provider. */
interface UpstreamEndpoint {
    readonly backend: OntologyBackendService;
    readonly description: OntologyDescription;
    readonly definition: { readonly changes: Stream.Stream<unknown> };
}
export interface UpstreamAddress {
    readonly client: {
        readonly ontology: (
            name?: OntologyAddress,
            options?: {
                readonly resource?: "meta";
                readonly description?: OntologyDescription;
                readonly ir?: OntologyIR;
                readonly validate?: (fresh: OntologyDescription) => Effect.Effect<void, BackendError>;
            }
        ) => Effect.Effect<UpstreamEndpoint, BackendError, Scope.Scope>;
    };
    readonly ontology?: OntologyAddress;
}

export type UpstreamReplicaRegistration = Omit<ReplicaRegistrationCommon, "context"> & {
    readonly upstream: UpstreamAddress;
    /** Select the local account before opening its retained definition or data. */
    readonly context: Record<string, unknown>;
    /**
     * The application's contract, when it has one. The upstream's definition must match it, and
     * `onDefinitionChange` never replaces it. Without it, the replica takes the upstream's
     * definition, and with `onDefinitionChange: "reset"` follows it as it changes.
     */
    readonly ir?: OntologyIR;
};

const mismatch = (message: string) =>
    new BackendError({ operation: "replica.definition", kind: "SchemaMismatch", retryable: false, message });

// Through the value codec: it orders object keys and keeps dates, bigints, maps and sets, so a
// context matches regardless of the order the app wrote its fields in.
const contextIdentity = Table.make<unknown>({ name: "context-identity" });
const sameValue = (left: unknown, right: unknown) => {
    try {
        return contextIdentity.encode(left) === contextIdentity.encode(right);
    } catch {
        return false;
    }
};

/**
 * The upstream's `meta` resource as a backend the replica can open before the upstream is
 * reachable: it connects on first use, and again after a failed connection.
 */
const lazyMetaBackend = Effect.fnUntraced(function* (upstream: UpstreamAddress, sourceId: string) {
    const scope = yield* Effect.scope;
    const connected = yield* SynchronizedRef.make(Option.none<UpstreamEndpoint>());
    const client = SynchronizedRef.modifyEffect(connected, (current) =>
        Option.isSome(current)
            ? Effect.succeed([current.value, current] as const)
            : Effect.map(
                  Scope.provide(upstream.client.ontology(upstream.ontology, { resource: "meta" }), scope),
                  (opened) => [opened, Option.some(opened)] as const
              )
    );
    const backend = Effect.map(client, (opened) => opened.backend);
    const readOnly = (operation: string) =>
        Effect.fail(
            new BackendError({
                operation,
                kind: "NotImplemented",
                retryable: false,
                message: "Metadata is read-only.",
            })
        );
    return {
        name: "upstream-metadata",
        sourceId: `${sourceId}#meta`,
        supportsIdempotency: false,
        query: queryHandler(
            (document, settings) => Effect.flatMap(backend, (meta) => meta.query(document, settings)),
            (subset) => Effect.flatMap(backend, (meta) => meta.query(subset))
        ),

        // Without a watch on the upstream, the endpoint closing ends this stream and the
        // replica watches again.
        watch: (subset) =>
            Effect.flatMap(backend, (meta) => meta.watch?.(subset) ?? Effect.succeed(Stream.never)),
        applyAction: () => readOnly("applyAction"),
        executeFunction: () => readOnly("executeFunction"),
    } satisfies OntologyBackendService;
});

/**
 * A replica fed by another party-stack server. It reopens its partition from the retained
 * binding (the upstream's description) without contacting the upstream. Without an application
 * contract its definition is dynamic: read from the upstream's `meta` resource through a meta
 * replica in the same storage, so it starts offline and follows the upstream's definition.
 */
export const upstreamReplicaRegistration = Effect.fn("Host.upstreamReplica")(function* (
    ontology: string,
    declaration: UpstreamReplicaRegistration,
    catalog: Effect.Success<ReturnType<typeof makeReplicaPartitionCatalog>>
): Effect.fn.Return<ReplicaRegistration, BackendError, Scope.Scope> {
    const { upstream: address, ir: contract, ...registration } = declaration;
    const upstream: UpstreamAddress = {
        client: address.client,
        ontology:
            typeof address.ontology === "object"
                ? immutableDefinition(
                      yield* Schema.decodeUnknownEffect(ReferenceAddress, { onExcessProperty: "error" })(
                          address.ontology
                      ).pipe(Effect.mapError(() => failure("InvalidRequest", "Invalid reference address.")))
                  )
                : address.ontology,
    };
    const stored = yield* catalog.lookup(ontology);
    // The principal and logical instances identify a download. A readable
    // property is a way to reach it. Authorize a new path online and verify
    // the same source/context before it can take over a retained replica.
    const referenceKey =
        typeof upstream.ontology === "object"
            ? {
                  instance: identity([
                      yield* Effect.try({
                          try: () => replicaOwner(declaration.context),
                          catch: () => failure("InvalidConfiguration", "Invalid replica account."),
                      }),
                      upstream.ontology.path.map(({ parent, reference }) => [
                          parent,
                          reference.ontology,
                          reference.id,
                      ]),
                  ]),
                  // Require online verification after a local claim change, even when
                  // the projected child definition hides the changed field.
                  route: identity([upstream.ontology, declaration.context]),
              }
            : undefined;
    if (stored && stored.referenceKey?.instance !== referenceKey?.instance)
        return yield* failure(
            "SourceMismatch",
            "This download belongs to a different account or ontology reference."
        );
    const retained =
        stored?.bootstrap &&
        (referenceKey
            ? stored.referenceKey?.route === referenceKey.route
            : stored.context === undefined || sameValue(stored.context, declaration.context))
            ? stored.bootstrap
            : undefined;
    const initial =
        retained ??
        (yield* Effect.scoped(
            Effect.map(upstream.client.ontology(upstream.ontology), (client) => client.description)
        ));
    if (contract && initial.contractHash !== undefined) {
        const expected = yield* Effect.orElseSucceed(
            ontologyDefinitionContractHash(contract),
            () => undefined
        );
        if (expected !== initial.contractHash)
            return yield* mismatch("The upstream definition is incompatible with the application contract.");
    }
    // The latest accepted binding. Capabilities may change while the definition does not.
    const binding = yield* Ref.make(initial);
    const follows = declaration.onDefinitionChange === "reset" && !contract;
    const connect = (ir: OntologyIR) =>
        Effect.gen(function* () {
            const accepted = yield* Ref.get(binding);
            const client = yield* upstream.client.ontology(upstream.ontology, {
                description: accepted,
                ir,
                // Keep the refreshed binding. A different definition is followed: requests under
                // the old one fail with SchemaMismatch, which revalidates the replica's metadata
                // (as the upstream's metadata watch does for a live replica), and it reopens.
                // Without following, it is a mismatch.
                validate: (fresh) =>
                    Effect.gen(function* () {
                        const expected = yield* Effect.orElseSucceed(
                            ontologyDefinitionContractHash(ir),
                            () => undefined
                        );
                        if (fresh.contractHash !== expected && !follows)
                            return yield* mismatch("The upstream ontology definition changed.");
                        yield* Ref.set(binding, fresh);
                        yield* catalog
                            .saveBootstrap(ontology, fresh)
                            .pipe(
                                Effect.catch((error) =>
                                    Effect.logWarning("Could not retain the upstream description", error)
                                )
                            );
                    }),
            });
            // Following the definition status checks the upstream's binding as it changes.
            yield* client.definition.changes.pipe(Stream.runDrain, Effect.forkScoped);
            return client.backend;
        });
    return {
        ...registration,
        context: initial.context ?? {},
        definition: contract
            ? { kind: "static", ir: contract }
            : { kind: "dynamic", meta: yield* lazyMetaBackend(upstream, initial.sourceId) },
        backend: connect,
        bootstrap: initial,
        referenceKey,
    } satisfies ReplicaRegistration;
});

export type { OntologyDescription };
