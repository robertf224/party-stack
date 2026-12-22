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

/** Portable definitions. Applications may add properties/links before compiling them.
 * Connection and attempt instances are private to the credential authority.
 */
export const connectOntology = s.ontology({
    objectTypes: {
        ServiceInstance: s.objectType({
            properties: {
                id: s.property({ type: s.string(), displayName: "Id" }),
                title: s.property({ type: s.string(), displayName: "Title" }),
                service: s.property({ type: s.string(), displayName: "Service" }),
                instanceUrl: s.property({ type: s.string(), displayName: "Instance url" }),
            },
            pluralDisplayName: "Service instances",
            displayName: "Service instance",
            primaryKey: "id",
        }),
        OAuthApplication: s.objectType({
            properties: {
                id: s.property({ type: s.string(), displayName: "Id" }),
                title: s.property({ type: s.string(), displayName: "Title" }),
                serviceInstance: s.property({
                    type: s.objectReference("ServiceInstance"),
                    displayName: "Service instance",
                }),
                flow: s.property({
                    type: s.enumOf(["authorization-code", "client-credentials"]),
                    displayName: "Flow",
                }),
                clientId: s.property({ type: s.string(), displayName: "Client id" }),
                scopes: s.property({ type: s.optional(s.list(s.string())), displayName: "Requested scopes" }),
                redirectUrl: s.property({ type: s.optional(s.string()), displayName: "Redirect URL" }),
                clientSecret: s.property({
                    type: s.optional(s.encrypted(s.string())),
                    displayName: "Client secret",
                }),
                serviceAppId: s.property({ type: s.optional(s.string()), displayName: "Service app id" }),
                connection: s.property({
                    type: s.optional(s.objectReference("OAuthConnection")),
                    displayName: "Connection",
                }),
            },
            pluralDisplayName: "OAuthApplications",
            displayName: "OAuth application",
            primaryKey: "id",
        }),
        OAuthConnection: s.objectType({
            properties: {
                id: s.property({ type: s.string(), displayName: "Id" }),
                title: s.property({ type: s.string(), displayName: "Title" }),
                application: s.property({
                    type: s.objectReference("OAuthApplication"),
                    displayName: "Application",
                }),
                userId: s.property({ type: s.optional(s.string()), displayName: "User id" }),
                status: s.property({
                    type: s.enumOf(["active", "needs-auth", "inactive"]),
                    displayName: "Status",
                }),
                statusReason: s.property({
                    type: s.optional(s.string()),
                    displayName: "Status reason",
                    description: "Why the connection needs a sign-in, when known.",
                }),
                accessToken: s.property({
                    type: s.optional(s.encrypted(s.string())),
                    displayName: "Access token",
                }),
                accessTokenExpiresAt: s.property({
                    type: s.optional(s.timestamp()),
                    displayName: "Access token expires at",
                }),
                refreshToken: s.property({
                    type: s.optional(s.encrypted(s.string())),
                    displayName: "Refresh token",
                }),
                refreshTokenExpiresAt: s.property({
                    type: s.optional(s.timestamp()),
                    displayName: "Refresh token expires at",
                }),
                grantedScopes: s.property({ type: s.optional(s.string()), displayName: "Granted scopes" }),
                operationId: s.property({ type: s.optional(s.string()), displayName: "Operation id" }),
                operationExpiresAt: s.property({
                    type: s.optional(s.timestamp()),
                    displayName: "Operation expires at",
                }),
            },
            pluralDisplayName: "OAuthConnections",
            displayName: "OAuth connection",
            primaryKey: "id",
        }),
        ApiKeyConnection: s.objectType({
            properties: {
                id: s.property({ type: s.string(), displayName: "Id" }),
                title: s.property({ type: s.string(), displayName: "Title" }),
                serviceInstance: s.property({
                    type: s.objectReference("ServiceInstance"),
                    displayName: "Service instance",
                }),
                userId: s.property({ type: s.string(), displayName: "User id" }),
                status: s.property({ type: status, displayName: "Status" }),
                statusReason: s.property({
                    type: s.optional(s.string()),
                    displayName: "Status reason",
                    description: "Why the connection needs a sign-in, when known.",
                }),
                apiKey: s.property({ type: s.optional(s.encrypted(s.string())), displayName: "API key" }),
                expiresAt: s.property({ type: s.optional(s.timestamp()), displayName: "Expires at" }),
            },
            pluralDisplayName: "API key connections",
            displayName: "API key connection",
            primaryKey: "id",
        }),
        ExternalSessionConnection: s.objectType({
            properties: {
                id: s.property({ type: s.string(), displayName: "Id" }),
                title: s.property({ type: s.string(), displayName: "Title" }),
                serviceInstance: s.property({
                    type: s.objectReference("ServiceInstance"),
                    displayName: "Service instance",
                }),
                userId: s.property({ type: s.string(), displayName: "User id" }),
                status: s.property({ type: status, displayName: "Status" }),
                statusReason: s.property({
                    type: s.optional(s.string()),
                    displayName: "Status reason",
                    description: "Why the connection needs a sign-in, when known.",
                }),
                sessionId: s.property({ type: s.string(), displayName: "Session id" }),
                expiresAt: s.property({ type: s.optional(s.timestamp()), displayName: "Expires at" }),
            },
            pluralDisplayName: "External session connections",
            displayName: "External session connection",
            primaryKey: "id",
        }),
        OAuthAuthorizationAttempt: s.objectType({
            properties: {
                id: s.property({ type: s.string(), displayName: "Id" }),
                application: s.property({
                    type: s.objectReference("OAuthApplication"),
                    displayName: "Application",
                }),
                principalId: s.property({ type: s.optional(s.string()), displayName: "Principal id" }),
                connectionId: s.property({ type: s.string(), displayName: "Connection id" }),
                redirectUrl: s.property({ type: s.string(), displayName: "Redirect url" }),
                returnUrl: s.property({ type: s.optional(s.string()), displayName: "Return url" }),
                codeVerifier: s.property({ type: s.encrypted(s.string()), displayName: "Code verifier" }),
                expiresAt: s.property({ type: s.timestamp(), displayName: "Expires at" }),
                status: s.property({
                    type: s.enumOf(["pending", "exchanging", "completed", "failed"]),
                    displayName: "Status",
                }),
            },
            pluralDisplayName: "OAuthAuthorizationAttempts",
            displayName: "OAuth authorization attempt",
            primaryKey: "id",
        }),
    },
    actionTypes: {
        beginAuthorization: s.actionType({
            parameters: {
                applicationId: s.parameter({
                    type: s.objectReference("OAuthApplication"),
                    displayName: "Application",
                }),
                principalId: s.parameter({ type: s.optional(s.string()), displayName: "Principal" }),
                redirectUrl: s.parameter({ type: s.string(), displayName: "Redirect URL" }),
                returnUrl: s.parameter({ type: s.optional(s.string()), displayName: "Return URL" }),
                connectionId: s.parameter({
                    type: s.optional(s.objectReference("OAuthConnection")),
                    displayName: "Connection",
                }),
            },
            displayName: "Begin authorization",
            returnType: s.struct({
                id: s.parameter({ type: s.string(), displayName: "Attempt" }),
                authorizationUrl: s.parameter({ type: s.string(), displayName: "Authorization URL" }),
            }),
        }),
        completeAuthorization: s.actionType({
            parameters: {
                callbackUrl: s.parameter({ type: s.string(), displayName: "Callback URL" }),
                principalId: s.parameter({ type: s.optional(s.string()), displayName: "Principal" }),
            },
            displayName: "Complete authorization",
            returnType: s.struct({
                connectionId: s.parameter({
                    type: s.objectReference("OAuthConnection"),
                    displayName: "Connection",
                }),
            }),
        }),
        connectClientCredentials: s.actionType({
            parameters: {
                applicationId: s.parameter({
                    type: s.objectReference("OAuthApplication"),
                    displayName: "Application",
                }),
                connectionId: s.parameter({
                    type: s.optional(s.objectReference("OAuthConnection")),
                    displayName: "Connection",
                }),
            },
            displayName: "Connect client credentials",
            returnType: s.struct({
                connectionId: s.parameter({
                    type: s.objectReference("OAuthConnection"),
                    displayName: "Connection",
                }),
            }),
        }),
        refreshConnection: s.actionType({
            parameters: {
                connectionId: s.parameter({
                    type: s.objectReference("OAuthConnection"),
                    displayName: "Connection",
                }),
            },
            displayName: "Refresh connection",
            returnType: s.struct({
                connectionId: s.parameter({
                    type: s.objectReference("OAuthConnection"),
                    displayName: "Connection",
                }),
            }),
        }),
        disconnectConnection: s.actionType({
            parameters: {
                connectionId: s.parameter({
                    type: s.objectReference("OAuthConnection"),
                    displayName: "Connection",
                }),
            },
            displayName: "Disconnect connection",
        }),
        forgetConnection: s.actionType({
            parameters: {
                connectionId: s.parameter({
                    type: s.objectReference("OAuthConnection"),
                    displayName: "Connection",
                }),
            },
            displayName: "Forget connection",
        }),
        connectApiKey: s.actionType({
            parameters: {
                serviceInstanceId: s.parameter({
                    type: s.objectReference("ServiceInstance"),
                    displayName: "Service instance",
                }),
                apiKey: s.parameter({ type: s.string(), displayName: "API key" }),
            },
            displayName: "Connect API key",
            returnType: s.struct({
                connectionId: s.parameter({
                    type: s.objectReference("ApiKeyConnection"),
                    displayName: "Connection",
                }),
            }),
        }),
        attachExternalSession: s.actionType({
            parameters: {
                serviceInstanceId: s.parameter({
                    type: s.objectReference("ServiceInstance"),
                    displayName: "Service instance",
                }),
                sessionId: s.parameter({ type: s.string(), displayName: "Session id" }),
            },
            displayName: "Attach external session",
            returnType: s.struct({
                connectionId: s.parameter({
                    type: s.objectReference("ExternalSessionConnection"),
                    displayName: "Connection",
                }),
            }),
        }),
        disconnectApiKey: s.actionType({
            parameters: {
                connectionId: s.parameter({
                    type: s.objectReference("ApiKeyConnection"),
                    displayName: "Connection",
                }),
            },
            displayName: "Disconnect API key",
        }),
        forgetApiKey: s.actionType({
            parameters: {
                connectionId: s.parameter({
                    type: s.objectReference("ApiKeyConnection"),
                    displayName: "Connection",
                }),
            },
            displayName: "Forget API key",
        }),
        disconnectExternalSession: s.actionType({
            parameters: {
                connectionId: s.parameter({
                    type: s.objectReference("ExternalSessionConnection"),
                    displayName: "Connection",
                }),
            },
            displayName: "Disconnect external session",
        }),
        forgetExternalSession: s.actionType({
            parameters: {
                connectionId: s.parameter({
                    type: s.objectReference("ExternalSessionConnection"),
                    displayName: "Connection",
                }),
            },
            displayName: "Forget external session",
        }),
    },
});
export type ConnectOntology = typeof connectOntology.Type;
export type ServiceInstanceRecord = ConnectOntology["objectTypes"]["ServiceInstance"]["properties"];
export type OAuthApplicationRecord = ConnectOntology["objectTypes"]["OAuthApplication"]["properties"];
export type OAuthConnectionRecord = ConnectOntology["objectTypes"]["OAuthConnection"]["properties"];
export type ApiKeyConnectionRecord = ConnectOntology["objectTypes"]["ApiKeyConnection"]["properties"];
export type ExternalSessionConnectionRecord =
    ConnectOntology["objectTypes"]["ExternalSessionConnection"]["properties"];
export type OAuthAuthorizationAttemptRecord =
    ConnectOntology["objectTypes"]["OAuthAuthorizationAttempt"]["properties"];
