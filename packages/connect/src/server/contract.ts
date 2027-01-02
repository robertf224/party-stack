import { patternCheck } from "@party-stack/ontology-spec";
import { egress, schema as s } from "@party-stack/ontology-spec";

const matches = (pattern: RegExp) => s.string({ checks: [patternCheck(pattern.source)] });
const text = matches(/[\s\S]/);
const path = matches(/^\/(?:[A-Za-z0-9._~-][A-Za-z0-9._~/-]*)?$/);
const identity = s.struct({
    path,
    id: s.optional(text),
    title: s.optional(text),
    /** Property containing an ISO instant. */
    expiresAt: s.optional(text),
});
export type Subject = typeof identity.Type;
const credentials = {
    identity,
    scheme: s.optional(matches(/^[A-Za-z][A-Za-z0-9_.-]*$/)),
};
export const service = s.struct({
    id: text,
    title: text,
    service: text,
    instanceUrl: text,
    /** The default sends the same Authorization header as HTTPS. A bearer
     * subprotocol is useful for services that support browser WebSockets. */
    webSocketAuthentication: s.optional(s.oneOf(["bearer-subprotocol"])),
    oauth: s.optional(
        s.struct({
            authorize: s.optional(path),
            token: path,
            revoke: s.optional(path),
            /** Required for interactive OAuth. A machine client can use its client ID. */
            identity: s.optional(identity),
            /** Secrets are provisioned independently. */
            authentication: s.optional(s.oneOf(["client_secret_post", "client_secret_basic"])),
        })
    ),
    apiKey: s.optional(s.struct(credentials)),
    externalSession: s.optional(s.struct({ ...credentials, logout: s.optional(path) })),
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
export function endpoint(instance: ConnectInstance, i: number): Endpoint {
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
