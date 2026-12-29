import { implementation } from "@party-stack/ontology-spec";
import { connectOntology } from "../spec/index.js";

/** The inventory uses the same declared access paths as any other owned
 * implementation. Deploying or upgrading it pins them in one transaction. */
export const inventory = implementation({
    ontology: connectOntology,
    indexes: ({ ordered }) => ({
        applicationsByInstance: ordered("OAuthApplication", (a) => [a.serviceInstance]),
        applicationsByConnection: ordered("OAuthApplication", (a) => [a.connection]),
        connectionsByApplication: ordered("OAuthConnection", (c) => [c.application]),
        connectionsByUser: ordered("OAuthConnection", (c) => [c.userId]),
        accessDeadline: ordered("OAuthConnection", (c) => [c.accessTokenExpiresAt]),
        refreshDeadline: ordered("OAuthConnection", (c) => [c.refreshTokenExpiresAt]),
        operationDeadline: ordered("OAuthConnection", (c) => [c.operationExpiresAt]),
        attemptDeadline: ordered("OAuthAuthorizationAttempt", (a) => [a.expiresAt]),
        attemptsByApplication: ordered("OAuthAuthorizationAttempt", (a) => [a.application]),
        attemptsByConnection: ordered("OAuthAuthorizationAttempt", (a) => [a.connectionId]),
        keysByInstance: ordered("ApiKeyConnection", (k) => [k.serviceInstance]),
        keysByUser: ordered("ApiKeyConnection", (k) => [k.userId]),
        keyDeadline: ordered("ApiKeyConnection", (k) => [k.expiresAt]),
        sessionsByInstance: ordered("ExternalSessionConnection", (s) => [s.serviceInstance]),
        sessionsByUser: ordered("ExternalSessionConnection", (s) => [s.userId]),
        sessionsBySessionId: ordered("ExternalSessionConnection", (s) => [s.sessionId]),
        sessionDeadline: ordered("ExternalSessionConnection", (s) => [s.expiresAt]),
    }),
});

export const inventoryActions = connectOntology.actionTypes.map((action) => action.name);
export const connectionActions = [...inventoryActions, "expireCredentials", "renewCredential"];
/** These operations only write owner state. Any remote logout happens after
 * a successful commit. All other providers run without a storage transaction. */
export const atomicActions = new Set([
    "forgetConnection",
    "disconnectConnection",
    "forgetApiKey",
    "disconnectApiKey",
    "forgetExternalSession",
    "disconnectExternalSession",
    "expireCredentials",
]);

export const connectAction = (name: string, hosted = false) => ({
    external: (hosted ? "party-stack.connect.hosted." : "party-stack.connect.") + name,
    version: "1",
});
