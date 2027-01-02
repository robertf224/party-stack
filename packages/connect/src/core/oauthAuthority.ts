import { and, eq, field, gt, lte, ne, or } from "@party-stack/ontology-storage/tables";
import { Clock, Context, Effect, Layer, Schema, Redacted } from "effect";
import * as oauth4webapi from "oauth4webapi";
import { Temporal } from "temporal-polyfill";
import { withoutApproval } from "./credential.js";
import { connectError, type ConnectError } from "./errors.js";
import type {
    ServiceInstanceRecord,
    OAuthAuthorizationAttemptRecord,
    OAuthConnectionRecord,
    OAuthApplicationRecord,
} from "../spec/index.js";
import type { ConnectStore } from "./store.js";
import type { Encrypted } from "@party-stack/ontology-spec/values";

export interface OAuthTokens {
    accessToken: string;
    accessTokenExpiresAt?: Temporal.Instant;
    refreshToken?: string;
    refreshTokenExpiresAt?: Temporal.Instant;
    grantedScopes?: string;
    userId: string;
}
export interface ConnectOAuthService {
    authorizationUrl(input: {
        state: string;
        codeChallenge: string;
        redirectUrl: string;
    }): Effect.Effect<string, ConnectError>;
    exchange(input: {
        callbackUrl: string;
        state: string;
        codeVerifier: string;
        redirectUrl: string;
    }): Effect.Effect<OAuthTokens, ConnectError>;
    refresh(refreshToken: string): Effect.Effect<OAuthTokens, ConnectError>;
    clientCredentials: Effect.Effect<OAuthTokens, ConnectError>;
    revoke?(token: string): Effect.Effect<void, ConnectError>;
}
export interface BeginAuthorization {
    applicationId: string;
    principalId?: string;
    redirectUrl: string;
    returnUrl?: string;
    connectionId?: string;
    /** Trusted application fields; reserved attempt fields always take precedence. */
    properties?: Record<string, unknown>;
}
type RefreshSelection = { readonly application: string } & (
    | { readonly expiresAt: Temporal.Instant }
    | { readonly ciphertext: string | undefined }
);
export interface OAuthAuthorityService {
    connectionForApplication(
        applicationId: string
    ): Effect.Effect<OAuthConnectionRecord | undefined, ConnectError>;
    begin(input: BeginAuthorization): Effect.Effect<{ id: string; authorizationUrl: string }, ConnectError>;
    complete(input: {
        callbackUrl: string;
        principalId?: string;
    }): Effect.Effect<OAuthConnectionRecord, ConnectError>;
    clientCredentials(input: {
        applicationId: string;
        connectionId?: string;
        properties?: Record<string, unknown>;
    }): Effect.Effect<OAuthConnectionRecord, ConnectError>;
    /** Scheduled requests compare the selected deadline while claiming the operation. */
    refresh(
        connectionId: string,
        selected?: RefreshSelection
    ): Effect.Effect<OAuthConnectionRecord, ConnectError>;
    disconnect(connectionId: string): Effect.Effect<void, ConnectError>;
    forget(connectionId: string): Effect.Effect<void, ConnectError>;
    /** Expire every credential-operation lease, so the next refresh or reconnect treats it
     * as interrupted. Only a store's sole owner may call this, at startup: any lease it finds
     * was left by a process that stopped mid-operation, not one still running.
     */
    releaseOperations(): Effect.Effect<number, ConnectError>;
    /** Indexed, bounded maintenance. Does not delete connection identities. */
    collectExpired(options?: {
        limit?: number;
    }): Effect.Effect<{ attempts: number; refreshTokens: number }, ConnectError>;
}
export interface ConnectCredentialValues {
    encrypt<A, AI>(schema: Schema.Codec<A, AI>, value: A): Effect.Effect<Encrypted<A>, unknown>;
    decrypt<A, AI>(schema: Schema.Codec<A, AI>, value: Encrypted<A>): Effect.Effect<A, unknown>;
    evict(value: Encrypted<unknown>): Effect.Effect<void, unknown>;
}
export interface OAuthAuthorityOptions {
    store: ConnectStore;
    now?: Effect.Effect<number>;
    /** A shared inventory scopes saved accounts by local owner. Each application
     * can have many connections and remains immutable across sign-ins. */
    hosted?: boolean;
    beforeExpiryMs?: number;
    values: ConnectCredentialValues;
    oauth(input: {
        application: OAuthApplicationRecord;
        serviceInstance: ServiceInstanceRecord;
    }): Effect.Effect<ConnectOAuthService, ConnectError>;
    /** Populate application ownership properties in the same commit as token storage. */
    connectionProperties?(
        attempt: OAuthAuthorizationAttemptRecord
    ): Effect.Effect<Record<string, unknown>, ConnectError>;
}
export class OAuthAuthority extends Context.Service<OAuthAuthority, OAuthAuthorityService>()(
    "@party-stack/connect/OAuthAuthority"
) {
    static readonly layer = (options: OAuthAuthorityOptions) =>
        Layer.effect(OAuthAuthority, makeOAuthAuthority(options));
}
const instant = (milliseconds: number) => Temporal.Instant.fromEpochMilliseconds(milliseconds);
export function renewalDeadline(expiresAt: Temporal.Instant, before: number, enteredAt: number) {
    const expiry = expiresAt.epochMilliseconds;
    const remaining = Math.max(0, expiry - enteredAt);
    return Math.max(0, expiry - Math.min(before, Math.floor(remaining / 2)));
}
const expired = (time: Temporal.Instant | undefined, now: number) =>
    time !== undefined && time.epochMilliseconds <= now;
const guardUrl = (value: string) =>
    Effect.try({
        try: () => {
            const url = new URL(value);
            if (
                url.protocol !== "https:" &&
                !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
            )
                throw new Error();
            return url;
        },
        catch: () => connectError("Configuration", "OAuth URLs require HTTPS (or HTTP on localhost)."),
    });

// Schemes that can execute, embed or read local content are never redirect targets.
const unsafeRedirectSchemes = new Set([
    "about:",
    "blob:",
    "data:",
    "file:",
    "filesystem:",
    "ftp:",
    "javascript:",
    "vbscript:",
    "ws:",
    "wss:",
]);
const nativeRedirect = (url: URL) =>
    /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) &&
    url.protocol !== "http:" &&
    url.protocol !== "https:" &&
    !unsafeRedirectSchemes.has(url.protocol) &&
    !url.username &&
    !url.password &&
    !url.port &&
    !url.hash;
/** Network redirects keep the HTTPS policy. A native application may instead
 * receive its callback at a custom scheme, but only at the exact redirect its
 * trusted OAuth application registration declares; callers cannot introduce one.
 */
const guardRedirectUrl = (value: string, registered: string | undefined) =>
    Effect.try({
        try: () => {
            const url = new URL(value);
            if (
                url.protocol === "https:" ||
                (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
            )
                return url;
            if (registered !== undefined && value === registered && nativeRedirect(url)) return url;
            throw new Error();
        },
        catch: () =>
            connectError(
                "Configuration",
                "OAuth redirect URLs require HTTPS, HTTP on localhost, or the application's registered native redirect."
            ),
    });
/** Callback URLs are parsed before the attempt is known; its accepted redirect
 * then decides the exact scheme, host and path. URL.origin is "null" for custom
 * schemes, so compare those parts explicitly.
 */
const sameRedirectTarget = (expected: URL, callback: URL) =>
    expected.protocol === callback.protocol &&
    expected.host === callback.host &&
    expected.pathname === callback.pathname &&
    expected.username === callback.username &&
    expected.password === callback.password;

/** Both direct device commands and module actions use the same credential
 * transaction. The returned callback uses a fresh reader after commit. No
 * bearer, token or callback is ever part of the action receipt. */
export function oauthOperations(options: OAuthAuthorityOptions) {
    const { store, values } = options;
    const read = Effect.fnUntraced(function* (id: string) {
        const record = yield* store.get("OAuthConnection", id);
        if (!record) return yield* connectError("NotFound", "Connection is unavailable.");
        return record;
    });
    const configured = Effect.fnUntraced(function* (id: string, source: ConnectStore = store) {
        const application = yield* source.get("OAuthApplication", id);
        if (!application) return yield* connectError("NotFound", "OAuth application is unavailable.");
        const serviceInstance = yield* source.get("ServiceInstance", application.serviceInstance);
        if (!serviceInstance) return yield* connectError("NotFound", "Service instance is unavailable.");
        return { application, oauth: yield* options.oauth({ application, serviceInstance }) };
    });
    const decrypt = (value: Encrypted<string>) =>
        values.decrypt(Schema.String, value).pipe(
            Effect.map(Redacted.make),
            Effect.mapError(() => connectError("Storage", "Credential decryption failed."))
        );
    const encrypt = (value: string) =>
        values
            .encrypt(Schema.String, value)
            .pipe(Effect.mapError(() => connectError("Storage", "Credential encryption failed.")));
    const evict = (value: Encrypted<string> | undefined) =>
        value
            ? values
                  .evict(value)
                  .pipe(Effect.mapError(() => connectError("Storage", "Credential deletion failed.", true)))
            : Effect.void;

    const detach = Effect.fn("Connect.detach")(function* (id: string, forget: boolean) {
        const removed = yield* store.transaction(
            Effect.gen(function* () {
                const current = forget ? yield* store.get("OAuthConnection", id) : yield* read(id);
                const token = current?.refreshToken ?? current?.accessToken;
                const plaintext = token
                    ? yield* decrypt(token).pipe(Effect.catch(() => Effect.succeed(undefined)))
                    : undefined;
                if (forget) {
                    const attempts = yield* store.load("OAuthAuthorizationAttempt", {
                        where: eq(field("connectionId"), id),
                    });
                    for (const attempt of attempts) {
                        yield* evict(attempt.codeVerifier);
                        yield* store.delete("OAuthAuthorizationAttempt", attempt.id);
                    }
                    for (const application of yield* store.load("OAuthApplication", {
                        where: eq(field("connection"), id),
                    }))
                        yield* store.put("OAuthApplication", { ...application, connection: undefined });
                    if (current) yield* store.delete("OAuthConnection", id);
                } else if (current) {
                    yield* store.put("OAuthConnection", {
                        ...withoutApproval(current, options.hosted),
                        status: "inactive",
                        operationId: undefined,
                        operationExpiresAt: undefined,
                        accessToken: undefined,
                        accessTokenExpiresAt: undefined,
                        refreshToken: undefined,
                        refreshTokenExpiresAt: undefined,
                    });
                }
                yield* evict(current?.accessToken);
                yield* evict(current?.refreshToken);
                if (current && plaintext) return { application: current.application, plaintext };
            })
        );
        if (removed)
            return {
                kind: "revoke" as const,
                application: removed.application,
                plaintext: removed.plaintext,
            };
    });
    const revoke = Effect.fnUntraced(function* (removed: Effect.Success<ReturnType<typeof detach>>) {
        if (!removed) return;
        const { oauth } = yield* configured(removed.application);
        if (oauth.revoke) yield* oauth.revoke(Redacted.value(removed.plaintext));
    });
    return { read, configured, decrypt, encrypt, evict, detach, revoke };
}

/** One credential authority, usable by both device and HTTP entry points. */
export const makeOAuthAuthority = (options: OAuthAuthorityOptions): Effect.Effect<OAuthAuthorityService> =>
    Effect.sync(() => {
        const { store } = options;
        const { read, configured, decrypt, encrypt, evict, detach, revoke } = oauthOperations(options);
        const saveTokens = Effect.fnUntraced(function* (record: OAuthConnectionRecord, tokens: OAuthTokens) {
            if (record.userId && record.userId !== tokens.userId)
                return yield* connectError(
                    "NeedsAuthentication",
                    "Provider identity changed; reconnect explicitly."
                );
            const application =
                options.hosted || options.beforeExpiryMs !== undefined
                    ? yield* store.get("OAuthApplication", record.application)
                    : undefined;
            const before = options.beforeExpiryMs ?? application?.refreshBeforeMs;
            const at = yield* options.now ?? Clock.currentTimeMillis;
            const renewAt =
                before !== undefined &&
                tokens.accessTokenExpiresAt &&
                tokens.accessTokenExpiresAt.epochMilliseconds > at &&
                (tokens.refreshToken || application?.flow === "client-credentials")
                    ? instant(renewalDeadline(tokens.accessTokenExpiresAt, before, at))
                    : undefined;
            const next: OAuthConnectionRecord = {
                ...record,
                ...((options.hosted || options.beforeExpiryMs !== undefined || "renewAt" in record) && {
                    renewAt,
                }),
                status: "active",
                statusReason: undefined,
                userId: tokens.userId,
                accessToken: yield* encrypt(tokens.accessToken),
                accessTokenExpiresAt: tokens.accessTokenExpiresAt,
                refreshToken: tokens.refreshToken ? yield* encrypt(tokens.refreshToken) : undefined,
                refreshTokenExpiresAt: tokens.refreshToken ? tokens.refreshTokenExpiresAt : undefined,
                grantedScopes: tokens.grantedScopes,
                operationId: undefined,
                operationExpiresAt: undefined,
            };
            yield* store.put("OAuthConnection", next);
            yield* evict(record.accessToken);
            yield* evict(record.refreshToken);
            return next;
        });
        const busy = Effect.fnUntraced(function* (record: OAuthConnectionRecord, recovery = false) {
            if (!record.operationId) return;
            const now = yield* options.now ?? Clock.currentTimeMillis;
            if (!expired(record.operationExpiresAt, now))
                return yield* connectError("Busy", "Connection operation is in progress.", true);
            if (recovery) return;
            // A refresh may have rotated the token before its reply was lost. Never retry blindly.
            return yield* connectError(
                "NeedsAuthentication",
                "An interrupted credential operation requires reconnection."
            );
        });
        const finish = Effect.fnUntraced(function* (record: OAuthConnectionRecord, id: string) {
            const current = yield* read(record.id);
            if (current.operationId !== id)
                return yield* connectError("Busy", "Connection changed during the credential operation.");
            return current;
        });
        const refresh = Effect.fn("Connect.refresh")(function* (
            connectionId: string,
            selected?: RefreshSelection
        ) {
            const operationId = crypto.randomUUID();
            const record = yield* store.transaction(
                Effect.gen(function* () {
                    const current = yield* read(connectionId);
                    if (
                        selected &&
                        (current.status !== "active" ||
                            current.application !== selected.application ||
                            ("expiresAt" in selected
                                ? // A queued retry can outlive the setting or grant which scheduled it.
                                  !current.accessTokenExpiresAt?.equals(selected.expiresAt) ||
                                  !expired(current.renewAt, yield* options.now ?? Clock.currentTimeMillis)
                                : current.accessToken?.ciphertext !== selected.ciphertext))
                    )
                        return current;
                    // A foreground request may retry an interrupted exchange. An unattended
                    // renewal cannot assume a provider accepts a rotated token twice.
                    if (
                        current.operationId &&
                        !expired(current.operationExpiresAt, yield* options.now ?? Clock.currentTimeMillis)
                    )
                        return yield* connectError("Busy", "Connection operation is in progress.", true);
                    if (current.status !== "active")
                        return yield* connectError("NeedsAuthentication", "Reconnect this connection.");
                    if (selected && (current.operationId || !current.refreshToken)) {
                        const app = yield* store.get("OAuthApplication", current.application);
                        if (app?.flow !== "client-credentials") {
                            // An access-only grant is still usable up to expiry.
                            if (!current.refreshToken) return current;
                            return yield* connectError(
                                "NeedsAuthentication",
                                "Verify the interrupted credential exchange before retrying."
                            );
                        }
                    }
                    const next = {
                        ...current,
                        operationId,
                        operationExpiresAt: instant((yield* options.now ?? Clock.currentTimeMillis) + 60_000),
                    };
                    yield* store.put("OAuthConnection", next);
                    return next;
                })
            );
            if (record.operationId !== operationId) return record;
            let presentedRefreshToken = false;
            const request = Effect.gen(function* () {
                const { application, oauth } = yield* configured(record.application);
                let tokens: OAuthTokens;
                if (application.flow === "client-credentials") tokens = yield* oauth.clientCredentials;
                else {
                    if (
                        !record.refreshToken ||
                        expired(record.refreshTokenExpiresAt, yield* options.now ?? Clock.currentTimeMillis)
                    )
                        return yield* connectError(
                            "NeedsAuthentication",
                            "Refresh credentials are unavailable or expired."
                        );
                    const refreshToken = yield* decrypt(record.refreshToken);
                    presentedRefreshToken = true;
                    tokens = yield* oauth.refresh(Redacted.value(refreshToken));
                    if (!tokens.refreshToken)
                        tokens = {
                            ...tokens,
                            refreshToken: Redacted.value(refreshToken),
                            refreshTokenExpiresAt: record.refreshTokenExpiresAt,
                        };
                }
                return yield* store.transaction(
                    Effect.gen(function* () {
                        const current = yield* finish(record, operationId);
                        return yield* saveTokens(current, tokens);
                    })
                );
            }).pipe(
                Effect.timeout(45_000),
                // A slow network is not a rejection: keep the saved token and try again later.
                Effect.catchTag("TimeoutError", () =>
                    Effect.fail(connectError("Provider", "Credential exchange timed out.", true))
                )
            );
            return yield* request.pipe(
                Effect.catch((error) =>
                    store
                        .transaction(
                            Effect.gen(function* () {
                                const current = yield* finish(record, operationId);
                                if (error.kind === "NeedsAuthentication") {
                                    yield* evict(current.refreshToken);
                                    yield* store.put("OAuthConnection", {
                                        ...current,
                                        refreshToken: undefined,
                                        refreshTokenExpiresAt: undefined,
                                        status: "needs-auth",
                                        statusReason: error.message,
                                        operationId: undefined,
                                        operationExpiresAt: undefined,
                                    });
                                } else if (selected && presentedRefreshToken) {
                                    // The provider may already have rotated the credential.
                                    // Keep the interrupted marker across crashes, including a
                                    // crash before the automation saves its failed attempt.
                                    yield* store.put("OAuthConnection", {
                                        ...current,
                                        operationExpiresAt: instant(0),
                                    });
                                } else if (error.kind !== "Storage")
                                    yield* store.put("OAuthConnection", {
                                        ...current,
                                        operationId: undefined,
                                        operationExpiresAt: undefined,
                                    });
                            })
                        )
                        .pipe(
                            Effect.andThen(
                                error.kind === "NeedsAuthentication"
                                    ? Effect.logWarning("Connection needs a sign-in", {
                                          connection: record.id,
                                          reason: error.message,
                                      })
                                    : Effect.logWarning("Connection refresh failed; keeping the session", {
                                          connection: record.id,
                                          reason: error.message,
                                      })
                            ),
                            Effect.andThen(
                                Effect.fail(
                                    selected && presentedRefreshToken && error.retryable
                                        ? connectError(error.kind, error.message, false)
                                        : error
                                )
                            )
                        )
                )
            );
        });
        return OAuthAuthority.of({
            connectionForApplication: Effect.fn("Connect.connectionForApplication")(function* (
                applicationId: string
            ) {
                const application = yield* store.get("OAuthApplication", applicationId);
                if (!application) return yield* connectError("NotFound", "OAuth application is unavailable.");
                if (!application.connection) return;
                const connection = yield* read(application.connection);
                if (connection.application !== applicationId)
                    return yield* connectError(
                        "Configuration",
                        "OAuth application points to a connection belonging to another application."
                    );
                return connection;
            }),
            begin: Effect.fn("Connect.begin")(function* (input: BeginAuthorization) {
                if (input.returnUrl) yield* guardUrl(input.returnUrl);
                const { application, oauth } = yield* configured(input.applicationId);
                yield* guardRedirectUrl(input.redirectUrl, application.redirectUrl);
                if (application.redirectUrl && input.redirectUrl !== application.redirectUrl)
                    return yield* connectError(
                        "Forbidden",
                        "Redirect URL does not match the OAuth application."
                    );
                if (application.flow !== "authorization-code")
                    return yield* connectError(
                        "Configuration",
                        "This application does not support interactive authorization."
                    );
                const id = oauth4webapi.generateRandomState();
                const verifier = oauth4webapi.generateRandomCodeVerifier();
                const challenge = yield* Effect.tryPromise({
                    try: () => oauth4webapi.calculatePKCECodeChallenge(verifier),
                    catch: () => connectError("Configuration", "Could not generate PKCE challenge."),
                });
                const authorizationUrl = yield* oauth.authorizationUrl({
                    state: id,
                    codeChallenge: challenge,
                    redirectUrl: input.redirectUrl,
                });
                yield* guardUrl(authorizationUrl);
                yield* store.transaction(
                    Effect.gen(function* () {
                        if (input.connectionId) {
                            const previous = yield* read(input.connectionId);
                            if (options.hosted && previous.owner !== input.principalId)
                                return yield* connectError(
                                    "Forbidden",
                                    "Only the owner may reconnect this account."
                                );
                            if (previous.application !== input.applicationId)
                                return yield* connectError(
                                    "Forbidden",
                                    "Connection belongs to another application."
                                );
                            yield* busy(previous, true);
                        }
                        yield* store.put("OAuthAuthorizationAttempt", {
                            ...input.properties,
                            id,
                            application: input.applicationId,
                            principalId: input.principalId,
                            connectionId: input.connectionId ?? crypto.randomUUID(),
                            redirectUrl: input.redirectUrl,
                            returnUrl: input.returnUrl,
                            codeVerifier: yield* encrypt(verifier),
                            expiresAt: instant((yield* options.now ?? Clock.currentTimeMillis) + 600_000),
                            status: "pending",
                        });
                    })
                );
                return { id, authorizationUrl };
            }),
            complete: Effect.fn("Connect.complete")(function* (input: {
                callbackUrl: string;
                principalId?: string;
            }) {
                const callback = yield* Effect.try({
                    try: () => new URL(input.callbackUrl),
                    catch: () => connectError("InvalidAttempt", "Authorization callback URL is invalid."),
                });
                const id = callback.searchParams.get("state");
                if (!id)
                    return yield* connectError("InvalidAttempt", "Authorization attempt is unavailable.");
                const attempt = yield* store.transaction(
                    Effect.gen(function* () {
                        const current = yield* store.get("OAuthAuthorizationAttempt", id);
                        if (
                            !current ||
                            current.principalId !== input.principalId ||
                            expired(current.expiresAt, yield* options.now ?? Clock.currentTimeMillis)
                        )
                            return yield* connectError(
                                "InvalidAttempt",
                                "Authorization attempt is unavailable."
                            );
                        const expected = new URL(current.redirectUrl);
                        if (!sameRedirectTarget(expected, callback))
                            return yield* connectError(
                                "InvalidAttempt",
                                "Authorization callback URL does not match."
                            );
                        if (current.status === "completed") return current;
                        if (current.status !== "pending")
                            return yield* connectError(
                                "InvalidAttempt",
                                "Authorization attempt was already consumed; start again."
                            );
                        yield* store.put("OAuthAuthorizationAttempt", { ...current, status: "exchanging" });
                        return current;
                    })
                );
                if (attempt.status === "completed") {
                    if (!attempt.connectionId)
                        return yield* connectError(
                            "InvalidAttempt",
                            "Completed authorization has no connection."
                        );
                    return yield* read(attempt.connectionId);
                }
                const exchange = Effect.gen(function* () {
                    const { application, oauth } = yield* configured(attempt.application);
                    const tokens = yield* oauth.exchange({
                        callbackUrl: input.callbackUrl,
                        state: id,
                        redirectUrl: attempt.redirectUrl,
                        codeVerifier: Redacted.value(yield* decrypt(attempt.codeVerifier)),
                    });
                    const extra = options.connectionProperties
                        ? yield* options.connectionProperties(attempt)
                        : {};
                    return yield* store.transaction(
                        Effect.gen(function* () {
                            const claimed = yield* store.get("OAuthAuthorizationAttempt", id);
                            if (!claimed || claimed.status !== "exchanging")
                                return yield* connectError(
                                    "InvalidAttempt",
                                    "Authorization attempt is no longer available."
                                );
                            const requested = yield* store.get("OAuthConnection", attempt.connectionId);
                            const matches = requested
                                ? []
                                : yield* store.load("OAuthConnection", {
                                      where: and(
                                          eq(field("application"), attempt.application),
                                          eq(field("userId"), tokens.userId)
                                      ),
                                  });
                            // Trusted application ownership fields participate in reuse;
                            // two projects/principals can still keep separate bindings.
                            const reusable = matches.find((row) =>
                                Object.entries(extra).every(
                                    ([name, value]) =>
                                        JSON.stringify((row as Record<string, unknown>)[name]) ===
                                        JSON.stringify(value)
                                )
                            );
                            const connectionId = requested?.id ?? reusable?.id ?? attempt.connectionId;
                            const current = yield* store.get("OAuthConnection", connectionId);
                            if (current) {
                                if (options.hosted && current.owner !== attempt.principalId)
                                    return yield* connectError(
                                        "Forbidden",
                                        "The account owner changed during sign-in."
                                    );
                                if (current.application !== attempt.application)
                                    return yield* connectError(
                                        "Forbidden",
                                        "Connection belongs to another application."
                                    );
                            }
                            // A completed login supersedes an in-flight refresh. Clearing
                            // operationId fences its late result in finish().
                            const next = yield* saveTokens(
                                {
                                    ...extra,
                                    ...withoutApproval(current, options.hosted),
                                    id: connectionId,
                                    application: attempt.application,
                                    title: current?.title ?? application.title,
                                    status: "active",
                                },
                                tokens
                            );
                            const latestConnector = yield* store.get("OAuthApplication", application.id);
                            if (!latestConnector)
                                return yield* connectError("NotFound", "OAuth application is unavailable.");
                            if (!options.hosted)
                                yield* store.put("OAuthApplication", {
                                    ...latestConnector,
                                    connection: next.id,
                                });
                            yield* store.put("OAuthAuthorizationAttempt", {
                                ...attempt,
                                connectionId: next.id,
                                status: "completed",
                            });
                            yield* evict(attempt.codeVerifier);
                            return next;
                        })
                    );
                }).pipe(
                    Effect.timeout(45_000),
                    Effect.catchTag("TimeoutError", () =>
                        Effect.fail(
                            connectError("Provider", "Authorization exchange timed out; start again.")
                        )
                    )
                );
                return yield* exchange.pipe(
                    Effect.catch((error) =>
                        Effect.andThen(
                            store.transaction(
                                Effect.gen(function* () {
                                    const claimed = yield* store.get("OAuthAuthorizationAttempt", id);
                                    if (!claimed || claimed.status !== "exchanging") return;
                                    yield* store.put("OAuthAuthorizationAttempt", {
                                        ...attempt,
                                        status: "failed",
                                    });
                                    yield* evict(attempt.codeVerifier);
                                })
                            ),
                            Effect.fail(error)
                        )
                    )
                );
            }),
            clientCredentials: Effect.fn("Connect.clientCredentials")(function* (input: {
                applicationId: string;
                connectionId?: string;
                properties?: Record<string, unknown>;
            }) {
                const { application } = yield* configured(input.applicationId);
                if (application.flow !== "client-credentials")
                    return yield* connectError(
                        "Configuration",
                        "This application does not use client credentials."
                    );
                const connectionId =
                    input.connectionId ??
                    (options.hosted
                        ? JSON.stringify(["client-credentials", application.id, input.properties?.owner])
                        : (application.connection ?? crypto.randomUUID()));
                yield* store.transaction(
                    Effect.gen(function* () {
                        const existing = yield* store.get("OAuthConnection", connectionId);
                        if (options.hosted && existing && existing.owner !== input.properties?.owner)
                            return yield* connectError(
                                "Forbidden",
                                "Only the owner may reconnect this account."
                            );
                        if (existing && existing.application !== application.id)
                            return yield* connectError(
                                "Forbidden",
                                "Connection belongs to another application."
                            );
                        // Reconnecting is how a client-credentials connection recovers from an
                        // interrupted operation, so an expired lease does not block it.
                        if (existing) yield* busy(existing, true);
                        yield* store.put("OAuthConnection", {
                            ...input.properties,
                            ...withoutApproval(existing, options.hosted),
                            id: connectionId,
                            title: existing?.title ?? application.title,
                            application: application.id,
                            status: "active",
                            statusReason: undefined,
                            operationId: undefined,
                            operationExpiresAt: undefined,
                        });
                        const latest = yield* store.get("OAuthApplication", application.id);
                        if (!latest)
                            return yield* connectError("NotFound", "OAuth application is unavailable.");
                        if (!options.hosted)
                            yield* store.put("OAuthApplication", { ...latest, connection: connectionId });
                    })
                );
                return yield* refresh(connectionId);
            }),
            refresh,

            disconnect: (id) => Effect.flatMap(detach(id, false), revoke),
            forget: (id) => Effect.flatMap(detach(id, true), revoke),
            releaseOperations: Effect.fn("Connect.releaseOperations")(function* () {
                return yield* store.transaction(
                    Effect.gen(function* () {
                        const held = yield* store.load("OAuthConnection", {
                            where: ne(field("operationId"), undefined),
                        });
                        for (const record of held)
                            yield* store.put("OAuthConnection", {
                                ...record,
                                operationExpiresAt: instant(0),
                            });
                        return held.length;
                    })
                );
            }),
            collectExpired: Effect.fn("Connect.collectExpired")(function* ({
                limit = 100,
            }: { limit?: number } = {}) {
                if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
                    return yield* connectError("Configuration", "GC batch size must be between 1 and 1000.");
                return yield* store.transaction(
                    Effect.gen(function* () {
                        const now = instant(yield* options.now ?? Clock.currentTimeMillis);
                        const attempts = yield* store.load("OAuthAuthorizationAttempt", {
                            where: lte(field("expiresAt"), now),
                            orderBy: [{ field: field("expiresAt") }],
                            limit,
                        });
                        for (const attempt of attempts) {
                            yield* evict(attempt.codeVerifier);
                            yield* store.delete("OAuthAuthorizationAttempt", attempt.id);
                        }
                        // Match the scheduler's two heads. A late delivery
                        // must drain its triggering row even if a full batch
                        // of older tokens was blocked behind later leases.
                        const token = field("refreshTokenExpiresAt");
                        const lease = field("operationExpiresAt");
                        const operation = field("operationId");
                        const expired = yield* store.load("OAuthConnection", {
                            where: and(
                                ne(token, undefined),
                                lte(token, now),
                                or(eq(operation, undefined), and(ne(lease, undefined), lte(lease, token)))
                            ),
                            orderBy: [{ field: token }],
                            limit,
                        });
                        const released = yield* store.load("OAuthConnection", {
                            where: and(
                                ne(token, undefined),
                                ne(operation, undefined),
                                ne(lease, undefined),
                                gt(lease, token),
                                lte(lease, now)
                            ),
                            orderBy: [{ field: lease }],
                            limit,
                        });
                        const connections = [
                            ...expired.map((record) => ({ record, at: record.refreshTokenExpiresAt! })),
                            ...released.map((record) => ({ record, at: record.operationExpiresAt! })),
                        ]
                            .sort((a, b) => Temporal.Instant.compare(a.at, b.at))
                            .slice(0, limit)
                            .map((item) => item.record);
                        for (const record of connections) {
                            yield* evict(record.refreshToken);
                            yield* store.put("OAuthConnection", {
                                ...record,
                                refreshToken: undefined,
                                refreshTokenExpiresAt: undefined,
                                status: "needs-auth",
                                statusReason: "The saved refresh token expired.",
                                operationId: undefined,
                                operationExpiresAt: undefined,
                            });
                            yield* Effect.logWarning("Connection needs a sign-in", {
                                connection: record.id,
                                reason: "The saved refresh token expired.",
                            });
                        }
                        // External sessions can be extended upstream. Revalidate
                        // them on demand instead of declaring a cached expiry final.
                        const expiredConnections = yield* store.load("ApiKeyConnection", {
                            where: and(
                                eq(field("status"), "active"),
                                ne(field("expiresAt"), undefined),
                                lte(field("expiresAt"), now)
                            ),
                            orderBy: [{ field: field("expiresAt") }],
                            limit,
                        });
                        for (const record of expiredConnections) {
                            yield* store.put("ApiKeyConnection", {
                                ...record,
                                status: "needs-auth",
                                statusReason: "The API key expired.",
                            });
                            yield* Effect.logWarning("Connection needs a sign-in", {
                                connection: record.id,
                                reason: "The API key expired.",
                            });
                        }
                        return { attempts: attempts.length, refreshTokens: connections.length };
                    })
                );
            }),
        });
    });
