import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "@effect/vitest";
import { connectModule } from "@party-stack/connect/server";
import * as NodeRuntime from "@party-stack/node-runtime";
import { CurrentUser } from "@party-stack/ontology-backend/policy";
import { liveQuery, materializeQuery, objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeHost, type HostOptions } from "@party-stack/ontology-host";
import { eq, literal, user } from "@party-stack/ontology-spec/query/ir";
import { build } from "@party-stack/ontology-storage/module";
import { makeMemoryEncryptionKeyring, Platform, Runtime } from "@party-stack/runtime";
import { Clock, Deferred, Effect, Layer, Option, Stream } from "effect";
import { TestClock } from "effect/testing";
import { Temporal } from "temporal-polyfill";

const installer = { user: "installer" };
const session = { credential: Symbol() };
const testHost = (options: Omit<HostOptions, "installation">) =>
    makeHost({
        ...options,
        installation: {
            authenticate: (credential: symbol) =>
                Effect.succeed(credential === session.credential ? installer.user : undefined),
            authorize: () => Effect.succeed(true),
        },
    });
const {
    connections,
    providers,
    activity: runHistory,
} = connectModule({
    manage: eq(user(), literal(installer.user)),
    use: literal(true),
    instances: [{ id: "crm", title: "Demo", service: "demo", instanceUrl: "https://crm.example.test" }],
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
            const calls: unknown[] = [];
            const renewed = yield* Deferred.make<void>();
            const open = (at: number) =>
                Effect.gen(function* () {
                    yield* TestClock.setTime(at);
                    const host = yield* testHost(
                        yield* providers({
                            oauth: () =>
                                Effect.succeed({
                                    clientCredentials: Effect.gen(function* () {
                                        const time = yield* Clock.currentTimeMillis;
                                        calls.push([yield* CurrentUser, time]);
                                        if (calls.length === 2) yield* Deferred.succeed(renewed, undefined);
                                        return {
                                            userId: "remote",
                                            accessToken: "private-" + time,
                                            accessTokenExpiresAt: Temporal.Instant.fromEpochMilliseconds(
                                                time + 10000
                                            ),
                                        };
                                    }),
                                    authorizationUrl: () => Effect.die("unexpected"),
                                    exchange: () => Effect.die("unexpected"),
                                    refresh: () => Effect.die("unexpected"),
                                }),
                        })
                    );
                    if (!at) yield* host.deploy("crm", build(connections), session);
                    const binding = yield* host.bind("crm", connections.ontology);
                    if (at) {
                        const other = yield* binding.get({ user: "member" });
                        expect((yield* other.backend.query(objectSubset("OAuthConnection"))).rows).toEqual(
                            []
                        );
                        if (at >= 9000) yield* Deferred.await(renewed);
                    }
                    const admin = yield* binding.get(installer);
                    if (!at)
                        yield* admin.backend.applyAction({
                            name: "connectClientCredentials",
                            id: "link",
                            parameters: { applicationId: "sync" },
                        });
                    if (at >= 9000) {
                        const activity = yield* admin.openExport(runHistory.ontology);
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
            expect(calls).toEqual([
                ["installer", 0],
                ["installer", 9200],
            ]);
        }),
    { timeout: 30_000 }
);
