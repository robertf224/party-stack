import { BackendError, makePropertyDecryption } from "@party-stack/ontology-backend";
import { and, eq, field } from "@party-stack/ontology-storage";
import { buildModule } from "@party-stack/ontology-storage/module";
import { Clock, Effect, Schema } from "effect";
import { connectOntology } from "../spec/index.js";
import { connectError } from "./errors.js";
import { maintainConnect, type ConnectSchedule } from "./maintenance.js";
import { connectAction, inventory } from "./module.js";
import { makeOAuthAuthority, oauthOperations } from "./oauthAuthority.js";
import { makeConnectPersistence, connectStore, connectTransaction, type ConnectStore } from "./store.js";
import type { ServiceConnector } from "../ServiceConnector.js";
import type { ConnectError } from "./errors.js";
import type { OAuthAuthorityOptions } from "./oauthAuthority.js";
import type { ActionRequest, OntologyBackendService } from "@party-stack/ontology-backend";
import type { ExternalAction, OwnedStorageService } from "@party-stack/ontology-backend/owned";
import type { Scope } from "effect";

export type ConnectActionHandler = (
    request: ActionRequest
) => Effect.Effect<unknown, BackendError | ConnectError, Scope.Scope>;

export const connectBackendError = (error: ConnectError) =>
    new BackendError({
        operation: "connect",
        retryable: error.retryable,
        kind:
            error.kind === "Configuration"
                ? "InvalidConfiguration"
                : error.kind === "NeedsAuthentication"
                  ? "Unauthenticated"
                  : error.kind === "InvalidAttempt"
                    ? "InvalidRequest"
                    : error.kind === "Busy"
                      ? "Conflict"
                      : error.kind === "Provider" || error.kind === "Storage"
                        ? "Unavailable"
                        : error.kind,
        message: error.message,
        // An exchange can fail after the oauth has consumed a single-use credential.
        actionOutcome:
            error.kind === "Provider" || error.kind === "Storage" || error.kind === "NeedsAuthentication"
                ? "unknown"
                : "not-committed",
    });

export type ConnectBindingsOptions = Omit<OAuthAuthorityOptions, "store" | "oauth"> & {
    readonly oauth?: OAuthAuthorityOptions["oauth"];
    readonly services?: readonly ServiceConnector[];
};

const makeOperations = Effect.fn("Connect.operations")(function* (options: ConnectBindingsOptions) {
    const services = new Map(options.services?.map((service) => [service.service, service]));
    if (services.size !== (options.services?.length ?? 0))
        return yield* connectBackendError(
            connectError("Configuration", "Service connector names must be unique.")
        );

    const config = (store: ConnectStore): OAuthAuthorityOptions => ({
        values: options.values,
        connectionProperties: options.connectionProperties,
        store,
        oauth:
            options.oauth ??
            ((input) => {
                const service = services.get(input.serviceInstance.service);
                return service?.oauth
                    ? service.oauth({ ...input, values: options.values })
                    : Effect.fail(connectError("Configuration", "This service does not support OAuth."));
            }),
    });
    const instance = Effect.fnUntraced(function* (store: ConnectStore, id: string) {
        const value = yield* store.get("ServiceInstance", id);
        if (!value) return yield* connectError("NotFound", "Service instance is unavailable.");
        const service = services.get(value.service);
        if (!service) return yield* connectError("Configuration", "Service connector is unavailable.");
        return { value, service };
    });

    const open = Effect.fnUntraced(function* (storage: OwnedStorageService) {
        const store = connectStore(storage);
        const connect = yield* makeOAuthAuthority(config(store));
        const apply = Effect.fnUntraced(function* (request: ActionRequest) {
            const { name, parameters: args } = request;
            const text = (name: string) => args[name] as string;
            const optionalText = (name: string) =>
                typeof args[name] === "string" ? (args[name] as string) : undefined;
            return yield* Effect.gen(function* () {
                switch (name) {
                    case "beginAuthorization":
                        return yield* connect.begin({
                            applicationId: text("applicationId"),
                            principalId: optionalText("principalId"),
                            redirectUrl: text("redirectUrl"),
                            returnUrl: optionalText("returnUrl"),
                            connectionId: optionalText("connectionId"),
                        });
                    case "completeAuthorization":
                        return {
                            connectionId: (yield* connect.complete({
                                callbackUrl: text("callbackUrl"),
                                principalId: optionalText("principalId"),
                            })).id,
                        };
                    case "connectClientCredentials":
                        return {
                            connectionId: (yield* connect.clientCredentials({
                                applicationId: text("applicationId"),
                                connectionId: optionalText("connectionId"),
                            })).id,
                        };
                    case "refreshConnection":
                        return { connectionId: (yield* connect.refresh(text("connectionId"))).id };
                    case "connectApiKey": {
                        const { value, service } = yield* instance(store, text("serviceInstanceId"));
                        if (!service.apiKey)
                            return yield* connectError(
                                "Configuration",
                                "This service does not accept API keys."
                            );
                        const identity = yield* service.apiKey({
                            serviceInstance: value,
                            apiKey: text("apiKey"),
                        });
                        if (
                            identity.expiresAt &&
                            identity.expiresAt.epochMilliseconds <= (yield* Clock.currentTimeMillis)
                        )
                            return yield* connectError("NeedsAuthentication", "The API key has expired.");
                        const id = JSON.stringify([value.id, identity.userId]);
                        const apiKey = yield* options.values
                            .encrypt(Schema.String, text("apiKey"))
                            .pipe(
                                Effect.mapError(() =>
                                    connectError("Storage", "Could not encrypt the API key.")
                                )
                            );
                        yield* store.put("ApiKeyConnection", {
                            id,
                            serviceInstance: value.id,
                            userId: identity.userId,
                            title: identity.title ?? identity.userId,
                            status: "active",
                            apiKey,
                            expiresAt: identity.expiresAt,
                        });
                        return { connectionId: id };
                    }
                    case "attachExternalSession": {
                        const { value, service } = yield* instance(store, text("serviceInstanceId"));
                        if (!service.externalSession)
                            return yield* connectError(
                                "Configuration",
                                "This service does not accept external sessions."
                            );
                        const sessionId = text("sessionId");
                        const identity = yield* service.externalSession({
                            serviceInstance: value,
                            sessionId,
                        });
                        if (
                            identity.expiresAt &&
                            identity.expiresAt.epochMilliseconds <= (yield* Clock.currentTimeMillis)
                        )
                            return yield* connectError(
                                "NeedsAuthentication",
                                "The external session has expired."
                            );
                        const id = yield* store.transaction(
                            Effect.gen(function* () {
                                const sameSession = (yield* store.load("ExternalSessionConnection", {
                                    where: and(
                                        eq(field("serviceInstance"), value.id),
                                        eq(field("sessionId"), sessionId)
                                    ),
                                    limit: 1,
                                }))[0];
                                if (sameSession && sameSession.userId !== identity.userId)
                                    return yield* connectError(
                                        "Forbidden",
                                        "The external session identity changed."
                                    );
                                const previous = (yield* store.load("ExternalSessionConnection", {
                                    where: and(
                                        eq(field("serviceInstance"), value.id),
                                        eq(field("userId"), identity.userId)
                                    ),
                                    limit: 1,
                                }))[0];
                                const id = previous?.id ?? JSON.stringify([value.id, identity.userId]);
                                yield* store.put("ExternalSessionConnection", {
                                    id,
                                    serviceInstance: value.id,
                                    userId: identity.userId,
                                    title: identity.title ?? identity.userId,
                                    status: "active",
                                    sessionId,
                                    expiresAt: identity.expiresAt,
                                });
                                return id;
                            })
                        );
                        return { connectionId: id };
                    }
                    default:
                        return yield* new BackendError({
                            operation: "applyAction",
                            kind: "NotImplemented",
                            retryable: false,
                            actionOutcome: "not-committed",
                            message: "Connect action has no implementation.",
                        });
                }
            }).pipe(
                Effect.mapError((error) =>
                    error instanceof BackendError ? error : connectBackendError(error)
                )
            );
        });
        return { connect, apply };
    });

    const wrongAction = () =>
        connectBackendError(
            connectError("Configuration", "Connect operation does not match the imported action.")
        );
    // Detachment, receipt and journal must commit together. Remote logout
    // happens once after commit, even if the caller retries a failed logout.
    const remove = Effect.fnUntraced(function* (store: ConnectStore, request: ActionRequest) {
        const { name } = request;
        const id = request.parameters.connectionId as string;
        switch (name) {
            case "forgetConnection":
            case "disconnectConnection":
                return yield* oauthOperations(config(store)).detach(id, name === "forgetConnection");
            case "forgetApiKey":
            case "disconnectApiKey": {
                const current = yield* store.get("ApiKeyConnection", id);
                if (!current) return yield* connectError("NotFound", "Connection is unavailable.");
                if (current.apiKey)
                    yield* options.values
                        .evict(current.apiKey)
                        .pipe(
                            Effect.mapError(() =>
                                connectError("Storage", "Credential deletion failed.", true)
                            )
                        );
                if (name === "forgetApiKey") yield* store.delete("ApiKeyConnection", id);
                else
                    yield* store.put("ApiKeyConnection", {
                        ...current,
                        apiKey: undefined,
                        status: "inactive",
                    });
                return;
            }
            case "forgetExternalSession":
            case "disconnectExternalSession": {
                const current = yield* store.get("ExternalSessionConnection", id);
                if (!current) return yield* connectError("NotFound", "Connection is unavailable.");
                if (name === "forgetExternalSession") yield* store.delete("ExternalSessionConnection", id);
                else yield* store.put("ExternalSessionConnection", { ...current, status: "inactive" });
                return (committed: ConnectStore) =>
                    Effect.gen(function* () {
                        const { value, service } = yield* instance(committed, current.serviceInstance);
                        if (service.disconnectExternalSession)
                            yield* service.disconnectExternalSession({
                                serviceInstance: value,
                                sessionId: current.sessionId,
                            });
                    });
            }
            default:
                return yield* connectError("Configuration", "Unknown credential operation.");
        }
    });
    const externalActions: Record<string, ExternalAction & { version: string }> = {};
    for (const { name } of connectOntology.actionTypes) {
        const { external, version } = connectAction(name);
        externalActions[external] =
            name.startsWith("disconnect") || name.startsWith("forget")
                ? {
                      version,
                      mutate: (tx, request) =>
                          request.name !== name
                              ? Effect.fail(wrongAction())
                              : remove(connectTransaction(tx), request).pipe(
                                    Effect.mapError(connectBackendError),
                                    Effect.map((revoke) =>
                                        revoke
                                            ? {
                                                  afterCommit: (storage: OwnedStorageService) =>
                                                      revoke(connectStore(storage)).pipe(
                                                          Effect.mapError(connectBackendError)
                                                      ),
                                              }
                                            : {}
                                    )
                                ),
                  }
                : {
                      version,
                      run: (storage, request) =>
                          request.name === name
                              ? Effect.flatMap(open(storage), ({ apply }) => apply(request))
                              : Effect.fail(wrongAction()),
                  };
    }
    return { open, externalActions };
});

/** Trusted provider code lives in the host. A release only names the
 * versioned operations it imports. */
export const makeConnectBindings = Effect.fn("Connect.bindings")(function* (options: ConnectBindingsOptions) {
    const { externalActions } = yield* makeOperations(options);
    return { externalActions };
});
/** Private credential authority exposed through ordinary ontology reads/actions.
 * Apply a server policy before serving untrusted callers: connection/token records,
 * principal binding, callback URLs and application access belong to that policy.
 * Call these actions directly through the backend/protocol, not a durable UI outbox.
 */
export const makeConnectBackend = Effect.fn("Connect.backend")(
    function* (
        options: Omit<OAuthAuthorityOptions, "store" | "oauth"> &
            Parameters<typeof makeConnectPersistence>[0] &
            ConnectSchedule & {
                readonly oauth?: OAuthAuthorityOptions["oauth"];
                readonly services?: readonly ServiceConnector[];
                /** Declared application workflow actions; parameters and results use the supplied IR. */
                readonly actionHandlers?: Readonly<Record<string, ConnectActionHandler>>;
            }
    ) {
        for (const name of Object.keys(options.actionHandlers ?? {})) {
            if (
                connectOntology.actionTypes.some((action) => action.name === name) ||
                !(options.ir ?? connectOntology).actionTypes.some((action) => action.name === name)
            )
                return yield* new BackendError({
                    operation: "connect.configure",
                    kind: "InvalidConfiguration",
                    retryable: false,
                    message: "Application handlers must declare a new action in the Connect ontology.",
                });
        }

        const { open, externalActions } = yield* makeOperations(options);
        const ir = options.ir ?? connectOntology;
        const actions = Object.fromEntries(
            [
                ...connectOntology.actionTypes.map((a) => a.name),
                ...Object.keys(options.actionHandlers ?? {}),
            ].map((name) => [name, connectAction(name)])
        );
        for (const [name, callback] of Object.entries(options.actionHandlers ?? {})) {
            const { external, version } = connectAction(name);
            externalActions[external] = {
                version,
                run: (_storage, request) =>
                    callback(request).pipe(
                        Effect.mapError((error) =>
                            error instanceof BackendError ? error : connectBackendError(error)
                        )
                    ),
            };
        }
        const release = yield* Effect.try({
            try: () => buildModule({ ...inventory, ontology: ir, actions }),
            catch: () => connectBackendError(connectError("Configuration", "Invalid Connect module.")),
        });
        const { store, backend: persistence } = yield* makeConnectPersistence(options, {
            release,
            bindings: { externalActions },
        });
        const { connect } = yield* open(persistence.storage);
        // Only the manager may use the private store. The device transport
        // receives the same authorized action and read methods without it.
        const { storage: _storage, blobs: _blobs, attachments: _attachments, ...reads } = persistence;
        const expireCredentials = connect.collectExpired().pipe(Effect.mapError(connectBackendError));
        const backend: OntologyBackendService = {
            ...reads,
            name: "connect",
            maintenance: Effect.gen(function* () {
                yield* persistence.maintenance ?? Effect.void;
                yield* expireCredentials;
            }),
            encrypted: makePropertyDecryption({
                ir: options.ir ?? connectOntology,
                get: (type, key) => persistence.storage.read((tx) => tx.get(type, key)),
                decrypt: (handle) =>
                    options.values.decrypt(Schema.Unknown, handle).pipe(
                        Effect.mapError(
                            () =>
                                new BackendError({
                                    operation: "decrypt",
                                    kind: "Unavailable",
                                    retryable: false,
                                    message: "Encrypted value is unavailable.",
                                })
                        )
                    ),
            }),
        };
        const subscriptions = yield* maintainConnect(persistence, connect, options);
        return { backend, connect, store, subscriptions };
    },
    Effect.mapError((error) => (error instanceof BackendError ? error : connectBackendError(error)))
);
