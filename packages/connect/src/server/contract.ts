import { egress } from "@party-stack/ontology-spec";
import { Schema } from "effect";
const text = Schema.NonEmptyString;
const path = text.check(Schema.isPattern(/^\/(?!\/)[A-Za-z0-9._~/-]*$/));
const identity = Schema.Struct({
    path,
    id: Schema.optional(text),
    title: Schema.optional(text),
    /** Property containing an ISO instant. */
    expiresAt: Schema.optional(text),
});
export type Subject = typeof identity.Type;
const credentials = {
    identity,
    scheme: Schema.optional(text.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_.-]*$/))),
};
const service = Schema.Struct({
    id: text,
    title: text,
    service: text,
    instanceUrl: text,
    /** The default sends the same Authorization header as HTTPS. A bearer
     * subprotocol is useful for services that support browser WebSockets. */
    webSocketAuthentication: Schema.optional(Schema.Literal("bearer-subprotocol")),
    oauth: Schema.optional(
        Schema.Struct({
            authorize: Schema.optional(path),
            token: path,
            revoke: Schema.optional(path),
            /** Required for interactive OAuth. A machine client can use its client ID. */
            identity: Schema.optional(identity),
            /** Secrets are provisioned independently. */
            authentication: Schema.optional(Schema.Literals(["client_secret_post", "client_secret_basic"])),
        })
    ),
    apiKey: Schema.optional(Schema.Struct(credentials)),
    externalSession: Schema.optional(Schema.Struct({ ...credentials, logout: Schema.optional(path) })),
});
/** The public description of a reviewed HTTPS service. */
export type ConnectInstance = typeof service.Type;
export type Endpoint = { slot: string; instance: ConnectInstance };
export interface ConnectorConfiguration {
    readonly endpoints: readonly Endpoint[];
    readonly grants: Readonly<
        Record<
            string,
            {
                readonly objectType: "OAuthConnection" | "ApiKeyConnection" | "ExternalSessionConnection";
                readonly serviceInstance: string;
            }
        >
    >;
}
export function endpoint(input: ConnectInstance, i: number): Endpoint {
    let instance: ConnectInstance;
    try {
        instance = Schema.decodeUnknownSync(service, { onExcessProperty: "error" })(input);
    } catch {
        throw new TypeError("Invalid public service description.");
    }
    const { instanceUrl, oauth, externalSession, apiKey } = instance;
    const url = new URL(instanceUrl);
    if (
        url.protocol !== "https:" ||
        url.origin + (url.pathname === "/" ? "" : url.pathname) !== instanceUrl ||
        instanceUrl.endsWith("/")
    )
        throw new TypeError("Expected a canonical HTTPS service URL without a trailing slash.");
    for (const route of [
        oauth?.authorize,
        oauth?.token,
        oauth?.identity?.path,
        oauth?.revoke,
        apiKey?.identity.path,
        externalSession?.identity.path,
        externalSession?.logout,
    ]) {
        if (route) egress(url.origin, { pathPrefix: route });
    }
    return { slot: "service" + i, instance };
}
