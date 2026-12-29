import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "@effect/vitest";
import { connectModule } from "@party-stack/connect/server";
import * as NodeRuntime from "@party-stack/node-runtime";
import { CurrentUser } from "@party-stack/ontology-backend/policy";
import { liveQuery, materializeQuery, objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { egressProvider, makeHost, type HostOptions } from "@party-stack/ontology-host";
import { loadTrustedJavaScript } from "@party-stack/ontology-host/node";
import { eq, literal, user } from "@party-stack/ontology-spec/query/ir";
import { build } from "@party-stack/ontology-storage/module";
import { makeMemoryEncryptionKeyring, Platform, Runtime } from "@party-stack/runtime";
import { Clock, Deferred, Effect, Layer, Option, Stream } from "effect";
import { TestClock } from "effect/testing";
import { Temporal } from "temporal-polyfill";
import { makeOntologyReplica } from "./live/OntologyReplica.js";

const installer = { user: "installer" };
const session = { credential: Symbol() };
const testHost = (providers: HostOptions["providers"]) =>
    makeHost({
        providers,
        loadJavaScript: loadTrustedJavaScript,
        installation: {
            authenticate: (credential: symbol) =>
                Effect.succeed(credential === session.credential ? installer.user : undefined),
            authorize: () => Effect.succeed(true),
        },
    });
const { connections, activity: runHistory } = connectModule({
    serviceUser: installer.user,
    manage: eq(user(), literal("operator")),
    use: literal(true),
    instances: [
        {
            id: "crm",
            title: "Demo",
            service: "demo",
            instanceUrl: "https://crm.example.test",
            oauth: { token: "/token", authentication: "client_secret_post" },
        },
    ],
    applications: [
        {
            id: "sync",
            title: "Service",
            serviceInstance: "crm",
            clientId: "demo",
            flow: "client-credentials",
            refreshBeforeMs: 1000,
        },
    ],
});

it.effect(
    "a cold SQLite host renews under the installer when a different account opens it after the deadline",
    ({ expect }) =>
        Effect.gen(function* () {
            const dataDirectory = yield* Effect.acquireRelease(
                Effect.sync(() => mkdtempSync(join(tmpdir(), "connect-renewal-"))),
                (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true }))
            );
            // Keep only the test key across activations. No system keyring access.
            const encryptionKeyring = yield* makeMemoryEncryptionKeyring();
            const platform = Platform.layer(
                Layer.effect(
                    Runtime,
                    NodeRuntime.make({ dataDirectory }).pipe(
                        Effect.map((runtime) => ({ ...runtime, encryptionKeyring }))
                    )
                )
            );
            const secret = "demo-oauth-must-never-reach-disk";
            const calls: unknown[] = [];
            const renewed = yield* Deferred.make<void>();
            const open = (at: number) =>
                Effect.gen(function* () {
                    yield* TestClock.setTime(at);
                    const host = yield* testHost([
                        egressProvider("crm", {
                            origin: "https://crm.example.test",
                            version: "1",
                            fetch: (request) =>
                                Effect.gen(function* () {
                                    expect(request.url).toBe("https://crm.example.test/token");
                                    const body = yield* Effect.promise(() => request.arrayBuffer());
                                    expect(
                                        new URLSearchParams(new TextDecoder().decode(body)).get(
                                            "client_secret"
                                        )
                                    ).toBe(secret);
                                    const time = yield* Clock.currentTimeMillis;
                                    calls.push([yield* CurrentUser, time]);
                                    if (calls.length === 2) yield* Deferred.succeed(renewed, undefined);
                                    return Response.json({
                                        token_type: "Bearer",
                                        expires_in: 10,
                                        access_token: "private-" + time,
                                    });
                                }),
                        }),
                    ]);
                    if (!at) yield* host.deploy("crm", build(connections), session);
                    const binding = yield* host.bind("crm", connections.ontology);
                    if (at) {
                        const other = yield* binding.get({ user: "member" });
                        expect((yield* other.backend.query(objectSubset("OAuthConnection"))).rows).toEqual(
                            []
                        );
                        if (at >= 9000) yield* Deferred.await(renewed);
                    }
                    const admin = yield* binding.get({ user: "operator" });
                    if (!at) {
                        const settings = { id: "operator-app", ir: admin.ir, context: { user: "operator" } };
                        const started = yield* Deferred.make<void>();
                        yield* Effect.scoped(
                            Effect.gen(function* () {
                                const client = yield* makeOntologyReplica<typeof connections.ontology.Type>({
                                    ...settings,
                                    backend: {
                                        ...admin.backend,
                                        applyAction: () =>
                                            Deferred.succeed(started, undefined).pipe(
                                                Effect.andThen(Effect.never)
                                            ),
                                    },
                                });
                                // Only the declared secret can be sealed. These invalid
                                // Effect calls are lazy and never send an RPC.
                                // @ts-expect-error the application ID is a plain string
                                client.encrypt("configureOAuthSecret", "applicationId", secret);
                                // @ts-expect-error the secret must be a string
                                client.encrypt("configureOAuthSecret", "clientSecret", 42);
                                const clientSecret = yield* Effect.promise(() =>
                                    client.view.encrypt("configureOAuthSecret", "clientSecret", secret)
                                );
                                expect(Object.keys(clientSecret)).toEqual(["ciphertext"]);
                                yield* client.actions.configureOAuthSecret.enqueue(
                                    { applicationId: "sync", clientSecret },
                                    { idempotencyKey: "seal-once" }
                                );
                                yield* Deferred.await(started);
                                const pending = yield* client.outbox.entries;
                                expect(pending).toHaveLength(1);
                                expect(JSON.stringify(pending).includes(secret)).toBe(false);
                            })
                        );
                        // A reopened replica resubmits the same sealed input. No
                        // new secret prompt or encryption happens at dispatch.
                        yield* Effect.scoped(
                            Effect.gen(function* () {
                                const client = yield* makeOntologyReplica<typeof connections.ontology.Type>({
                                    ...settings,
                                    backend: admin.backend,
                                });
                                yield* client.outbox.wait("seal-once");
                                expect(yield* client.outbox.entries).toHaveLength(0);
                            })
                        );
                        yield* admin.backend.applyAction({
                            name: "connectClientCredentials",
                            id: "link",
                            parameters: { applicationId: "sync" },
                        });
                    }
                    if (at >= 9000) {
                        const activity = yield* (yield* binding.get(installer)).openExport(
                            runHistory.ontology
                        );
                        const runs = objectDocument(objectSubset("WorkflowRun"), [
                            "action",
                            "status",
                            "requestedBy",
                        ]);
                        const result = yield* materializeQuery(
                            liveQuery(activity.backend, activity.ir, runs)
                        ).pipe(
                            Stream.filter(({ rows }) =>
                                (rows as { status: string }[]).some((row) =>
                                    ["failed", "completed", "uncertain"].includes(row.status)
                                )
                            ),
                            Stream.runHead,
                            Effect.map(Option.getOrThrow)
                        );
                        expect(result.rows).toEqual([
                            { action: "renewConnection", requestedBy: "installer", status: "completed" },
                        ]);
                    }
                    const rows = (yield* admin.backend.query(objectSubset("OAuthConnection"))).rows;
                    expect(rows).toMatchObject([
                        {
                            value: {
                                owner: "installer",
                                renewAt: Temporal.Instant.fromEpochMilliseconds(at < 9000 ? 9000 : 18200),
                            },
                        },
                    ]);
                    expect(rows[0]!.value).not.toHaveProperty("accessToken");
                }).pipe(Effect.scoped, Effect.provide(platform));

            // Close all scopes and SQLite files immediately after each request. Only
            // the first activation installs the module. The last checks for redelivery.
            yield* open(0);
            yield* open(8999);
            expect(calls).toEqual([["installer", 0]]);
            yield* open(9200);
            yield* open(9300);
            // Include the receipt table, journals, any remaining WAL files and
            // cached release artifacts. A censored query alone cannot prove this.
            const files = readdirSync(dataDirectory, { withFileTypes: true, recursive: true }).filter(
                (file) => file.isFile()
            );
            expect(files.length).toBeGreaterThan(0);
            for (const file of files) {
                const bytes = readFileSync(join(file.parentPath, file.name));
                for (const text of [secret, "private-0", "private-9200"]) {
                    expect(bytes.includes(Buffer.from(text))).toBe(false);
                    expect(bytes.includes(Buffer.from(text, "utf16le"))).toBe(false);
                }
            }
            expect(calls).toEqual([
                ["installer", 0],
                ["installer", 9200],
            ]);
        }),
    { timeout: 30_000 }
);
