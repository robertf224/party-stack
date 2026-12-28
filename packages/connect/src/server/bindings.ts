import { BackendError } from "@party-stack/ontology-backend";
import { Effect } from "effect";
import { connectBackendError, makeOperations, type ProviderOptions } from "../core/backend.js";
import { connectStore } from "../core/store.js";
import { makeServiceConnections } from "../serviceConnections.js";
import { connectionTarget, connectEgress, type ConnectEgressOptions } from "./egress.js";
import type { ConnectionRef } from "../ServiceConnector.js";
import type { OwnedEgressProvider } from "@party-stack/ontology-host";

export interface ConnectBindingsOptions extends ProviderOptions {
    /** Pin the connector, instance and origin for each named outbound grant.
     * A module can expose a subset and further restrict methods and paths. */
    readonly egress?: Readonly<
        Record<
            string,
            Pick<ConnectEgressOptions, "instance" | "version"> & {
                readonly objectType: ConnectionRef["objectType"];
            }
        >
    >;
}

/** A release names versioned operations. The host binds them to trusted code,
 * using the actual installed credential owner for each instance. */
export const makeConnectBindings = Effect.fn("Connect.bindings")(function* (options: ConnectBindingsOptions) {
    const { externalActions, open } = yield* makeOperations(options);
    if (!options.egress) return { externalActions };
    const services = [...(options.services ?? [])];
    const egress: Record<string, OwnedEgressProvider> = Object.create(null);
    for (const [name, entry] of Object.entries(options.egress)) {
        const { version, objectType } = entry;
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
        egress[name] = {
            source,
            version: pin.version,
            origin: pin.url.origin,
            webSocket: true,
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
                return connectEgress({
                    instance,
                    version,
                    source,
                    resolve: () => Effect.succeed({ store, connections }),
                });
            }),
        };
    }
    return { externalActions, egress };
});
