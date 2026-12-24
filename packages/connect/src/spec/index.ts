import { schema as s } from "@party-stack/ontology-spec";

const status = s.string({
    constraint: {
        kind: "enum",
        value: {
            options: [
                { value: "active", label: "Active" },
                { value: "needs-auth", label: "Needs authentication" },
                { value: "inactive", label: "Inactive" },
            ],
        },
    },
});

/** Reusable schema fragments for composing an inventory into a larger ontology.
 * These declare fields and signatures only. The credential owner supplies action
 * implementations and must keep secrets and authorization attempts private. */
export const connectSchema = {
    objectTypes: {
        ServiceInstance: s.objectType({
            properties: {
                id: { type: s.string(), displayName: "Id" },
                title: { type: s.string(), displayName: "Title" },
                service: { type: s.string(), displayName: "Service" },
                instanceUrl: { type: s.string(), displayName: "Instance url" },
            },
            pluralDisplayName: "Service instances",
            displayName: "Service instance",
            primaryKey: "id",
        }),
        OAuthApplication: s.objectType({
            properties: {
                id: { type: s.string(), displayName: "Id" },
                title: { type: s.string(), displayName: "Title" },
                serviceInstance: {
                    type: s.objectReference("ServiceInstance"),
                    displayName: "Service instance",
                },
                flow: {
                    type: s.oneOf(["authorization-code", "client-credentials"]),
                    displayName: "Flow",
                },
                clientId: { type: s.string(), displayName: "Client id" },
                scopes: { type: s.optional(s.list(s.string())), displayName: "Requested scopes" },
                redirectUrl: { type: s.optional(s.string()), displayName: "Redirect URL" },
                clientSecret: {
                    type: s.optional(s.encrypted(s.string())),
                    displayName: "Client secret",
                },
                serviceAppId: { type: s.optional(s.string()), displayName: "Service app id" },
                connection: {
                    type: s.optional(s.objectReference("OAuthConnection")),
                    displayName: "Connection",
                },
            },
            pluralDisplayName: "OAuthApplications",
            displayName: "OAuth application",
            primaryKey: "id",
        }),
        OAuthConnection: s.objectType({
            properties: {
                id: { type: s.string(), displayName: "Id" },
                title: { type: s.string(), displayName: "Title" },
                application: {
                    type: s.objectReference("OAuthApplication"),
                    displayName: "Application",
                },
                userId: { type: s.optional(s.string()), displayName: "User id" },
                status: {
                    type: s.oneOf(["active", "needs-auth", "inactive"]),
                    displayName: "Status",
                },
                statusReason: {
                    type: s.optional(s.string()),
                    displayName: "Status reason",
                    description: "Why the connection needs a sign-in, when known.",
                },
                accessToken: {
                    type: s.optional(s.encrypted(s.string())),
                    displayName: "Access token",
                },
                accessTokenExpiresAt: {
                    type: s.optional(s.timestamp()),
                    displayName: "Access token expires at",
                },
                refreshToken: {
                    type: s.optional(s.encrypted(s.string())),
                    displayName: "Refresh token",
                },
                refreshTokenExpiresAt: {
                    type: s.optional(s.timestamp()),
                    displayName: "Refresh token expires at",
                },
                grantedScopes: { type: s.optional(s.string()), displayName: "Granted scopes" },
                operationId: { type: s.optional(s.string()), displayName: "Operation id" },
                operationExpiresAt: {
                    type: s.optional(s.timestamp()),
                    displayName: "Operation expires at",
                },
            },
            pluralDisplayName: "OAuthConnections",
            displayName: "OAuth connection",
            primaryKey: "id",
        }),
        ApiKeyConnection: s.objectType({
            properties: {
                id: { type: s.string(), displayName: "Id" },
                title: { type: s.string(), displayName: "Title" },
                serviceInstance: {
                    type: s.objectReference("ServiceInstance"),
                    displayName: "Service instance",
                },
                userId: { type: s.string(), displayName: "User id" },
                status: { type: status, displayName: "Status" },
                statusReason: {
                    type: s.optional(s.string()),
                    displayName: "Status reason",
                    description: "Why the connection needs a sign-in, when known.",
                },
                apiKey: { type: s.optional(s.encrypted(s.string())), displayName: "API key" },
                expiresAt: { type: s.optional(s.timestamp()), displayName: "Expires at" },
            },
            pluralDisplayName: "API key connections",
            displayName: "API key connection",
            primaryKey: "id",
        }),
        ExternalSessionConnection: s.objectType({
            properties: {
                id: { type: s.string(), displayName: "Id" },
                title: { type: s.string(), displayName: "Title" },
                serviceInstance: {
                    type: s.objectReference("ServiceInstance"),
                    displayName: "Service instance",
                },
                userId: { type: s.string(), displayName: "User id" },
                status: { type: status, displayName: "Status" },
                statusReason: {
                    type: s.optional(s.string()),
                    displayName: "Status reason",
                    description: "Why the connection needs a sign-in, when known.",
                },
                sessionId: { type: s.string(), displayName: "Session id" },
                expiresAt: { type: s.optional(s.timestamp()), displayName: "Expires at" },
            },
            pluralDisplayName: "External session connections",
            displayName: "External session connection",
            primaryKey: "id",
        }),
        OAuthAuthorizationAttempt: s.objectType({
            properties: {
                id: { type: s.string(), displayName: "Id" },
                application: {
                    type: s.objectReference("OAuthApplication"),
                    displayName: "Application",
                },
                principalId: { type: s.optional(s.string()), displayName: "Principal id" },
                connectionId: { type: s.string(), displayName: "Connection id" },
                redirectUrl: { type: s.string(), displayName: "Redirect url" },
                returnUrl: { type: s.optional(s.string()), displayName: "Return url" },
                codeVerifier: { type: s.encrypted(s.string()), displayName: "Code verifier" },
                expiresAt: { type: s.timestamp(), displayName: "Expires at" },
                status: {
                    type: s.oneOf(["pending", "exchanging", "completed", "failed"]),
                    displayName: "Status",
                },
            },
            pluralDisplayName: "OAuthAuthorizationAttempts",
            displayName: "OAuth authorization attempt",
            primaryKey: "id",
        }),
    },
    actionTypes: {
        beginAuthorization: s.actionType({
            parameters: {
                applicationId: {
                    type: s.objectReference("OAuthApplication"),
                    displayName: "Application",
                },
                principalId: { type: s.optional(s.string()), displayName: "Principal" },
                redirectUrl: { type: s.string(), displayName: "Redirect URL" },
                returnUrl: { type: s.optional(s.string()), displayName: "Return URL" },
                connectionId: {
                    type: s.optional(s.objectReference("OAuthConnection")),
                    displayName: "Connection",
                },
            },
            displayName: "Begin authorization",
            returnType: s.struct({
                id: { type: s.string(), displayName: "Attempt" },
                authorizationUrl: { type: s.string(), displayName: "Authorization URL" },
            }),
        }),
        completeAuthorization: s.actionType({
            parameters: {
                callbackUrl: { type: s.string(), displayName: "Callback URL" },
                principalId: { type: s.optional(s.string()), displayName: "Principal" },
            },
            displayName: "Complete authorization",
            returnType: s.struct({
                connectionId: {
                    type: s.objectReference("OAuthConnection"),
                    displayName: "Connection",
                },
            }),
        }),
        connectClientCredentials: s.actionType({
            parameters: {
                applicationId: {
                    type: s.objectReference("OAuthApplication"),
                    displayName: "Application",
                },
                connectionId: {
                    type: s.optional(s.objectReference("OAuthConnection")),
                    displayName: "Connection",
                },
            },
            displayName: "Connect client credentials",
            returnType: s.struct({
                connectionId: {
                    type: s.objectReference("OAuthConnection"),
                    displayName: "Connection",
                },
            }),
        }),
        refreshConnection: s.actionType({
            parameters: {
                connectionId: {
                    type: s.objectReference("OAuthConnection"),
                    displayName: "Connection",
                },
            },
            displayName: "Refresh connection",
            returnType: s.struct({
                connectionId: {
                    type: s.objectReference("OAuthConnection"),
                    displayName: "Connection",
                },
            }),
        }),
        disconnectConnection: s.actionType({
            parameters: {
                connectionId: {
                    type: s.objectReference("OAuthConnection"),
                    displayName: "Connection",
                },
            },
            displayName: "Disconnect connection",
        }),
        forgetConnection: s.actionType({
            parameters: {
                connectionId: {
                    type: s.objectReference("OAuthConnection"),
                    displayName: "Connection",
                },
            },
            displayName: "Forget connection",
        }),
        connectApiKey: s.actionType({
            parameters: {
                serviceInstanceId: {
                    type: s.objectReference("ServiceInstance"),
                    displayName: "Service instance",
                },
                apiKey: { type: s.string(), displayName: "API key" },
            },
            displayName: "Connect API key",
            returnType: s.struct({
                connectionId: {
                    type: s.objectReference("ApiKeyConnection"),
                    displayName: "Connection",
                },
            }),
        }),
        attachExternalSession: s.actionType({
            parameters: {
                serviceInstanceId: {
                    type: s.objectReference("ServiceInstance"),
                    displayName: "Service instance",
                },
                sessionId: { type: s.string(), displayName: "Session id" },
            },
            displayName: "Attach external session",
            returnType: s.struct({
                connectionId: {
                    type: s.objectReference("ExternalSessionConnection"),
                    displayName: "Connection",
                },
            }),
        }),
        disconnectApiKey: s.actionType({
            parameters: {
                connectionId: {
                    type: s.objectReference("ApiKeyConnection"),
                    displayName: "Connection",
                },
            },
            displayName: "Disconnect API key",
        }),
        forgetApiKey: s.actionType({
            parameters: {
                connectionId: {
                    type: s.objectReference("ApiKeyConnection"),
                    displayName: "Connection",
                },
            },
            displayName: "Forget API key",
        }),
        disconnectExternalSession: s.actionType({
            parameters: {
                connectionId: {
                    type: s.objectReference("ExternalSessionConnection"),
                    displayName: "Connection",
                },
            },
            displayName: "Disconnect external session",
        }),
        forgetExternalSession: s.actionType({
            parameters: {
                connectionId: {
                    type: s.objectReference("ExternalSessionConnection"),
                    displayName: "Connection",
                },
            },
            displayName: "Forget external session",
        }),
    },
} as const;

export const connectOntology = s.ontology(connectSchema);
export type ConnectOntology = typeof connectOntology.Type;
export type ServiceInstanceRecord = ConnectOntology["objectTypes"]["ServiceInstance"]["properties"];
export type OAuthApplicationRecord = ConnectOntology["objectTypes"]["OAuthApplication"]["properties"];
export type OAuthConnectionRecord = ConnectOntology["objectTypes"]["OAuthConnection"]["properties"];
export type ApiKeyConnectionRecord = ConnectOntology["objectTypes"]["ApiKeyConnection"]["properties"];
export type ExternalSessionConnectionRecord =
    ConnectOntology["objectTypes"]["ExternalSessionConnection"]["properties"];
export type OAuthAuthorizationAttemptRecord =
    ConnectOntology["objectTypes"]["OAuthAuthorizationAttempt"]["properties"];
