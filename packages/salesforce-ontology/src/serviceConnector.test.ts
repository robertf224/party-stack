import { makeConnectManager, toWebEgress } from "@party-stack/connect";
import { connectEgress } from "@party-stack/connect/server";
import { makeEncryptedValues } from "@party-stack/ontology-storage/encrypted";
import { MemoryBlobBytesStore, Runtime } from "@party-stack/runtime";
import { makeTestRuntime } from "@party-stack/runtime/testing";
import { Effect, Schema } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { makeSalesforceServiceConnector } from "./serviceConnector.js";
import type { ServiceConnector } from "@party-stack/connect";

const serviceInstance = {
    id: "org",
    service: "salesforce",
    title: "Org",
    instanceUrl: "https://org.my.salesforce.com",
};
const oauthConnection = {
    objectType: "OAuthConnection" as const,
    value: { id: "saved", application: "app", title: "Alice", userId: "alice", status: "active" as const },
};

test("Salesforce machine OAuth uses My Domain with the encrypted client secret and no scope parameter", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const key = yield* Effect.promise(() =>
                crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])
            );
            const values = {
                ...makeEncryptedValues("salesforce-test", {
                    active: Effect.succeed({ id: "key", key }),
                    get: () => Effect.succeed(key),
                }),
                evict: () => Effect.void,
            };
            const requests: Request[] = [];
            const fetch: typeof globalThis.fetch = async (input, init) => {
                const request = new Request(input, init);
                requests.push(request.clone());
                return request.url.endsWith("/token")
                    ? Response.json({ access_token: "private-token", token_type: "Bearer" })
                    : Response.json({ user_id: "alice" });
            };
            const connector = makeSalesforceServiceConnector({
                loginUrl: "https://login.salesforce.com",
                fetch,
            });
            const oauth = yield* connector.oauth!({
                serviceInstance,
                application: {
                    id: "app",
                    title: "App",
                    serviceInstance: "org",
                    flow: "client-credentials",
                    clientId: "client",
                    scopes: ["api"],
                    clientSecret: yield* values.encrypt(Schema.String, "private-secret"),
                },
                values,
            });
            const interactive = yield* connector.oauth!({
                serviceInstance,
                application: {
                    id: "personal",
                    title: "Interactive",
                    serviceInstance: "org",
                    flow: "authorization-code",
                    clientId: "client",
                    scopes: ["api"],
                },
                values,
            });
            const url = new URL(
                yield* interactive.authorizationUrl({
                    state: "state",
                    codeChallenge: "challenge",
                    redirectUrl: "https://app.test/callback",
                })
            );
            expect(url.origin).toBe("https://login.salesforce.com");
            expect(url.searchParams.get("scope")).toBe("api");

            expect(yield* oauth.clientCredentials).toMatchObject({
                accessToken: "private-token",
                userId: "alice",
            });
            expect(requests.map((request) => request.url)).toEqual([
                "https://org.my.salesforce.com/services/oauth2/token",
                "https://org.my.salesforce.com/services/oauth2/userinfo",
            ]);
            const body = new URLSearchParams(yield* Effect.promise(() => requests[0]!.text()));
            expect(body.get("client_secret")).toBe("private-secret");
            expect(body.has("scope")).toBe(false);
            expect(requests[1]!.headers.get("authorization")).toBe("Bearer private-token");
        })
    );
});

test("API-key identity rejects missing IDs and authentication failures", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const connector = makeSalesforceServiceConnector({ fetch });
    fetch.mockResolvedValueOnce(Response.json({ user_id: "alice" }));
    expect(await Effect.runPromise(connector.apiKey!({ serviceInstance, apiKey: "key" }))).toEqual({
        userId: "alice",
    });
    fetch.mockResolvedValueOnce(Response.json({}));
    expect(
        await Effect.runPromise(Effect.result(connector.apiKey!({ serviceInstance, apiKey: "key" })))
    ).toMatchObject({ _tag: "Failure", failure: { kind: "Provider", retryable: false } });
    fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect(
        await Effect.runPromise(Effect.result(connector.apiKey!({ serviceInstance, apiKey: "key" })))
    ).toMatchObject({ _tag: "Failure", failure: { kind: "NeedsAuthentication", retryable: false } });
});

test.each(["OAuthConnection", "ApiKeyConnection"] as const)(
    "%s egress confines credentials and reports a rejected token to Connect",
    async (objectType) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const requests: Request[] = [];
                    const fetch = vi.fn((request: Request) => {
                        requests.push(request);
                        return Effect.succeed(new Response(null, { status: 401 }));
                    });
                    const connection: Parameters<ServiceConnector["acquire"]>[0]["connection"] =
                        objectType === "OAuthConnection"
                            ? oauthConnection
                            : {
                                  objectType,
                                  value: {
                                      id: "saved",
                                      serviceInstance: "org",
                                      title: "Alice",
                                      userId: "alice",
                                      status: "active",
                                  },
                              };
                    const nativeEgress = yield* makeSalesforceServiceConnector().acquire({
                        serviceInstance,
                        connection,
                        credential: Effect.succeed("original"),
                        handlers: { fetch, createWebSocket: () => Effect.die("unused") },
                    });
                    const egress = yield* toWebEgress(nativeEgress);
                    yield* Effect.promise(async () => {
                        await expect(
                            egress.fetch(new Request("https://elsewhere.test/data"))
                        ).rejects.toMatchObject({ kind: "InvalidRequest" });
                        // Connect renews the credential and retries; the connector only reports.
                        await expect(
                            egress.fetch(new Request(`${serviceInstance.instanceUrl}/data`))
                        ).rejects.toMatchObject({ kind: "Unauthenticated" });
                        expect(fetch).toHaveBeenCalledOnce();
                        expect(requests[0]!.headers.get("Authorization")).toBe("Bearer original");
                    });
                })
            )
        );
    }
);

test("egress through a saved Salesforce connection renews a rejected service token and keeps the caller's request restrictions", async () => {
    const partition = { owner: "team", namespace: "connections" };
    const requests: Request[] = [];
    let tokens = 0;
    const connector = makeSalesforceServiceConnector({
        loginUrl: "https://login.example",
        fetch: async (input, init) => {
            const request = new Request(input, init);
            if (request.url === "https://org.my.salesforce.com/services/oauth2/token") {
                const body = new URLSearchParams(await request.text());
                if (
                    body.get("grant_type") !== "client_credentials" ||
                    body.get("client_secret") !== "sample-secret"
                )
                    throw new Error("Expected client credentials.");
                return Response.json({ access_token: "access-" + ++tokens, token_type: "Bearer" });
            }
            if (request.url !== "https://org.my.salesforce.com/services/oauth2/userinfo")
                throw new Error("Unexpected identity request.");
            return Response.json({ user_id: "service-account" });
        },
    });
    // Keep the actual connector and the manager's renewal coordinator.
    // Only the two HTTP transports are synthetic.
    const api = (request: Request) =>
        Effect.sync(() => {
            requests.push(request);
            return requests.length === 1
                ? new Response(null, { status: 401 })
                : Response.json({ records: [] });
        });
    const service: ServiceConnector = {
        ...connector,
        acquire: (options) =>
            connector.acquire({
                ...options,
                handlers: { ...options.handlers, fetch: api },
            }),
    };
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const runtime = yield* makeTestRuntime({
                    ...partition,
                    blobBytes: new MemoryBlobBytesStore(),
                    encryptionKeyring: Effect.promise(async () => {
                        const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
                            "encrypt",
                            "decrypt",
                        ]);
                        return { active: Effect.succeed({ id: "key", key }), get: () => Effect.succeed(key) };
                    }),
                });
                const manager = yield* makeConnectManager({
                    startMaintenance: false,
                    services: [{ connector: service, instances: [serviceInstance] }],
                }).pipe(Effect.provideService(Runtime, runtime));
                yield* manager.store.put("OAuthApplication", {
                    id: "client",
                    title: "Service",
                    serviceInstance: serviceInstance.id,
                    flow: "client-credentials",
                    clientId: "client",
                    clientSecret: yield* manager.values.encrypt(Schema.String, "sample-secret"),
                });
                const connection = yield* manager.connect.clientCredentials({ applicationId: "client" });
                const source = { objectType: "OAuthConnection", property: "egress" } as const;
                const egress = connectEgress({
                    version: "1",
                    source,
                    instance: serviceInstance,
                    resolve: () => Effect.succeed(manager),
                });
                const grant = {
                    deployment: "site",
                    node: "inventory",
                    partition,
                    principal: { user: "operator" },
                    source: { ...source, primaryKey: connection.id },
                };
                const url =
                    serviceInstance.instanceUrl + "/services/data/v60.0/query?q=SELECT+Id+FROM+Contact";
                const response = yield* egress.fetch(
                    new Request(url, { credentials: "omit", redirect: "manual" }),
                    grant
                );
                expect(yield* Effect.promise(() => response.json())).toEqual({ records: [] });
                expect(tokens).toBe(2);
                expect(
                    requests.map((r) => [r.url, r.redirect, r.credentials, r.headers.get("authorization")])
                ).toEqual([
                    [url, "manual", "omit", "Bearer access-1"],
                    [url, "manual", "omit", "Bearer access-2"],
                ]);
            })
        )
    );
});
