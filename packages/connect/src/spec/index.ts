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
    objects: {
        ServiceInstance: s.objectType(
            {
                id: s.field(s.string(), { displayName: "Id" }),
                title: s.field(s.string(), { displayName: "Title" }),
                service: s.field(s.string(), { displayName: "Service" }),
                instanceUrl: s.field(s.string(), { displayName: "Instance url" }),
            },
            { pluralDisplayName: "Service instances", displayName: "Service instance", primaryKey: "id" }
        ),
        OAuthApplication: s.objectType(
            {
                id: s.field(s.string(), { displayName: "Id" }),
                title: s.field(s.string(), { displayName: "Title" }),
                serviceInstance: s.field(s.reference("ServiceInstance"), { displayName: "Service instance" }),
                flow: s.field(s.enumeration("authorization-code", "client-credentials"), {
                    displayName: "Flow",
                }),
                clientId: s.field(s.string(), { displayName: "Client id" }),
                scopes: s.field(s.optional(s.list(s.string())), { displayName: "Requested scopes" }),
                redirectUrl: s.field(s.optional(s.string()), { displayName: "Redirect URL" }),
                clientSecret: s.field(s.optional(s.encrypted(s.string())), { displayName: "Client secret" }),
                serviceAppId: s.field(s.optional(s.string()), { displayName: "Service app id" }),
                connection: s.field(s.optional(s.reference("OAuthConnection")), {
                    displayName: "Connection",
                }),
            },
            { pluralDisplayName: "OAuthApplications", displayName: "OAuth application", primaryKey: "id" }
        ),
        OAuthConnection: s.objectType(
            {
                id: s.field(s.string(), { displayName: "Id" }),
                title: s.field(s.string(), { displayName: "Title" }),
                application: s.field(s.reference("OAuthApplication"), { displayName: "Application" }),
                userId: s.field(s.optional(s.string()), { displayName: "User id" }),
                status: s.field(s.enumeration("active", "needs-auth", "inactive"), { displayName: "Status" }),
                statusReason: s.field(s.optional(s.string()), {
                    displayName: "Status reason",
                    description: "Why the connection needs a sign-in, when known.",
                }),
                accessToken: s.field(s.optional(s.encrypted(s.string())), { displayName: "Access token" }),
                accessTokenExpiresAt: s.field(s.optional(s.timestamp()), {
                    displayName: "Access token expires at",
                }),
                refreshToken: s.field(s.optional(s.encrypted(s.string())), { displayName: "Refresh token" }),
                refreshTokenExpiresAt: s.field(s.optional(s.timestamp()), {
                    displayName: "Refresh token expires at",
                }),
                grantedScopes: s.field(s.optional(s.string()), { displayName: "Granted scopes" }),
                operationId: s.field(s.optional(s.string()), { displayName: "Operation id" }),
                operationExpiresAt: s.field(s.optional(s.timestamp()), {
                    displayName: "Operation expires at",
                }),
            },
            { pluralDisplayName: "OAuthConnections", displayName: "OAuth connection", primaryKey: "id" }
        ),
        ApiKeyConnection: s.objectType(
            {
                id: s.field(s.string(), { displayName: "Id" }),
                title: s.field(s.string(), { displayName: "Title" }),
                serviceInstance: s.field(s.reference("ServiceInstance"), { displayName: "Service instance" }),
                userId: s.field(s.string(), { displayName: "User id" }),
                status: s.field(status, { displayName: "Status" }),
                statusReason: s.field(s.optional(s.string()), {
                    displayName: "Status reason",
                    description: "Why the connection needs a sign-in, when known.",
                }),
                apiKey: s.field(s.optional(s.encrypted(s.string())), { displayName: "API key" }),
                expiresAt: s.field(s.optional(s.timestamp()), { displayName: "Expires at" }),
            },
            { pluralDisplayName: "API key connections", displayName: "API key connection", primaryKey: "id" }
        ),
        ExternalSessionConnection: s.objectType(
            {
                id: s.field(s.string(), { displayName: "Id" }),
                title: s.field(s.string(), { displayName: "Title" }),
                serviceInstance: s.field(s.reference("ServiceInstance"), { displayName: "Service instance" }),
                userId: s.field(s.string(), { displayName: "User id" }),
                status: s.field(status, { displayName: "Status" }),
                statusReason: s.field(s.optional(s.string()), {
                    displayName: "Status reason",
                    description: "Why the connection needs a sign-in, when known.",
                }),
                sessionId: s.field(s.string(), { displayName: "Session id" }),
                expiresAt: s.field(s.optional(s.timestamp()), { displayName: "Expires at" }),
            },
            {
                pluralDisplayName: "External session connections",
                displayName: "External session connection",
                primaryKey: "id",
            }
        ),
        OAuthAuthorizationAttempt: s.objectType(
            {
                id: s.field(s.string(), { displayName: "Id" }),
                application: s.field(s.reference("OAuthApplication"), { displayName: "Application" }),
                principalId: s.field(s.optional(s.string()), { displayName: "Principal id" }),
                connectionId: s.field(s.string(), { displayName: "Connection id" }),
                redirectUrl: s.field(s.string(), { displayName: "Redirect url" }),
                returnUrl: s.field(s.optional(s.string()), { displayName: "Return url" }),
                codeVerifier: s.field(s.encrypted(s.string()), { displayName: "Code verifier" }),
                expiresAt: s.field(s.timestamp(), { displayName: "Expires at" }),
                status: s.field(s.enumeration("pending", "exchanging", "completed", "failed"), {
                    displayName: "Status",
                }),
            },
            {
                pluralDisplayName: "OAuthAuthorizationAttempts",
                displayName: "OAuth authorization attempt",
                primaryKey: "id",
            }
        ),
    },
    actions: {
        beginAuthorization: s.action(
            {
                applicationId: s.field(s.reference("OAuthApplication"), { displayName: "Application" }),
                principalId: s.field(s.optional(s.string()), { displayName: "Principal" }),
                redirectUrl: s.field(s.string(), { displayName: "Redirect URL" }),
                returnUrl: s.field(s.optional(s.string()), { displayName: "Return URL" }),
                connectionId: s.field(s.optional(s.reference("OAuthConnection")), {
                    displayName: "Connection",
                }),
            },
            {
                displayName: "Begin authorization",
                returnType: s.struct({
                    id: s.field(s.string(), { displayName: "Attempt" }),
                    authorizationUrl: s.field(s.string(), { displayName: "Authorization URL" }),
                }),
            }
        ),
        completeAuthorization: s.action(
            {
                callbackUrl: s.field(s.string(), { displayName: "Callback URL" }),
                principalId: s.field(s.optional(s.string()), { displayName: "Principal" }),
            },
            {
                displayName: "Complete authorization",
                returnType: s.struct({
                    connectionId: s.field(s.reference("OAuthConnection"), { displayName: "Connection" }),
                }),
            }
        ),
        connectClientCredentials: s.action(
            {
                applicationId: s.field(s.reference("OAuthApplication"), { displayName: "Application" }),
                connectionId: s.field(s.optional(s.reference("OAuthConnection")), {
                    displayName: "Connection",
                }),
            },
            {
                displayName: "Connect client credentials",
                returnType: s.struct({
                    connectionId: s.field(s.reference("OAuthConnection"), { displayName: "Connection" }),
                }),
            }
        ),
        refreshConnection: s.action(
            { connectionId: s.field(s.reference("OAuthConnection"), { displayName: "Connection" }) },
            {
                displayName: "Refresh connection",
                returnType: s.struct({
                    connectionId: s.field(s.reference("OAuthConnection"), { displayName: "Connection" }),
                }),
            }
        ),
        disconnectConnection: s.action(
            { connectionId: s.field(s.reference("OAuthConnection"), { displayName: "Connection" }) },
            { displayName: "Disconnect connection" }
        ),
        forgetConnection: s.action(
            { connectionId: s.field(s.reference("OAuthConnection"), { displayName: "Connection" }) },
            { displayName: "Forget connection" }
        ),
        connectApiKey: s.action(
            {
                serviceInstanceId: s.field(s.reference("ServiceInstance"), {
                    displayName: "Service instance",
                }),
                apiKey: s.field(s.string(), { displayName: "API key" }),
            },
            {
                displayName: "Connect API key",
                returnType: s.struct({
                    connectionId: s.field(s.reference("ApiKeyConnection"), { displayName: "Connection" }),
                }),
            }
        ),
        attachExternalSession: s.action(
            {
                serviceInstanceId: s.field(s.reference("ServiceInstance"), {
                    displayName: "Service instance",
                }),
                sessionId: s.field(s.string(), { displayName: "Session id" }),
            },
            {
                displayName: "Attach external session",
                returnType: s.struct({
                    connectionId: s.field(s.reference("ExternalSessionConnection"), {
                        displayName: "Connection",
                    }),
                }),
            }
        ),
        disconnectApiKey: s.action(
            { connectionId: s.field(s.reference("ApiKeyConnection"), { displayName: "Connection" }) },
            { displayName: "Disconnect API key" }
        ),
        forgetApiKey: s.action(
            { connectionId: s.field(s.reference("ApiKeyConnection"), { displayName: "Connection" }) },
            { displayName: "Forget API key" }
        ),
        disconnectExternalSession: s.action(
            {
                connectionId: s.field(s.reference("ExternalSessionConnection"), {
                    displayName: "Connection",
                }),
            },
            { displayName: "Disconnect external session" }
        ),
        forgetExternalSession: s.action(
            {
                connectionId: s.field(s.reference("ExternalSessionConnection"), {
                    displayName: "Connection",
                }),
            },
            { displayName: "Forget external session" }
        ),
    },
});
export type ConnectOntology = typeof connectOntology.Type;
export type ServiceInstanceRecord = ConnectOntology["objectTypes"]["ServiceInstance"];
export type OAuthApplicationRecord = ConnectOntology["objectTypes"]["OAuthApplication"];
export type OAuthConnectionRecord = ConnectOntology["objectTypes"]["OAuthConnection"];
export type ApiKeyConnectionRecord = ConnectOntology["objectTypes"]["ApiKeyConnection"];
export type ExternalSessionConnectionRecord = ConnectOntology["objectTypes"]["ExternalSessionConnection"];
export type OAuthAuthorizationAttemptRecord = ConnectOntology["objectTypes"]["OAuthAuthorizationAttempt"];
