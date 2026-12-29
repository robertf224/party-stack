import { BackendError, makePropertyDecryption } from "@party-stack/ontology-backend";
import { CurrentUser } from "@party-stack/ontology-backend/policy";
import { and, eq, field } from "@party-stack/ontology-storage";
import { Clock, Effect, Schema } from "effect";
import { connectOntology } from "../spec/index.js";
import { withoutApproval } from "./credential.js";
import { connectError } from "./errors.js";
import { deviceRelease, type ConnectSchedule } from "./maintenance.js";
import { atomicActions, connectAction, connectionActions } from "./module.js";
import { makeOAuthAuthority, oauthOperations } from "./oauthAuthority.js";
import { makeConnectPersistence, connectStore, connectTransaction, type ConnectStore } from "./store.js";
import type { ServiceConnector } from "../ServiceConnector.js";
import type { ConnectError } from "./errors.js";
import type { ConnectCredentialValues, OAuthAuthorityOptions } from "./oauthAuthority.js";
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

export type ProviderOptions = {
    readonly oauth?: OAuthAuthorityOptions["oauth"];
    readonly services?: readonly ServiceConnector[];
};

type Owner = Pick<OAuthAuthorityOptions, "values" | "connectionProperties"> & ConnectSchedule;
export const makeOperations = Effect.fn("Connect.operations")(function* (
    options: ProviderOptions,
    device?: Owner
) {
    const hosted = !device;
    const credentials = Effect.fnUntraced(function* (source: Pick<OwnedStorageService, "encryptedValues">) {
        if (device) return device.values;
        if (!source.encryptedValues)
            return yield* connectBackendError(
                connectError("Configuration", "The credential owner needs an encryption keyring.")
            );
        return { ...source.encryptedValues, evict: () => Effect.void };
    });
    const services = new Map(options.services?.map((service) => [service.service, service]));
    if (services.size !== (options.services?.length ?? 0))
        return yield* connectBackendError(
            connectError("Configuration", "Service connector names must be unique.")
        );

    const config = (store: ConnectStore, values: ConnectCredentialValues): OAuthAuthorityOptions => ({
        values,
        hosted,
        beforeExpiryMs: device?.autoRefresh?.beforeExpiryMs,
        connectionProperties:
            device?.connectionProperties ??
            (hosted
                ? (attempt) =>
                      attempt.principalId
                          ? Effect.succeed({ owner: attempt.principalId })
                          : Effect.fail(connectError("Forbidden", "Missing account identity."))
                : undefined),
        store,
        oauth:
            options.oauth ??
            ((input) => {
                const service = services.get(input.serviceInstance.service);
                return service?.oauth
                    ? service.oauth({ ...input, values })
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
        const values = yield* credentials(storage);
        const connect = yield* makeOAuthAuthority(config(store, values));
        const apply = Effect.fnUntraced(function* (request: ActionRequest) {
            const { name, parameters: args } = request;
            const actor = hosted ? yield* CurrentUser : undefined;
            if (hosted && (typeof actor !== "string" || actor === ""))
                return yield* connectBackendError(
                    connectError("Forbidden", "Expected an authenticated account.")
                );
            const principal = typeof actor === "string" ? actor : undefined;
            const owner = principal === undefined ? {} : { owner: principal };
            const text = (name: string) => args[name] as string;
            const optionalText = (name: string) =>
                typeof args[name] === "string" ? (args[name] as string) : undefined;
            return yield* Effect.gen(function* () {
                switch (name) {
                    case "beginAuthorization":
                        return yield* connect.begin({
                            applicationId: text("applicationId"),
                            principalId: principal ?? optionalText("principalId"),
                            redirectUrl: text("redirectUrl"),
                            returnUrl: optionalText("returnUrl"),
                            connectionId: optionalText("connectionId"),
                        });
                    case "completeAuthorization":
                        return {
                            connectionId: (yield* connect.complete({
                                callbackUrl: text("callbackUrl"),
                                principalId: principal ?? optionalText("principalId"),
                            })).id,
                        };
                    case "connectClientCredentials":
                        return {
                            connectionId: (yield* connect.clientCredentials({
                                properties: owner,
                                applicationId: text("applicationId"),
                                connectionId: optionalText("connectionId"),
                            })).id,
                        };
                    case "renewCredential": {
                        // An upgrade can disable automatic renewal while a
                        // previously accepted run is waiting for backoff.
                        if (!hosted && !device?.autoRefresh) return;
                        const expiresAt = args.expiresAt;
                        if (!expiresAt) return;
                        yield* connect
                            .refresh(text("connectionId"), {
                                application: text("application"),
                                expiresAt: expiresAt as import("temporal-polyfill").Temporal.Instant,
                            })
                            .pipe(
                                Effect.mapError((error) => {
                                    // A rejected machine grant has not committed a new credential.
                                    // Presenting a rotating token permanently removes retryability
                                    // from this error before it crosses the provider boundary.
                                    if (error.kind === "Provider" && error.retryable)
                                        return new BackendError({
                                            operation: "renewCredential",
                                            kind: "Unavailable",
                                            retryable: true,
                                            actionOutcome: "not-committed",
                                            message: "Credential renewal was unavailable.",
                                        });
                                    return error;
                                })
                            );
                        return;
                    }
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
                        const id = JSON.stringify(
                            hosted ? [principal, value.id, identity.userId] : [value.id, identity.userId]
                        );
                        const apiKey = yield* values
                            .encrypt(Schema.String, text("apiKey"))
                            .pipe(
                                Effect.mapError(() =>
                                    connectError("Storage", "Could not encrypt the API key.")
                                )
                            );
                        yield* store.put("ApiKeyConnection", {
                            ...owner,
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
                                if (
                                    sameSession &&
                                    (sameSession.userId !== identity.userId ||
                                        (hosted && sameSession.owner !== principal))
                                )
                                    return yield* connectError(
                                        "Forbidden",
                                        "The external session identity changed."
                                    );
                                const previous = (yield* store.load("ExternalSessionConnection", {
                                    where: and(
                                        eq(field("serviceInstance"), value.id),
                                        eq(field("userId"), identity.userId),
                                        ...(hosted ? [eq(field("owner"), principal)] : [])
                                    ),
                                    limit: 1,
                                }))[0];
                                const id =
                                    previous?.id ??
                                    JSON.stringify(
                                        hosted
                                            ? [principal, value.id, identity.userId]
                                            : [value.id, identity.userId]
                                    );
                                yield* store.put("ExternalSessionConnection", {
                                    ...owner,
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
    const mutate = Effect.fnUntraced(function* (
        store: ConnectStore,
        request: ActionRequest,
        values: ConnectCredentialValues
    ) {
        const { name } = request;
        const id = request.parameters.connectionId as string;
        switch (name) {
            case "expireCredentials": {
                yield* (yield* makeOAuthAuthority(config(store, values))).collectExpired();
                return;
            }
            case "forgetConnection":
            case "disconnectConnection":
                return yield* oauthOperations(config(store, values)).detach(id, name === "forgetConnection");
            case "forgetApiKey":
            case "disconnectApiKey": {
                const current = yield* store.get("ApiKeyConnection", id);
                if (!current) return yield* connectError("NotFound", "Connection is unavailable.");
                if (current.apiKey)
                    yield* values
                        .evict(current.apiKey)
                        .pipe(
                            Effect.mapError(() =>
                                connectError("Storage", "Credential deletion failed.", true)
                            )
                        );
                if (name === "forgetApiKey") yield* store.delete("ApiKeyConnection", id);
                else
                    yield* store.put("ApiKeyConnection", {
                        ...withoutApproval(current, hosted),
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
                else
                    yield* store.put("ExternalSessionConnection", {
                        ...withoutApproval(current, hosted),
                        status: "inactive",
                    });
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
    for (const name of connectionActions) {
        const { external, version } = connectAction(name, hosted);
        externalActions[external] = atomicActions.has(name)
            ? {
                  version,
                  mutate: (tx, request) =>
                      request.name !== name
                          ? Effect.fail(wrongAction())
                          : Effect.flatMap(credentials(tx), (values) =>
                                mutate(connectTransaction(tx), request, values).pipe(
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

        const { open, externalActions } = yield* makeOperations(options, options);
        const ir = options.ir ?? connectOntology;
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
            try: () => deviceRelease(ir, options, Object.keys(options.actionHandlers ?? {})),
            catch: () => connectBackendError(connectError("Configuration", "Invalid Connect module.")),
        });
        const {
            store,
            backend: persistence,
            activity: openActivity,
        } = yield* makeConnectPersistence(options, {
            release,
            bindings: { externalActions },
            before: options.autoRefresh?.beforeExpiryMs,
        });
        const activity = yield* openActivity;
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
        return { backend, connect, store, activity };
    },
    Effect.mapError((error) => (error instanceof BackendError ? error : connectBackendError(error)))
);
