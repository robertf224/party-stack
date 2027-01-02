import { moduleFingerprint } from "@party-stack/ontology-storage/module";
import { and, eq, field } from "@party-stack/ontology-storage/tables";
import { Clock, Effect, Schema } from "effect";
import { withoutApproval } from "./credential.js";
import { connectError } from "./errors.js";
import { makeOAuthAuthority, oauthOperations } from "./oauthAuthority.js";
import type { ServiceConnector } from "../ServiceConnector.js";
import type { ConnectSchedule } from "./maintenance.js";
import type { ConnectCredentialValues, OAuthAuthorityOptions } from "./oauthAuthority.js";
import type { ConnectStore } from "./store.js";
type ActionRequest = { name: string; parameters: Record<string, unknown> };

export type ProviderOptions = {
    readonly oauth?: OAuthAuthorityOptions["oauth"];
    readonly services?: readonly Omit<ServiceConnector, "acquire">[];
};

type Owner = Pick<OAuthAuthorityOptions, "values" | "connectionProperties"> & ConnectSchedule;
export const credentialActions = Effect.fn("Connect.credentialActions")(function* (
    options: ProviderOptions,
    device?: Owner,
    now: Effect.Effect<number> = Clock.currentTimeMillis
) {
    const hosted = !device;
    const services = new Map(options.services?.map((service) => [service.service, service]));
    if (services.size !== (options.services?.length ?? 0))
        return yield* connectError("Configuration", "Service connector names must be unique.");

    const config = (store: ConnectStore, values: ConnectCredentialValues): OAuthAuthorityOptions => ({
        values,
        hosted,
        now,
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

    const open = Effect.fnUntraced(function* (
        store: ConnectStore,
        values: ConnectCredentialValues,
        actor?: string | number
    ) {
        const connect = yield* makeOAuthAuthority(config(store, values));
        const apply = Effect.fnUntraced(function* (request: ActionRequest) {
            const { name, parameters: args } = request;
            if (hosted && (typeof actor !== "string" || actor === ""))
                return yield* connectError("Forbidden", "Expected an authenticated account.");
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
                        yield* connect.refresh(text("connectionId"), {
                            application: text("application"),
                            expiresAt: expiresAt as import("temporal-polyfill").Temporal.Instant,
                        });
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
                        if (identity.expiresAt && identity.expiresAt.epochMilliseconds <= (yield* now))
                            return yield* connectError("NeedsAuthentication", "The API key has expired.");
                        const shared = hosted && args.shared === true;
                        // A service account's personal key and an explicitly
                        // shared key may have the same upstream identity.
                        const id = JSON.stringify(
                            shared
                                ? ["shared", principal, value.id, identity.userId]
                                : hosted
                                  ? [principal, value.id, identity.userId]
                                  : [value.id, identity.userId]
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
                            ...(shared && { shared: true }),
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
                        if (identity.expiresAt && identity.expiresAt.epochMilliseconds <= (yield* now))
                            return yield* connectError(
                                "NeedsAuthentication",
                                "The external session has expired."
                            );
                        // An external session selector on a device may be an opaque
                        // local ID. A hosted session can authorize a network request.
                        // Index a stable digest and keep the actual credential encrypted.
                        const lookup = hosted ? moduleFingerprint([value.id, sessionId]) : sessionId;
                        const credential = hosted
                            ? yield* values
                                  .encrypt(Schema.String, sessionId)
                                  .pipe(
                                      Effect.mapError(() =>
                                          connectError("Storage", "Session encryption failed.")
                                      )
                                  )
                            : undefined;
                        const id = yield* store.transaction(
                            Effect.gen(function* () {
                                const sameSession = (yield* store.load("ExternalSessionConnection", {
                                    where: and(
                                        eq(field("serviceInstance"), value.id),
                                        eq(field("sessionId"), lookup)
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
                                    sessionId: lookup,
                                    ...(credential && { credential }),
                                    expiresAt: identity.expiresAt,
                                });
                                return id;
                            })
                        );
                        return { connectionId: id };
                    }
                    default:
                        return yield* connectError("Configuration", "Unknown credential operation.");
                }
            });
        });
        return { connect, apply };
    });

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
                const sessionId = hosted
                    ? current.credential
                        ? yield* values
                              .decrypt(Schema.String, current.credential)
                              .pipe(
                                  Effect.mapError(() => connectError("Storage", "Session decryption failed."))
                              )
                        : undefined
                    : current.sessionId;
                if (name === "forgetExternalSession") yield* store.delete("ExternalSessionConnection", id);
                else
                    yield* store.put("ExternalSessionConnection", {
                        ...withoutApproval(current, hosted),
                        ...(hosted && { credential: undefined }),
                        status: "inactive",
                    });
                if (!sessionId) return;
                return {
                    kind: "session" as const,
                    serviceInstance: current.serviceInstance,
                    sessionId,
                };
            }
            default:
                return yield* connectError("Configuration", "Unknown credential operation.");
        }
    });
    const cleanup = Effect.fnUntraced(function* (
        store: ConnectStore,
        values: ConnectCredentialValues,
        task: Cleanup
    ) {
        if (task.kind === "session") {
            const { value, service } = yield* instance(store, task.serviceInstance);
            if (service.disconnectExternalSession)
                yield* service.disconnectExternalSession({
                    serviceInstance: value,
                    sessionId: task.sessionId,
                });
            return;
        }
        yield* oauthOperations(config(store, values)).revoke(task);
    });
    return { open, mutate, cleanup };
});
export type Cleanup =
    | { kind: "session"; serviceInstance: string; sessionId: string }
    | NonNullable<Effect.Success<ReturnType<ReturnType<typeof oauthOperations>["detach"]>>>;
