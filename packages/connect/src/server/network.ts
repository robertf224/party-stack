import { BackendError } from "@party-stack/ontology-backend";
import { Effect, type Scope } from "effect";
import type { ConnectManagerService } from "../makeConnectManager.js";
import type { ConnectionRef } from "../ServiceConnector.js";
import type { ServiceInstanceRecord } from "../spec/index.js";
import type { NetworkProvider, NetworkGrant } from "@party-stack/ontology-backend/owned";

type Instance = Pick<ServiceInstanceRecord, "id" | "service" | "instanceUrl">;

export interface ConnectionNetworkOptions {
    /** Revision of the trusted connector and credential routing code. */
    readonly version: string;
    readonly instance: Instance;
    readonly source: { readonly objectType: ConnectionRef["objectType"]; readonly property: string };
    /** Resolve the same tenant inventory that supplies the projected connection
     * object. The row key chooses an account only within this inventory. */
    readonly resolve: (
        scope: Omit<NetworkGrant, "source">
    ) => Effect.Effect<Pick<ConnectManagerService, "connections" | "store">, BackendError, Scope.Scope>;
}

const unavailable = () =>
    new BackendError({
        operation: "connect.network",
        kind: "Unauthenticated",
        message: "The selected connection is unavailable.",
        retryable: false,
    });

/** Expose one pinned service through a readable property on a saved connection.
 * The host checks visibility and request constraints. Connect owns credentials,
 * renewal and authenticated egress. Neither a secret nor a URL travels in a row handle. */
export function connectionNetwork(options: ConnectionNetworkOptions): NetworkProvider {
    const { version, resolve } = options;
    const { id, service, instanceUrl } = options.instance;
    const url = new URL(instanceUrl);
    if (
        !version.trim() ||
        !id ||
        !service ||
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
    )
        throw new TypeError("Expected a version and a named HTTPS service instance.");
    const base = url.href.replace(/\/+$/, "");
    const root = url.pathname.replace(/\/+$/, "");
    const source = Object.freeze({ ...options.source });
    const matches = (current: Instance | undefined) =>
        current?.id === id && current.service === service && current.instanceUrl === base;
    const fetch: NetworkProvider["fetch"] = Effect.fn("Connect.network")(function* (request, grant) {
        const { source: row, ...scope } = grant;
        const target = new URL(request.url);
        if (
            row?.objectType !== source.objectType ||
            row.property !== source.property ||
            typeof row.primaryKey !== "string" ||
            !row.primaryKey ||
            target.origin !== url.origin ||
            (target.pathname !== root && !target.pathname.startsWith(root + "/")) ||
            request.redirect !== "manual" ||
            ("credentials" in request && request.credentials !== "omit")
        )
            return yield* unavailable();
        const manager = yield* resolve(scope);
        const ref = { objectType: source.objectType, id: row.primaryKey };
        // Refuse a changed target before acquiring even a cached connector.
        const account = yield* manager.store
            .transaction(
                Effect.gen(function* () {
                    const record = yield* manager.store.get(ref.objectType, ref.id);
                    if (!record || record.status !== "active" || !record.userId) return;
                    const target =
                        "application" in record
                            ? (yield* manager.store.get("OAuthApplication", record.application))
                                  ?.serviceInstance
                            : record.serviceInstance;
                    if (target !== id || !matches(yield* manager.store.get("ServiceInstance", id))) return;
                    return record.userId;
                })
            )
            .pipe(Effect.mapError(unavailable));
        if (!account) return yield* unavailable();
        const access = yield* manager.connections.acquire(ref);
        if (
            access.userId !== account ||
            !matches(access.serviceInstance) ||
            access.connection.id !== ref.id ||
            access.connection.objectType !== ref.objectType
        )
            return yield* unavailable();
        return yield* access.egress.fetch(request);
    });
    return Object.freeze({
        version: JSON.stringify([version, service, id, base]),
        origin: url.origin,
        source,
        fetch,
    });
}
