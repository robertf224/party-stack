import { BackendError, makePropertyDecryption } from "@party-stack/ontology-backend";
import { Effect, Schema } from "effect";
import { connectOntology } from "../spec/index.js";
import { atomicActions } from "./actions.js";
import { connectError } from "./errors.js";
import { credentialActions, type ProviderOptions } from "./logic.js";
import { deviceRelease, type ConnectSchedule } from "./maintenance.js";
import { connectAction, connectionActions } from "./module.js";
import { makeConnectPersistence, connectStore, connectTransaction } from "./store.js";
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

// Local device integrations still use in-process platform credential services.
const deviceOperations = Effect.fn("Connect.deviceOperations")(function* (
    options: ProviderOptions &
        Pick<OAuthAuthorityOptions, "values" | "connectionProperties"> &
        ConnectSchedule
) {
    const logic = yield* credentialActions(options, options).pipe(Effect.mapError(connectBackendError));
    const open = (storage: OwnedStorageService) => logic.open(connectStore(storage), options.values);
    const wrongAction = () =>
        connectBackendError(
            connectError("Configuration", "Connect operation does not match the imported action.")
        );
    const externalActions: Record<string, ExternalAction & { version: string }> = {};
    for (const name of connectionActions) {
        const { external, version } = connectAction(name);
        externalActions[external] = atomicActions.has(name)
            ? {
                  version,
                  mutate: (tx, request) =>
                      request.name !== name
                          ? Effect.fail(wrongAction())
                          : logic.mutate(connectTransaction(tx), request, options.values).pipe(
                                Effect.mapError(connectBackendError),
                                Effect.map((task) =>
                                    task
                                        ? {
                                              afterCommit: (storage: OwnedStorageService) =>
                                                  logic
                                                      .cleanup(connectStore(storage), options.values, task)
                                                      .pipe(Effect.mapError(connectBackendError)),
                                          }
                                        : {}
                                )
                            ),
              }
            : {
                  version,
                  run: (storage, request) =>
                      request.name === name
                          ? Effect.flatMap(open(storage), ({ apply }) => apply(request)).pipe(
                                Effect.mapError((error) =>
                                    name === "renewCredential" && error.kind === "Provider" && error.retryable
                                        ? new BackendError({
                                              operation: name,
                                              kind: "Unavailable",
                                              retryable: true,
                                              actionOutcome: "not-committed",
                                              message: "Credential renewal was unavailable.",
                                          })
                                        : connectBackendError(error)
                                )
                            )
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

        const { open, externalActions } = yield* deviceOperations(options);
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
