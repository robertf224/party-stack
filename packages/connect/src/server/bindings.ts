import { BackendError } from "@party-stack/ontology-backend";
import { egressProvider, actionProvider, type HostProvider } from "@party-stack/ontology-host";
import { Effect } from "effect";
import { connectBackendError, makeOperations, type ProviderOptions } from "../core/backend.js";
import { connectStore } from "../core/store.js";
import { makeServiceConnections } from "../serviceConnections.js";
import { connectionTarget, connectEgress, type ConnectEgressOptions } from "./egress.js";
import type { ConnectionRef } from "../ServiceConnector.js";
import type { EgressBinding } from "@party-stack/ontology-spec";
export type ConnectionGrant = Pick<ConnectEgressOptions, "instance" | "version"> & {
    readonly objectType: ConnectionRef["objectType"];
    readonly binding: EgressBinding;
};

/** A release names versioned operations. The host binds them to trusted code,
 * using the actual installed credential owner for each instance. */
export const connectionProviders = Effect.fn("Connect.providers")(function* (
    options: ProviderOptions,
    grants: Readonly<Record<string, ConnectionGrant>>
) {
    const { externalActions, open } = yield* makeOperations(options);
    const providers: HostProvider[] = Object.entries(externalActions).map(([name, driver]) =>
        actionProvider(name, driver)
    );
    const services = [...(options.services ?? [])];
    for (const [name, entry] of Object.entries(grants)) {
        const { version, objectType, binding } = entry;
        const instance = Object.freeze({ ...entry.instance });
        if (!services.some((s) => s.service === instance.service))
            return yield* new BackendError({
                operation: "connect.bindings",
                kind: "InvalidConfiguration",
                retryable: false,
                message: "Missing service for " + name + ".",
            });
        const source = Object.freeze({ objectType, property: "access" });
        const pin = yield* Effect.try({
            try: () => connectionTarget({ instance, version, source }),
            catch: () =>
                new BackendError({
                    operation: "connect.bindings",
                    kind: "InvalidConfiguration",
                    retryable: false,
                    message: "Invalid hosted egress target for " + name + ".",
                }),
        });
        providers.push(
            egressProvider(name, {
                source,
                version: pin.version,
                limits: binding,
                origin: pin.url.origin,
                ...(binding.webSocket && { webSocket: true as const }),
                bind: Effect.fnUntraced(function* (backend) {
                    const store = connectStore(backend.storage);
                    const { connect } = yield* open(backend.storage);
                    const connections = yield* makeServiceConnections({
                        store,
                        backend,
                        services,
                        // Only the grant's own account can be renewed. Check that
                        // the exact credential is still current under the claim.
                        renew: (row) =>
                            connect
                                .refresh(row.id, {
                                    application: row.application,
                                    ciphertext: row.accessToken?.ciphertext,
                                })
                                .pipe(Effect.asVoid, Effect.mapError(connectBackendError)),
                    });
                    const driver = connectEgress({
                        instance,
                        version,
                        source,
                        resolve: () => Effect.succeed({ store, connections }),
                    });
                    return {
                        fetch: driver.fetch,
                        ...(binding.webSocket && { createWebSocket: driver.createWebSocket }),
                    };
                }),
            })
        );
    }
    return { providers };
});
