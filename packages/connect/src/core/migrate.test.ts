import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { Type } from "@party-stack/ontology-spec";
import { makeEncryptedValues } from "@party-stack/ontology-storage/encrypted";
import { readModuleState } from "@party-stack/ontology-storage/module";
import { makeMemoryEncryptionKeyring, MemoryBlobBytesStore } from "@party-stack/runtime";
import { makeTestRuntime } from "@party-stack/runtime/testing";
import { Effect, Exit, Schema, Scope } from "effect";
import { Temporal } from "temporal-polyfill";
import { expect, test } from "vite-plus/test";
import { connectOntology } from "../spec/index.js";
import { makeConnectPersistence } from "./store.js";

// Fixed pre-service schema: this fixture must remain independent of the new IR.
const legacyConnectOntology = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Installation",
            primaryKey: "id",
            displayName: "Installation",
            pluralDisplayName: "Installations",
            properties: [
                { name: "id", displayName: "Id", type: Type.string({}) },
                { name: "title", displayName: "Title", type: Type.string({}) },
                { name: "providerId", displayName: "Provider", type: Type.string({}) },
                { name: "instanceUrl", displayName: "URL", type: Type.string({}) },
            ],
        },
        {
            name: "OAuthConnector",
            primaryKey: "id",
            displayName: "Connector",
            pluralDisplayName: "Connectors",
            properties: [
                { name: "id", displayName: "Id", type: Type.string({}) },
                { name: "title", displayName: "Title", type: Type.string({}) },
                { name: "installation", displayName: "Installation", type: Type.string({}) },
                { name: "flow", displayName: "Flow", type: Type.string({}) },
                { name: "clientId", displayName: "Client", type: Type.string({}) },
            ],
        },
        {
            name: "OAuthConnection",
            primaryKey: "id",
            displayName: "Connection",
            pluralDisplayName: "Connections",
            properties: [
                { name: "id", displayName: "Id", type: Type.string({}) },
                { name: "title", displayName: "Title", type: Type.string({}) },
                { name: "connector", displayName: "Connector", type: Type.string({}) },
                { name: "providerSubjectId", displayName: "User", type: Type.string({}) },
                { name: "status", displayName: "Status", type: Type.string({}) },
                {
                    name: "accessToken",
                    displayName: "Access token",
                    type: Type.optional({ type: Type.encrypted({ type: Type.string({}) }) }),
                },
                {
                    name: "accessTokenExpiresAt",
                    displayName: "Expires",
                    type: Type.optional({ type: Type.timestamp({}) }),
                },
            ],
        },
    ],
};

// The version 3 schema: before connections recorded their status reason.
const withoutStatusReason = {
    ...connectOntology,
    objectTypes: connectOntology.objectTypes.map((type) => ({
        ...type,
        properties: type.properties.filter((property) => property.name !== "statusReason"),
    })),
};

test("opening the version 3 schema keeps saved credentials, and a status reason saves after it", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const runtime = yield* makeTestRuntime({
                    owner: "test",
                    namespace: "connect",
                    blobBytes: new MemoryBlobBytesStore(),
                });
                const tables = runtime.tables;
                const previous = yield* ownedFixture({
                    tables,
                    namespace: JSON.stringify(["saved", "connect", 3]),
                    ir: withoutStatusReason,
                    mutators: {},
                });
                const credential = { ciphertext: "party-stack:encrypted:existing-credential" };
                yield* previous.storage.transaction((tx) =>
                    Effect.gen(function* () {
                        yield* tx.put("ServiceInstance", {
                            id: "foundry",
                            title: "Foundry",
                            service: "foundry",
                            instanceUrl: "https://foundry.test",
                        });
                        yield* tx.put("OAuthApplication", {
                            id: "app",
                            title: "App",
                            serviceInstance: "foundry",
                            flow: "authorization-code",
                            clientId: "client",
                            scopes: ["read"],
                        });
                        yield* tx.put("OAuthConnection", {
                            id: "alice",
                            title: "Alice",
                            application: "app",
                            userId: "alice",
                            status: "active",
                            accessToken: credential,
                            refreshToken: credential,
                        });
                    })
                );
                const first = yield* Scope.fork(yield* Effect.scope);
                const upgraded = yield* makeConnectPersistence({
                    runtime,
                    namespace: "saved",
                }).pipe(Scope.provide(first));
                const connection = (yield* upgraded.store.get("OAuthConnection", "alice"))!;
                expect(connection).toMatchObject({
                    status: "active",
                    accessToken: credential,
                    refreshToken: credential,
                });
                expect(yield* upgraded.store.get("OAuthApplication", "app")).toMatchObject({
                    scopes: ["read"],
                });
                yield* upgraded.store.put("OAuthConnection", {
                    ...connection,
                    status: "needs-auth",
                    statusReason: "The provider rejected the saved credentials (invalid_grant).",
                });
                yield* Scope.close(first, Exit.void);
                const reopened = yield* makeConnectPersistence({
                    runtime,
                    namespace: "saved",
                });
                expect(yield* reopened.store.get("OAuthConnection", "alice")).toMatchObject({
                    statusReason: "The provider rejected the saved credentials (invalid_grant).",
                    refreshToken: credential,
                });
            })
        )
    );
});

test("opening the pre-scopes service schema preserves saved credentials and authorization attempts", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const runtime = yield* makeTestRuntime({
                    owner: "test",
                    namespace: "connect",
                    blobBytes: new MemoryBlobBytesStore(),
                });
                const tables = runtime.tables;
                const previousIR = {
                    ...withoutStatusReason,
                    objectTypes: withoutStatusReason.objectTypes.map((type) =>
                        type.name === "OAuthApplication"
                            ? {
                                  ...type,
                                  properties: type.properties.filter(
                                      (property) => property.name !== "scopes"
                                  ),
                              }
                            : type
                    ),
                };
                const previous = yield* ownedFixture({
                    tables,
                    namespace: JSON.stringify(["saved", "connect", 2]),
                    ir: previousIR,
                    mutators: {},
                });
                const credential = { ciphertext: "party-stack:encrypted:existing-credential" };
                const expiresAt = Temporal.Instant.fromEpochMilliseconds(2_000_000_000_000);
                yield* previous.storage.transaction((tx) =>
                    Effect.gen(function* () {
                        yield* tx.put("ServiceInstance", {
                            id: "foundry",
                            title: "Foundry",
                            service: "foundry",
                            instanceUrl: "https://foundry.test",
                        });
                        yield* tx.put("OAuthApplication", {
                            id: "app",
                            title: "App",
                            serviceInstance: "foundry",
                            flow: "authorization-code",
                            clientId: "client",
                        });
                        yield* tx.put("OAuthConnection", {
                            id: "alice",
                            title: "Alice",
                            application: "app",
                            userId: "alice",
                            status: "active",
                            accessToken: credential,
                            refreshToken: credential,
                        });
                        yield* tx.put("OAuthAuthorizationAttempt", {
                            id: "attempt",
                            application: "app",
                            connectionId: "alice",
                            codeVerifier: credential,
                            redirectUrl: "https://app.test/callback",
                            expiresAt,
                            status: "pending",
                        });
                        yield* tx.put("ApiKeyConnection", {
                            id: "key",
                            title: "Key",
                            serviceInstance: "foundry",
                            userId: "alice",
                            status: "active",
                            apiKey: credential,
                        });
                        yield* tx.put("ExternalSessionConnection", {
                            id: "session",
                            title: "Session",
                            serviceInstance: "foundry",
                            userId: "alice",
                            status: "active",
                            sessionId: "selector",
                        });
                    })
                );
                const first = yield* Scope.fork(yield* Effect.scope);
                const upgraded = yield* makeConnectPersistence({
                    runtime,
                    namespace: "saved",
                }).pipe(Scope.provide(first));
                expect(yield* upgraded.store.get("OAuthConnection", "alice")).toMatchObject({
                    userId: "alice",
                    accessToken: credential,
                    refreshToken: credential,
                });
                expect(yield* upgraded.store.get("OAuthAuthorizationAttempt", "attempt")).toMatchObject({
                    codeVerifier: credential,
                    connectionId: "alice",
                });
                expect(yield* upgraded.store.get("ApiKeyConnection", "key")).toMatchObject({
                    apiKey: credential,
                });
                expect(yield* upgraded.store.get("ExternalSessionConnection", "session")).toMatchObject({
                    sessionId: "selector",
                });
                const application = (yield* upgraded.store.get("OAuthApplication", "app"))!;
                yield* upgraded.store.put("OAuthApplication", { ...application, scopes: ["read"] });
                yield* Scope.close(first, Exit.void);
                const reopened = yield* makeConnectPersistence({
                    runtime,
                    namespace: "saved",
                });
                expect(yield* reopened.store.get("OAuthApplication", "app")).toMatchObject({
                    scopes: ["read"],
                });
                expect(yield* reopened.store.get("OAuthConnection", "alice")).toMatchObject({
                    accessToken: credential,
                });
            })
        )
    );
});

test("credential migration preserves ciphertext, identity and times and cannot replay over a new credential", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const runtime = yield* makeTestRuntime({
                    owner: "test",
                    namespace: "connect",
                    blobBytes: new MemoryBlobBytesStore(),
                });
                const tables = runtime.tables;
                const key = yield* Effect.promise(() =>
                    crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])
                );
                const values = makeEncryptedValues("legacy", {
                    active: Effect.succeed({ id: "key", key }),
                    get: () => Effect.succeed(key),
                });
                const token = yield* values.encrypt(Schema.String, "old-access");
                const expiresAt = Temporal.Instant.fromEpochMilliseconds(2_000_000_000_000);
                const legacy = yield* ownedFixture({
                    tables,
                    namespace: "legacy",
                    ir: legacyConnectOntology,
                    mutators: {},
                });
                yield* legacy.storage.transaction((tx) =>
                    Effect.gen(function* () {
                        yield* tx.put("Installation", {
                            id: "foundry",
                            title: "Foundry",
                            providerId: "foundry",
                            instanceUrl: "https://foundry.example",
                        });
                        yield* tx.put("OAuthConnector", {
                            id: "app",
                            title: "App",
                            installation: "foundry",
                            flow: "authorization-code",
                            clientId: "client",
                        });
                        yield* tx.put("OAuthConnection", {
                            id: "alice",
                            title: "Alice",
                            connector: "app",
                            providerSubjectId: "alice",
                            status: "active",
                            accessToken: token,
                            accessTokenExpiresAt: expiresAt,
                        });
                    })
                );
                const first = yield* Scope.fork(yield* Effect.scope);
                const { store } = yield* makeConnectPersistence({
                    runtime,
                    namespace: "legacy",
                }).pipe(Scope.provide(first));
                const imported = (yield* store.get("OAuthConnection", "alice"))!;
                expect(imported).toMatchObject({
                    id: "alice",
                    application: "app",
                    userId: "alice",
                    accessToken: token,
                });
                expect(imported.accessTokenExpiresAt?.epochMilliseconds).toBe(expiresAt.epochMilliseconds);
                expect(yield* values.decrypt(Schema.String, imported.accessToken!)).toBe("old-access");
                const replacement = yield* values.encrypt(Schema.String, "new-access");
                yield* store.put("OAuthConnection", { ...imported, accessToken: replacement });
                // Simulate retry after a crash between new-state commit and old-state deletion.
                yield* legacy.storage.transaction((tx) =>
                    tx.put("OAuthConnection", {
                        id: "alice",
                        title: "Alice",
                        connector: "app",
                        providerSubjectId: "alice",
                        status: "active",
                        accessToken: token,
                    })
                );
                yield* Scope.close(first, Exit.void);
                const reopened = yield* makeConnectPersistence({
                    runtime,
                    namespace: "legacy",
                });
                expect((yield* reopened.store.get("OAuthConnection", "alice"))?.accessToken).toEqual(
                    replacement
                );
            })
        )
    );
});

test("adopting the unversioned v4 inventory keeps the existing ciphertext, lease, and module generation", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const runtime = yield* makeTestRuntime({
                    owner: "test",
                    namespace: "connect",
                    blobBytes: new MemoryBlobBytesStore(),
                });
                const namespace = "saved";
                const storage = JSON.stringify([namespace, "connect", 4]);
                const values = makeEncryptedValues(namespace, yield* makeMemoryEncryptionKeyring());
                const refreshToken = yield* values.encrypt(Schema.String, "opaque-before-adoption");
                const lease = Temporal.Instant.fromEpochMilliseconds(60_000);
                const saved = {
                    id: "alice",
                    userId: "alice",
                    title: "Alice",
                    status: "active",
                    application: "app",
                    refreshToken,
                    operationId: "interrupted",
                    operationExpiresAt: lease,
                };
                yield* Effect.scoped(
                    Effect.gen(function* () {
                        const legacy = yield* ownedFixture({
                            tables: runtime.tables,
                            namespace: storage,
                            ir: connectOntology,
                            mutators: {},
                        });
                        yield* legacy.storage.transaction((tx) => tx.put("OAuthConnection", saved));
                    })
                );
                expect(yield* readModuleState(runtime.tables, storage)).toBeUndefined();
                const open = Effect.scoped(
                    Effect.gen(function* () {
                        const { backend, store } = yield* makeConnectPersistence({ runtime, namespace });
                        const connection = yield* store.get("OAuthConnection", "alice");
                        expect(connection).toMatchObject(saved);
                        expect(yield* values.decrypt(Schema.String, connection!.refreshToken!)).toBe(
                            "opaque-before-adoption"
                        );
                        const { state, changed } = backend.installation!;
                        expect(state.indexes.map((index) => index.name)).toContain("refreshDeadline");
                        expect(JSON.stringify(state)).not.toContain(refreshToken.ciphertext);
                        return { state, changed };
                    })
                );
                const adopted = yield* open;
                expect(adopted.state.adoptedRevision).toBeDefined();
                const reopened = yield* open;
                expect(reopened.changed).toBe(false);
                expect(reopened.state).toEqual(adopted.state);
            })
        )
    );
});
