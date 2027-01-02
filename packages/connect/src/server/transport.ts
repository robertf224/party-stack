import { Effect, Redacted } from "effect";
import { Temporal } from "temporal-polyfill";
import { connectError } from "../core/errors.js";
import { makeOAuthService } from "../core/oauth.js";
import type { ProviderOptions } from "../core/logic.js";
import type { ServiceInstanceRecord } from "../spec/index.js";
import type { ConnectorConfiguration, Subject } from "./contract.js";
import type { StateContext } from "@party-stack/ontology-spec";

const invalid = () => connectError("Configuration", "Unknown service or connection protocol.");
const failed = () => connectError("Provider", "Provider request failed.");
export function serviceTransport(
    config: ConnectorConfiguration,
    api: StateContext,
    now: Effect.Effect<number>
): ProviderOptions {
    const target = (item: ServiceInstanceRecord) => {
        const route = config.endpoints.find(({ instance }) => instance.id === item.id);
        if (
            !route ||
            route.instance.service !== item.service ||
            route.instance.instanceUrl !== item.instanceUrl
        )
            throw invalid();
        const { instance, slot } = route;
        const prefix = instance.instanceUrl;
        const endpoint = (path: string) => {
            const url = new URL(prefix + path);
            if (!path.startsWith("/") || !url.href.startsWith(prefix + "/") || url.hash) throw invalid();
            return url;
        };
        const send = async (
            url: URL,
            init: { headers?: HeadersInit; method?: "GET" | "POST"; body?: string }
        ) => {
            if (!url.href.startsWith(prefix + "/") || !api.env[slot]) throw invalid();
            return (await api.egress.open(api.env[slot])).fetch(url.pathname + url.search, init);
        };
        const fetch: typeof globalThis.fetch = async (input, init) => {
            const request = new Request(input, init);
            if (request.method !== "POST") throw invalid();
            // oauth4webapi provides a custom fetch hook. Do not fall through
            // to global fetch or propagate ambient cookies/forwarding headers.
            const headers = new Headers();
            for (const name of ["accept", "content-type", "authorization"]) {
                const value = request.headers.get(name);
                if (value) headers.set(name, value);
            }
            return send(new URL(request.url), {
                method: "POST",
                body: new TextDecoder().decode(await request.arrayBuffer()),
                headers,
            });
        };
        const verify = (subject: Subject, token: string, scheme = "Bearer") =>
            Effect.tryPromise({
                try: async () => {
                    const response = await send(endpoint(subject.path), {
                        headers: { authorization: scheme + " " + token },
                    });
                    if (!response.ok) {
                        await response.body?.cancel();
                        throw response.status;
                    }
                    const identity = (await response.json()) as Record<string, unknown>;
                    const get = (name?: string) => {
                        if (!name) return;
                        const result = Object.hasOwn(identity, name) ? identity[name] : undefined;
                        if (result === undefined || result === null) return;
                        if (typeof result !== "string") throw invalid();
                        return result;
                    };
                    const userId = get(subject.id ?? "sub");
                    if (!userId) throw invalid();
                    const expires = get(subject.expiresAt);
                    return {
                        userId,
                        title: get(subject.title),
                        expiresAt: expires ? Temporal.Instant.from(expires) : undefined,
                    };
                },
                catch: (code) =>
                    code === 401 || code === 403
                        ? connectError("NeedsAuthentication", "Credential rejected.")
                        : failed(),
            });
        return { instance, fetch, verify, endpoint, send };
    };
    const resolve = (item: ServiceInstanceRecord) => Effect.try({ try: () => target(item), catch: invalid });
    return {
        services: [...new Set(config.endpoints.map((e) => e.instance.service))].map((service) => ({
            service,
            oauth: Effect.fnUntraced(function* ({ application, serviceInstance }) {
                const { instance, fetch, endpoint, verify } = yield* resolve(serviceInstance);
                const oauth = instance.oauth;
                if (
                    !oauth ||
                    (application.flow === "authorization-code" && (!oauth.authorize || !oauth.identity))
                )
                    return yield* invalid();
                const secret =
                    oauth.authentication && application.clientSecret
                        ? yield* Effect.tryPromise({
                              try: () => api.encrypted.decrypt(application.clientSecret!),
                              catch: invalid,
                          })
                        : undefined;
                if (oauth.authentication && !secret) return yield* invalid();
                return makeOAuthService({
                    issuer: instance.instanceUrl,
                    clientId: application.clientId,
                    scopes: application.scopes ?? [],
                    clientAuthentication:
                        oauth.authentication && secret
                            ? { method: oauth.authentication, secret: Redacted.make(secret) }
                            : { method: "none" },
                    authorizationEndpoint: endpoint(oauth.authorize ?? oauth.token).href,
                    tokenEndpoint: endpoint(oauth.token).href,
                    revocationEndpoint: oauth.revoke ? endpoint(oauth.revoke).href : undefined,
                    now,
                    fetch,
                    resolveSubject: (token) =>
                        oauth.identity
                            ? verify(oauth.identity, token).pipe(Effect.map(({ userId }) => userId))
                            : Effect.succeed(application.clientId),
                });
            }),
            apiKey: Effect.fnUntraced(function* ({ serviceInstance, apiKey }) {
                const { instance, verify } = yield* resolve(serviceInstance);
                const auth = instance.apiKey;
                if (!auth) return yield* invalid();
                return yield* verify(auth.identity, apiKey, auth.scheme);
            }),
            externalSession: Effect.fnUntraced(function* ({ serviceInstance, sessionId }) {
                const { instance, verify } = yield* resolve(serviceInstance);
                const auth = instance.externalSession;
                if (!auth) return yield* invalid();
                return yield* verify(auth.identity, sessionId, auth.scheme);
            }),
            disconnectExternalSession: Effect.fnUntraced(function* ({ serviceInstance, sessionId }) {
                const { instance, send, endpoint } = yield* resolve(serviceInstance);
                const auth = instance.externalSession;
                if (!auth?.logout) return;
                yield* Effect.tryPromise({
                    try: async () => {
                        const res = await send(endpoint(auth.logout!), {
                            method: "POST",
                            headers: { authorization: (auth.scheme ?? "Bearer") + " " + sessionId },
                        });
                        await res.body?.cancel();
                        if (!res.ok) throw failed();
                    },
                    catch: failed,
                });
            }),
        })),
    };
}
