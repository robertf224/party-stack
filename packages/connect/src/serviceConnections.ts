import { BackendError, classifyBackendFailure, isUnauthenticatedError } from "@party-stack/ontology-backend";
import { objectDocument } from "@party-stack/ontology-backend/query";
import * as q from "@party-stack/ontology-spec/query/ir";
import { Clock, Context, Effect, Fiber, Queue, RcMap, Schema, Stream, Schedule, Semaphore } from "effect";
import { accessTokenNeedsRefresh } from "./core/accessToken.js";
import { connectBackendError } from "./core/backend.js";
import { connectError } from "./core/errors.js";
import { createDefaultConnectionEgressHandlers } from "./createDefaultConnectionEgressHandlers.js";
import { connectOntology } from "./spec/index.js";
import type { ConnectStore } from "./core/store.js";
import type { ConnectionRef, SavedConnection, ServiceConnector } from "./ServiceConnector.js";
import type { ConnectOntology, ServiceInstanceRecord } from "./spec/index.js";
import type {
    ConnectionEgress,
    ConnectionEgressHandlers,
    ConnectionLifecycle,
    ConnectionState,
} from "./types.js";
import type { BackendEncryptedValues, OntologyBackendService } from "@party-stack/ontology-backend";

/** Scoped identity and egress for one saved connection. Cached data can reopen
 * while authentication is required; actual egress always requires active credentials.
 */
export interface ConnectionAccess {
    readonly connection: ConnectionRef;
    readonly userId: string;
    readonly serviceInstance: ServiceInstanceRecord;
    readonly egress: ConnectionEgress;
    /** Pass to the replica that syncs this connection; show apps only its monitor fields. */
    readonly authentication: ConnectionLifecycle;
}

const unavailable = (message: string) =>
    new BackendError({
        operation: "connect.acquire",
        kind: "Unauthenticated",
        retryable: false,
        message,
    });

// Observe the credential actually used by this request, including renewal. A
// later rejection must not change the status of a newer saved session.
const CredentialObserver = Context.Reference<(version: string) => void>(
    "@party-stack/connect/CredentialObserver",
    { defaultValue: () => () => {} }
);
const retryAfterRenewal = () =>
    new BackendError({
        operation: "connect.egress",
        kind: "Unavailable",
        retryable: true,
        actionOutcome: "not-committed",
        message: "The credential was renewed after the service rejected it; retry the request.",
    });
const renewalUnavailable = (cause: BackendError) =>
    new BackendError({
        operation: "connect.refresh",
        kind: "Unavailable",
        retryable: true,
        actionOutcome: "not-committed",
        message: "The credential could not be renewed yet; retry the request.",
        cause,
    });

/** Acquire saved identity and egress from ontology records. The map holds only
 * scoped access; the Connect backend remains the sole durable inventory.
 */
export const makeServiceConnections = Effect.fn("Connect.connections")(function* (options: {
    readonly backend: OntologyBackendService;
    readonly store: ConnectStore;
    readonly services: readonly ServiceConnector[];
    readonly handlers?: ConnectionEgressHandlers;
}) {
    const backend = options.backend;
    const services = new Map(options.services.map((service) => [service.service, service]));
    if (services.size !== options.services.length)
        return yield* new BackendError({
            operation: "connect.configure",
            kind: "InvalidConfiguration",
            retryable: false,
            message: "Service connector names must be unique.",
        });
    const read = Effect.fnUntraced(function* <N extends keyof ConnectOntology["objectTypes"]>(
        objectType: N,
        id: string
    ) {
        const rows = yield* backend.query({
            select: [
                q.sub("rows", {
                    from: { source: { objectType }, binding: "row" },
                    where: q.eq(q.field("row", "id"), q.literal(id)),
                    select: connectOntology.objectTypes
                        .find((type) => type.name === objectType)!
                        .properties.map((property) =>
                            q.selectField(property.name, q.field("row", property.name))
                        ),
                }),
            ],
        });
        return (rows.rows as ConnectOntology["objectTypes"][N]["properties"][])[0];
    });
    const reference = Schema.Struct({
        objectType: Schema.Literals(["OAuthConnection", "ApiKeyConnection", "ExternalSessionConnection"]),
        id: Schema.NonEmptyString,
    });
    const codec = Schema.fromJsonString(reference);
    const access = yield* RcMap.make({
        lookup: Effect.fnUntraced(function* (key: string) {
            const ref = yield* Schema.decodeUnknownEffect(codec)(key).pipe(
                Effect.mapError((cause) => classifyBackendFailure("connect.acquire", cause))
            );
            const row = yield* read(ref.objectType, ref.id);
            if (!row || row.status === "inactive" || !row.userId)
                return yield* unavailable("The selected connection is disconnected.");
            const instanceId =
                ref.objectType === "OAuthConnection"
                    ? (yield* read(
                          "OAuthApplication",
                          (row as ConnectOntology["objectTypes"]["OAuthConnection"]["properties"]).application
                      ))?.serviceInstance
                    : (
                          row as
                              | ConnectOntology["objectTypes"]["ApiKeyConnection"]["properties"]
                              | ConnectOntology["objectTypes"]["ExternalSessionConnection"]["properties"]
                      ).serviceInstance;
            const serviceInstance = instanceId ? yield* read("ServiceInstance", instanceId) : undefined;
            if (!serviceInstance)
                return yield* new BackendError({
                    operation: "connect.acquire",
                    kind: "NotFound",
                    retryable: false,
                    message: "Service instance is unavailable.",
                });
            const service = services.get(serviceInstance.service);
            if (!service)
                return yield* new BackendError({
                    operation: "connect.acquire",
                    kind: "InvalidConfiguration",
                    retryable: false,
                    message: "Service connector is unavailable.",
                });
            // The last credential decrypted, by its ciphertext. Every request reads the saved
            // connection, but decrypts only a credential it has not seen: a renewed or rotated
            // one has a new ciphertext. Decryption is slow on mobile JS engines.
            let decrypted: { readonly ciphertext: string; readonly value: string } | undefined;
            const decryptCredential = Effect.fnUntraced(function* (
                value: Parameters<BackendEncryptedValues["decrypt"]>[0],
                property: "accessToken" | "apiKey"
            ): Effect.fn.Return<string, BackendError> {
                if (decrypted?.ciphertext === value.ciphertext) return decrypted.value;
                if (!backend.encrypted)
                    return yield* new BackendError({
                        operation: "decrypt",
                        kind: "NotImplemented",
                        retryable: false,
                        message: "Connection property decryption is unavailable.",
                    });
                const result = yield* backend.encrypted.decrypt({
                    ...value,
                    source: { objectType: ref.objectType, primaryKey: ref.id, property },
                });
                const text = yield* Schema.decodeUnknownEffect(Schema.String)(result.value).pipe(
                    Effect.mapError((cause) => classifyBackendFailure("connect.credential", cause))
                );
                decrypted = { ciphertext: value.ciphertext, value: text };
                return text;
            });
            const requireAuthentication = Effect.fnUntraced(function* () {
                const current = yield* read(ref.objectType, ref.id);
                if (!current || current.status === "inactive")
                    return yield* unavailable("The selected connection is disconnected.");
                if (current.status !== "active")
                    return yield* unavailable("The selected connection requires authentication.");
                // An open connector belongs to the same account and service. A
                // credential rotation is safe, a retargeted connection must reopen.
                if (
                    current.userId !== row.userId ||
                    ("application" in current
                        ? !("application" in row) || current.application !== row.application
                        : !("serviceInstance" in row) || current.serviceInstance !== row.serviceInstance)
                )
                    return yield* unavailable("The selected connection has changed.");
                return current;
            });
            const currentCredential = Effect.fnUntraced(function* (
                renewEarly = true
            ): Effect.fn.Return<string, BackendError> {
                const current = yield* requireAuthentication();
                if (ref.objectType === "OAuthConnection") {
                    if (
                        renewEarly &&
                        accessTokenNeedsRefresh(
                            current as ConnectOntology["objectTypes"]["OAuthConnection"]["properties"],
                            yield* Clock.currentTimeMillis
                        )
                    ) {
                        // Renew a token that is about to expire through the connection's one
                        // renewal, like a rejected one. Requests queued behind it skip their own
                        // refresh once the credential changes, even when the new token is also
                        // short-lived, and share a failed attempt instead of each retrying it.
                        yield* renew(credentialGeneration);
                        return yield* currentCredential(false);
                    }
                    // This manager owns renewal, so the row read above is the one to use.
                    const accessToken = (
                        current as ConnectOntology["objectTypes"]["OAuthConnection"]["properties"]
                    ).accessToken;
                    if (!accessToken)
                        return yield* new BackendError({
                            operation: "connect.read",
                            kind: "Unauthenticated",
                            retryable: false,
                            message: "Access credentials are unavailable.",
                        });
                    return yield* decryptCredential(accessToken, "accessToken");
                }
                const expiresAt = (
                    current as
                        | ConnectOntology["objectTypes"]["ExternalSessionConnection"]["properties"]
                        | ConnectOntology["objectTypes"]["ApiKeyConnection"]["properties"]
                ).expiresAt;
                if (ref.objectType === "ExternalSessionConnection") {
                    (yield* CredentialObserver)(credentialVersion(current));
                    if (expiresAt && expiresAt.epochMilliseconds <= (yield* Clock.currentTimeMillis)) {
                        // Verify through the connection's one renewal: requests that queued for
                        // the same expired session share its answer instead of each asking again.
                        yield* renew(credentialGeneration, "expiring");
                        return yield* currentCredential();
                    }
                    return (
                        current as ConnectOntology["objectTypes"]["ExternalSessionConnection"]["properties"]
                    ).sessionId;
                }
                if (expiresAt && expiresAt.epochMilliseconds <= (yield* Clock.currentTimeMillis))
                    return yield* unavailable("The selected connection has expired.");
                const apiKey = (current as ConnectOntology["objectTypes"]["ApiKeyConnection"]["properties"])
                    .apiKey;
                if (!apiKey || !backend.encrypted) return yield* unavailable("API key is unavailable.");
                return yield* decryptCredential(apiKey, "apiKey");
            });
            let state: ConnectionState = { status: row.status };
            let fingerprint = JSON.stringify(row);
            const credentialVersion = (value: typeof row | undefined) =>
                JSON.stringify(
                    !value
                        ? null
                        : [
                              value.status,
                              value.userId,
                              "application" in value
                                  ? [
                                        value.application,
                                        value.accessToken?.ciphertext,
                                        value.refreshToken?.ciphertext,
                                        value.operationId,
                                    ]
                                  : "sessionId" in value
                                    ? [value.serviceInstance, value.sessionId, value.expiresAt]
                                    : [value.serviceInstance, value.apiKey?.ciphertext, value.expiresAt],
                          ]
                );
            const listeners = new Set<(state: ConnectionState) => void>();
            const publish = (value: ConnectionState, changedCredential = false) => {
                if (!changedCredential && JSON.stringify(state) === JSON.stringify(value)) return;
                state = value;
                for (const listener of listeners) listener(value);
            };
            // The credential itself, not bookkeeping such as an in-progress refresh marker:
            // only a new credential (or a status change) is a new activation.
            const credentialIdentity = (value: typeof row | undefined) =>
                JSON.stringify(
                    !value
                        ? null
                        : [
                              value.status,
                              value.userId,
                              "application" in value
                                  ? value.accessToken?.ciphertext
                                  : "sessionId" in value
                                    ? [value.sessionId, value.expiresAt]
                                    : [value.apiKey?.ciphertext, value.expiresAt],
                          ]
                );
            let credentialGeneration = 0;
            let credential = credentialIdentity(row);
            const install = (value: typeof row | undefined) => {
                const next = JSON.stringify(value);
                const changed = fingerprint !== next;
                fingerprint = next;
                const nextCredential = credentialIdentity(value);
                const renewed = nextCredential !== credential;
                credential = nextCredential;
                if (renewed) credentialGeneration++;
                if (changed || state.status === "error")
                    publish(
                        value?.status === "needs-auth" && value.statusReason
                            ? { status: "needs-auth", error: value.statusReason }
                            : { status: value?.status ?? "inactive" },
                        renewed
                    );
            };
            const watch =
                backend.changes?.watch ??
                backend.watch?.(
                    objectDocument({
                        from: { source: { objectType: ref.objectType }, binding: "connection" },
                        where: q.eq(q.field("connection", "id"), q.literal(ref.id)),
                    })
                );
            if (watch)
                yield* Stream.runForEach(
                    Stream.unwrap(
                        watch.pipe(
                            // Acquisition has registered and buffered the feed. Re-read
                            // after every acquisition, including a retry, before consuming hints.
                            Effect.tap(() =>
                                read(ref.objectType, ref.id).pipe(
                                    Effect.tap((value) => Effect.sync(() => install(value)))
                                )
                            )
                        )
                    ),
                    () =>
                        read(ref.objectType, ref.id).pipe(
                            Effect.tap((value) => Effect.sync(() => install(value)))
                        )
                ).pipe(
                    Effect.scoped,
                    Effect.tapError((error) =>
                        Effect.sync(() => publish({ status: "error", error: error.message }))
                    ),
                    Effect.retry({ schedule: Schedule.spaced(1000), while: (error) => error.retryable }),
                    Effect.catch((error) => Effect.logError("Connection watch stopped", error)),
                    Effect.forkScoped({ startImmediately: true })
                );
            // Supply a current value while background watch acquisition is pending;
            // the acquisition path repeats this read after registration.
            yield* read(ref.objectType, ref.id).pipe(
                Effect.tap((value) => Effect.sync(() => install(value)))
            );
            const monitor = {
                changes: Stream.callback<ConnectionState>(
                    (queue) =>
                        Effect.acquireRelease(
                            Effect.sync(() => {
                                const send = (next: ConnectionState) => {
                                    Queue.offerUnsafe(queue, next);
                                };
                                listeners.add(send);
                                send(state);
                                return send;
                            }),
                            (send) =>
                                Effect.sync(() => {
                                    listeners.delete(send);
                                })
                        ),
                    { bufferSize: 1, strategy: "sliding" }
                ),
            };
            const handlers = options.handlers ?? createDefaultConnectionEgressHandlers();
            const sockets = new Set<WebSocket>();
            const lifetime = new AbortController();
            yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                    listeners.clear();
                    lifetime.abort();
                    for (const socket of sockets) socket.close();
                    sockets.clear();
                })
            );
            const acquired = yield* service.acquire({
                connection: { objectType: ref.objectType, value: row } as SavedConnection,
                serviceInstance,
                credential: currentCredential(),
                handlers: {
                    fetch: (request) =>
                        handlers.fetch(
                            new Request(request, {
                                signal: AbortSignal.any([request.signal, lifetime.signal]),
                            })
                        ),
                    createWebSocket: Effect.fnUntraced(function* (
                        url: string | URL,
                        protocols?: string | string[]
                    ) {
                        const socket = yield* handlers.createWebSocket(url, protocols);
                        if (lifetime.signal.aborted) {
                            socket.close();
                            return yield* unavailable("The selected connection was released.");
                        }
                        sockets.add(socket);
                        socket.addEventListener("close", () => sockets.delete(socket), { once: true });
                        return socket;
                    }),
                },
            });
            const scope = yield* Effect.scope;
            const owned = <A>(work: Effect.Effect<A, BackendError>) =>
                Effect.suspend(() =>
                    scope.state._tag === "Closed"
                        ? Effect.fail(unavailable("The selected connection was released."))
                        : Effect.acquireUseRelease(Effect.forkIn(work, scope), Fiber.join, Fiber.interrupt)
                );
            // Compare and persist in one transaction: a late rejection must neither
            // pause a newer login nor resurrect a disconnected row. The ordinary
            // journal/watch path also updates account queries.
            const markNeedsAuthentication = (observed: string | undefined, reason: string) =>
                options.store
                    .transaction(
                        Effect.gen(function* () {
                            const current = yield* options.store.get(ref.objectType, ref.id);
                            if (current?.status !== "active" || credentialVersion(current) !== observed)
                                return;
                            yield* options.store.put(ref.objectType, {
                                ...current,
                                status: "needs-auth",
                                statusReason: reason,
                            });
                            yield* Effect.logWarning("Connection needs a sign-in", {
                                connection: ref.id,
                                reason,
                            });
                        })
                    )
                    .pipe(
                        Effect.mapError(connectBackendError),
                        Effect.tapError((cause) =>
                            Effect.logError("Could not save connection authentication status", cause)
                        ),
                        Effect.ignore,
                        Effect.uninterruptible
                    );
            const failed = Effect.fnUntraced(function* (error: BackendError, observed: string | undefined) {
                if (isUnauthenticatedError(error))
                    yield* markNeedsAuthentication(
                        observed,
                        "The service rejected the saved credentials. " + error.message
                    );
                return yield* error;
            });
            // Check an expired external session with its service. Runs only inside `renew`.
            const verifyExternalSession: Effect.Effect<void, BackendError> = Effect.gen(function* () {
                const selected = yield* options.store.get("ExternalSessionConnection", ref.id);
                if (
                    !selected ||
                    selected.status !== "active" ||
                    !selected.expiresAt ||
                    selected.expiresAt.epochMilliseconds > (yield* Clock.currentTimeMillis)
                )
                    return;
                if (!service.externalSession)
                    return yield* new BackendError({
                        operation: "connect.session.verify",
                        kind: "InvalidConfiguration",
                        retryable: false,
                        message: "This service cannot verify an external session.",
                    });
                (yield* CredentialObserver)(credentialVersion(selected));
                const verified = yield* Effect.result(
                    service.externalSession({
                        serviceInstance,
                        sessionId: selected.sessionId,
                    })
                );
                yield* options.store.transaction(
                    Effect.gen(function* () {
                        const latest = yield* options.store.get("ExternalSessionConnection", ref.id);
                        if (!latest || credentialVersion(latest) !== credentialVersion(selected)) return;
                        if (verified._tag === "Failure") return yield* verified.failure;
                        const identity = verified.success;
                        if (
                            identity.userId !== selected.userId ||
                            (identity.expiresAt &&
                                identity.expiresAt.epochMilliseconds <= (yield* Clock.currentTimeMillis))
                        )
                            return yield* connectError(
                                "NeedsAuthentication",
                                "The selected external session requires authentication."
                            );
                        yield* options.store.put("ExternalSessionConnection", {
                            ...latest,
                            title: identity.title ?? latest.title,
                            expiresAt: identity.expiresAt,
                        });
                    })
                );
            }).pipe(
                Effect.mapError((error) =>
                    error instanceof BackendError ? error : connectBackendError(error)
                )
            );
            const renewal = yield* Semaphore.make(1);
            // Renew the credential that was saved at `version`, once: concurrent rejections
            // of the same credential share one renewal, and a newer credential wins.
            // Rejections queued behind a renewal that failed share its failure instead of
            // each asking the provider again; a rejection after it tries again.
            let renewals = 0;
            let failedRenewal: { version: number; attempt: number; error: BackendError } | undefined;
            // `expiring` renews ahead of a rejection: an OAuth token about to expire, or an
            // external session whose saved expiry has passed.
            const renew = (version: number, reason: "rejected" | "expiring" = "rejected") =>
                Effect.suspend(() => {
                    const waitingSince = renewals;
                    return renewal.withPermit(
                        Effect.gen(function* () {
                            if (version !== credentialGeneration) return;
                            if (failedRenewal?.version === version && failedRenewal.attempt > waitingSince)
                                return yield* failedRenewal.error;
                            const current = yield* read(ref.objectType, ref.id);
                            if (current?.status !== "active") return;
                            if (ref.objectType === "ExternalSessionConnection" && reason === "expiring") {
                                const result = yield* Effect.result(verifyExternalSession);
                                install(yield* read(ref.objectType, ref.id));
                                // Whether the service rejected the session or could not check it,
                                // that is the answer for every request queued on this check.
                                if (result._tag === "Failure") {
                                    failedRenewal = { version, attempt: ++renewals, error: result.failure };
                                    return yield* result.failure;
                                }
                                renewals++;
                                return;
                            }
                            if (ref.objectType !== "OAuthConnection") {
                                yield* markNeedsAuthentication(
                                    credentialVersion(current),
                                    "The service rejected the saved credentials, and they cannot be renewed."
                                );
                                return;
                            }
                            const result = yield* Effect.result(
                                backend.applyAction({
                                    id: crypto.randomUUID(),
                                    name: "refreshConnection",
                                    parameters: { connectionId: ref.id },
                                })
                            );
                            // Publish now rather than when the row watch catches up, so a
                            // concurrent rejection of the old credential does not renew again.
                            install(yield* read(ref.objectType, ref.id));
                            // A refresh token that no longer works already moved the
                            // connection to needs-auth; anything else may succeed later.
                            if (result._tag === "Failure" && !isUnauthenticatedError(result.failure)) {
                                const error = renewalUnavailable(result.failure);
                                failedRenewal = { version, attempt: ++renewals, error };
                                return yield* error;
                            }
                            renewals++;
                        })
                    );
                });
            const egress: ConnectionEgress = {
                fetch: (input, init) =>
                    owned(
                        Effect.gen(function* () {
                            const version = credentialGeneration;
                            let observed = credentialVersion(yield* requireAuthentication());
                            const request = yield* Effect.try({
                                try: () => new Request(input, init),
                                catch: (cause) => classifyBackendFailure("connect.egress.fetch", cause),
                            });
                            // Only a request without a body is sent again after a renewal. A body
                            // can be a one-shot stream (a proxied upload); the outbox or sync
                            // retries those after the renewal instead.
                            const replay = request.body === null ? request.clone() : undefined;
                            const send = (value: Request) =>
                                acquired.fetch(value).pipe(
                                    Effect.provideService(CredentialObserver, (value) => {
                                        observed = value;
                                    })
                                );
                            const first = yield* Effect.result(send(request));
                            if (first._tag === "Success") return first.success;
                            if (
                                !isUnauthenticatedError(first.failure) ||
                                ref.objectType !== "OAuthConnection"
                            )
                                return yield* failed(first.failure, observed);
                            yield* renew(version);
                            if (state.status !== "active") return yield* first.failure;
                            if (!replay) return yield* retryAfterRenewal();
                            observed = credentialVersion(yield* requireAuthentication());
                            return yield* send(replay).pipe(Effect.catch((error) => failed(error, observed)));
                        })
                    ),
                createWebSocket: (url, protocols) =>
                    owned(
                        Effect.gen(function* () {
                            let observed = credentialVersion(yield* requireAuthentication());
                            return yield* acquired.createWebSocket(url, protocols).pipe(
                                Effect.provideService(CredentialObserver, (value) => {
                                    observed = value;
                                }),
                                Effect.catch((error) => failed(error, observed))
                            );
                        })
                    ),
            };
            const authentication: ConnectionLifecycle = {
                get state() {
                    return state;
                },
                changes: monitor.changes,
                get credentialVersion() {
                    return credentialGeneration;
                },
                refresh: renew,
            };
            return {
                connection: ref,
                userId: row.userId,
                serviceInstance: serviceInstance as ServiceInstanceRecord,
                egress,
                authentication,
            } satisfies ConnectionAccess;
        }),
    });
    return {
        acquire: (connection: ConnectionRef) => RcMap.get(access, Schema.encodeSync(codec)(connection)),
    };
});
