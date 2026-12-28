import { BackendError } from "@party-stack/ontology-backend";
import { Clock, Effect, type Scope } from "effect";
import { matchCredential, ObserveSocketCredential } from "../core/credential.js";
import type { ConnectManagerService } from "../makeConnectManager.js";
import type { ConnectionRef } from "../ServiceConnector.js";
import type { ServiceInstanceRecord } from "../spec/index.js";
import type { EgressProvider, EgressGrant } from "@party-stack/ontology-backend/owned";

type Instance = Pick<ServiceInstanceRecord, "id" | "service" | "instanceUrl">;

export interface ConnectEgressOptions {
    /** Revision of the trusted connector and credential routing code. */
    readonly version: string;
    readonly instance: Instance;
    readonly source: { readonly objectType: ConnectionRef["objectType"]; readonly property: string };
    /** Resolve the same tenant inventory that supplies the projected connection
     * object. The row key chooses an account only within this inventory. */
    readonly resolve: (
        scope: Omit<EgressGrant, "source">
    ) => Effect.Effect<Pick<ConnectManagerService, "connections" | "store">, BackendError, Scope.Scope>;
}

const unavailable = () =>
    new BackendError({
        operation: "connect.egress",
        kind: "Unauthenticated",
        message: "The selected connection is unavailable.",
        retryable: false,
    });

export function connectionTarget(options: Omit<ConnectEgressOptions, "resolve">) {
    const { version } = options;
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
    return { url, base, version: JSON.stringify([version, service, id, base]) };
}

/** Expose one pinned service through a readable property on a saved connection.
 * The host checks visibility and request constraints. Connect owns credentials,
 * renewal and authenticated egress. Neither a secret nor a URL travels in a row handle. */
export function connectEgress(options: ConnectEgressOptions): EgressProvider {
    const { resolve } = options;
    const { id, service } = options.instance;
    const { url, base, version } = connectionTarget(options);
    const root = url.pathname.replace(/\/+$/, "");
    const source = Object.freeze({ ...options.source });
    const matches = (current: Instance | undefined) =>
        current?.id === id && current.service === service && current.instanceUrl === base;
    const open = Effect.fn("Connect.egress")(function* (target: URL, grant: EgressGrant) {
        const { source: row, ...scope } = grant;
        if (
            row?.objectType !== source.objectType ||
            row.property !== source.property ||
            typeof row.primaryKey !== "string" ||
            !row.primaryKey ||
            target.origin !== url.origin ||
            target.username ||
            target.password ||
            target.hash ||
            (target.pathname !== root && !target.pathname.startsWith(root + "/"))
        )
            return yield* unavailable();
        const manager = yield* resolve(scope);
        const ref = { objectType: source.objectType, id: row.primaryKey };
        // Refuse a changed target before acquiring even a cached connector.
        const read = manager.store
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
                    return record;
                })
            )
            .pipe(Effect.mapError(unavailable));
        const account = yield* read;
        if (!account) return yield* unavailable();
        const access = yield* manager.connections.acquire(ref);
        if (
            access.userId !== account.userId ||
            !matches(access.serviceInstance) ||
            access.connection.id !== ref.id ||
            access.connection.objectType !== ref.objectType
        )
            return yield* unavailable();
        return { access, account, read };
    });
    const fetch: EgressProvider["fetch"] = Effect.fnUntraced(function* (request, grant) {
        if (request.redirect !== "manual" || ("credentials" in request && request.credentials !== "omit"))
            return yield* unavailable();
        const { access } = yield* open(new URL(request.url), grant);
        return yield* access.egress.fetch(request);
    });
    const createWebSocket: NonNullable<EgressProvider["createWebSocket"]> = Effect.fnUntraced(
        function* (address, grant) {
            const target = new URL(address);
            if (target.protocol !== "wss:") return yield* unavailable();
            target.protocol = "https:";
            const { access, account, read } = yield* open(target, grant);
            let selected = matchCredential(account);
            const socket = yield* access.egress.createWebSocket(address).pipe(
                Effect.provideService(ObserveSocketCredential, (value) => {
                    selected = value;
                })
            );
            // Compare directly with the durable record. The connection watch
            // can lag, including when rotation races the opening handshake.
            const matchesCredential = selected;
            const check = Effect.gen(function* () {
                const current = yield* read;
                if (!current || !matchesCredential(current)) return yield* unavailable();
                const expires = "application" in current ? current.accessTokenExpiresAt : current.expiresAt;
                if (expires && expires.epochMilliseconds <= (yield* Clock.currentTimeMillis))
                    return yield* unavailable();
            });
            return { socket, check };
        }
    );
    return Object.freeze({
        version,
        origin: url.origin,
        source,
        fetch,
        createWebSocket,
    });
}
