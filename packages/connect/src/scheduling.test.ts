import { readObjects } from "@party-stack/ontology-backend";
import { deploy } from "@party-stack/ontology-backend/owned";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { queryBuilder } from "@party-stack/ontology-spec/query";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { buildModule } from "@party-stack/ontology-storage/module";
import { subscribeToQuery } from "@party-stack/ontology-subscriptions";
import { makeMemoryEncryptionKeyring, Runtime, type MakeAlarm } from "@party-stack/runtime";
import { memoryRuntimeFixture, makeTestRuntime } from "@party-stack/runtime/testing";
import { Clock, Deferred, Effect, Exit, Schema, Scope } from "effect";
import { TestClock } from "effect/testing";
import { Temporal } from "temporal-polyfill";
import { expect, test } from "vite-plus/test";
import { connectError } from "./core/errors.js";
import { inventory } from "./core/module.js";
import { makeConnectManager } from "./makeConnectManager.js";
import type { ConnectOAuthService } from "./core/oauthAuthority.js";
import type { ConnectManagerOptions } from "./makeConnectManager.js";
import type { ConnectOntology } from "./spec/index.js";

const run = <A, E>(work: Effect.Effect<A, E, Scope.Scope>) =>
    Effect.runPromise(Effect.scoped(work).pipe(Effect.provide(TestClock.layer())));
const instant = (at: number) => Temporal.Instant.fromEpochMilliseconds(at);
const fixture = Effect.fnUntraced(function* (provider: Partial<ConnectOAuthService> = {}) {
    const tables = yield* Memory.make();
    const encryptionKeyring = yield* makeMemoryEncryptionKeyring();
    const slot = { at: null as null | number };
    const alarm: MakeAlarm = () =>
        Effect.succeed({
            guarantee: "at-least-once",
            set: (at) =>
                Effect.sync(() => {
                    slot.at = at;
                }),
            get: Effect.sync(() => slot.at),
        });
    const runtimeForOpen = makeTestRuntime({
        ...memoryRuntimeFixture("owner", "inventory"),
        tables: Effect.succeed(tables),
        encryptionKeyring: Effect.succeed(encryptionKeyring),
        alarm,
    });
    const open = Effect.fnUntraced(function* (
        options: Omit<ConnectManagerOptions, "services"> = {},
        shared?: Runtime["Service"]
    ) {
        const runtime = shared ?? (yield* runtimeForOpen);
        const manager = yield* makeConnectManager({
            services: [
                {
                    connector: {
                        service: "example",
                        acquire: ({ handlers }) => Effect.succeed(handlers),
                        oauth: () =>
                            Effect.succeed({
                                refresh: () => Effect.die("unexpected refresh"),
                                authorizationUrl: () => Effect.die("unexpected redirect"),
                                exchange: () => Effect.die("unexpected code"),
                                clientCredentials: Effect.die("unexpected credentials"),
                                ...provider,
                            }),
                    },
                    instances: [
                        {
                            id: "instance",
                            instanceUrl: "https://example.test",
                            OAuthApplications: [
                                { id: "robot", clientId: "service", flow: "client-credentials" },
                                {
                                    id: "user",
                                    clientId: "public",
                                    flow: "authorization-code",
                                    redirectUrl: "https://example.test/callback",
                                },
                            ],
                        },
                    ],
                },
            ],
            ...options,
        }).pipe(Effect.provideService(Runtime, runtime));
        yield* runtime.scheduler.start;
        yield* runtime.scheduler.wake;
        const save = Effect.fnUntraced(function* (id: string, expires = 10000) {
            yield* manager.store.put("OAuthConnection", {
                id,
                application: "user",
                title: "Website",
                status: "active",
                userId: "reader",
                accessTokenExpiresAt: instant(expires),
                accessToken: yield* manager.values.encrypt(Schema.String, "saved-access"),
                refreshToken: yield* manager.values.encrypt(Schema.String, "saved-renewal"),
            });
            yield* runtime.scheduler.wake;
        });
        const runs = readObjects(manager.activity, objectSubset("WorkflowRun")).pipe(
            Effect.map(({ rows }) => rows.map((row) => row.value))
        );
        return { ...manager, runtime, runs, save, wake: runtime.scheduler.wake };
    });
    return { slot, open, runtimeForOpen };
});
const refresh = { autoRefresh: { beforeExpiryMs: 1000 } };
const credentials = (i: number) =>
    Effect.map(Clock.currentTimeMillis, (now) => ({
        userId: "reader",
        accessToken: "token-" + i,
        accessTokenExpiresAt: instant(now + 10_000),
    }));

test("one alarm expires credentials in bounded batches and moves to the next pending expiry", () =>
    run(
        Effect.gen(function* () {
            const { open, slot } = yield* fixture();
            const manager = yield* open();
            expect(yield* manager.runs).toEqual([]);
            expect(slot.at).toBe(60_000);
            const key = {
                title: "Saved",
                userId: "reader",
                serviceInstance: "instance",
                status: "active",
            } as const;
            yield* manager.store.transaction(
                Effect.gen(function* () {
                    for (let i = 0; i < 103; i++)
                        yield* manager.store.put("ApiKeyConnection", {
                            id: String(i),
                            ...key,
                            expiresAt: instant(3000),
                        });
                    yield* manager.store.put("ApiKeyConnection", {
                        id: "later",
                        ...key,
                        expiresAt: instant(4000),
                    });
                    yield* manager.store.put("ApiKeyConnection", { id: "indefinite", ...key });
                })
            );
            expect(slot.at).toBe(0);
            yield* manager.wake;
            expect(slot.at).toBe(3000);
            yield* TestClock.adjust(3000);
            yield* manager.wake;
            const expired = Effect.map(
                manager.store.load("ApiKeyConnection", {}),
                (rows) => rows.filter((r) => r.status === "needs-auth").length
            );
            expect(yield* expired).toBe(100);
            yield* manager.wake;
            expect(yield* expired).toBe(103);
            yield* manager.wake;
            expect(slot.at).toBe(4000);
            expect((yield* manager.store.get("ApiKeyConnection", "indefinite"))?.status).toBe("active");
        })
    ));

test("machine credentials renew on a deadline with the same retry and backoff after restart", () =>
    run(
        Effect.gen(function* () {
            let calls = 0;
            const { open, slot } = yield* fixture({
                clientCredentials: Effect.suspend(() =>
                    ++calls === 2
                        ? Effect.fail(connectError("Provider", "Unavailable.", true))
                        : credentials(calls)
                ),
            });
            const owner = yield* Scope.fork(yield* Effect.scope);
            const manager = yield* open(refresh).pipe(Scope.provide(owner));
            const account = yield* manager.connect.clientCredentials({ applicationId: "robot" });
            yield* manager.wake;
            expect(slot.at).toBe(9000);
            yield* TestClock.adjust(8999);
            yield* manager.wake;
            expect(calls).toBe(1);
            yield* TestClock.adjust(1);
            yield* manager.wake;
            expect(calls).toBe(2);
            const failed = yield* manager.runs;
            expect(failed).toMatchObject([{ status: "retrying", attempts: 1, wakeAt: instant(10000) }]);
            yield* Scope.close(owner, Exit.void);
            const restarted = yield* open(refresh);
            expect(calls).toBe(2);
            expect(slot.at).toBe(10000);
            expect(yield* restarted.runs).toEqual(failed);
            yield* TestClock.adjust(1000);
            yield* restarted.wake;
            expect(calls).toBe(3);
            const active = yield* restarted.store.get("OAuthConnection", account.id);
            expect(yield* restarted.values.decrypt(Schema.String, active!.accessToken!)).toBe("token-3");
            yield* restarted.wake;
            expect(slot.at).toBe(19000);
            yield* restarted.connect.disconnect(account.id);
            yield* restarted.wake;
            yield* TestClock.adjust(30000);
            yield* restarted.wake;
            expect(calls).toBe(3);
            expect(yield* restarted.runs).toMatchObject([{ status: "completed", attempts: 2 }]);
        })
    ));

test("a crash during a rotating exchange never resubmits the saved token unattended", () =>
    run(
        Effect.gen(function* () {
            const accepted = yield* Deferred.make<void>();
            let calls = 0;
            const { open } = yield* fixture({
                refresh: (token) =>
                    Effect.gen(function* () {
                        expect(token).toBe("saved-renewal");
                        calls++;
                        yield* Deferred.succeed(accepted, undefined);
                        return yield* Effect.never;
                    }),
            });
            const owner = yield* Scope.fork(yield* Effect.scope);
            const manager = yield* open(refresh).pipe(Scope.provide(owner));
            yield* manager.save("a");
            yield* TestClock.adjust(9000);
            yield* manager.wake.pipe(Effect.forkIn(owner));
            yield* Deferred.await(accepted);
            yield* Scope.close(owner, Exit.void);
            const next = yield* open(refresh);
            const progress = yield* next.runs;
            expect(progress).toMatchObject([{ status: "running", attempts: 1 }]);
            expect(JSON.stringify(progress)).not.toContain("saved");
            yield* TestClock.adjust(120000);
            yield* next.wake;
            expect(yield* next.runs).toMatchObject([{ status: "uncertain", attempts: 1 }]);
            expect(calls).toBe(1);
        })
    ));

test("a foreground renewal fences a stale wake and very short lifetimes cannot produce a hot loop", () =>
    run(
        Effect.gen(function* () {
            let calls = 0;
            const { open, slot } = yield* fixture({ refresh: () => credentials(++calls) });
            const manager = yield* open(refresh);
            yield* manager.save("a", 500);
            expect(slot.at).toBe(250);
            yield* manager.connect.refresh("a");
            yield* manager.connect.refresh("a", { application: "user", expiresAt: instant(500) });
            yield* TestClock.adjust(500);
            yield* manager.wake;
            expect(calls).toBe(1);
            expect(slot.at).toBe(9000);
        })
    ));

test("a pending provider exchange never delays expiry of unrelated grants", () =>
    run(
        Effect.gen(function* () {
            const { open, slot } = yield* fixture();
            const manager = yield* open();
            const fields = {
                application: "user",
                title: "Login",
                userId: "reader",
                status: "active",
            } as const;
            yield* manager.store.put("OAuthConnection", {
                id: "held",
                ...fields,
                refreshTokenExpiresAt: instant(200),
                operationId: "claim",
                operationExpiresAt: instant(700),
            });
            yield* manager.store.put("OAuthConnection", {
                id: "other",
                ...fields,
                refreshTokenExpiresAt: instant(300),
            });
            yield* manager.wake;
            expect(slot.at).toBe(300);
            yield* TestClock.adjust(300);
            yield* manager.wake;
            yield* manager.wake;
            expect((yield* manager.store.get("OAuthConnection", "held"))?.status).toBe("active");
            expect((yield* manager.store.get("OAuthConnection", "other"))?.status).toBe("needs-auth");
            expect(slot.at).toBe(700);
            yield* TestClock.adjust(400);
            yield* manager.wake;
            expect(yield* manager.store.get("OAuthConnection", "held")).toMatchObject({
                status: "needs-auth",
                operationId: undefined,
            });
        })
    ));

test("the credential owner fences an ambiguous reply independently of the automation receipt", () =>
    run(
        Effect.gen(function* () {
            let calls = 0;
            const { open } = yield* fixture({
                refresh: () =>
                    Effect.suspend(() => {
                        calls++;
                        return Effect.fail(connectError("Provider", "Lost reply", true));
                    }),
            });
            const manager = yield* open(refresh);
            yield* manager.save("alice");
            yield* TestClock.adjust(9000);
            yield* manager.wake;
            expect(yield* manager.runs).toMatchObject([{ status: "uncertain", attempts: 1 }]);
            const duplicate = yield* Effect.flip(
                manager.connect.refresh("alice", {
                    application: "user",
                    expiresAt: instant(10_000),
                })
            );
            expect(duplicate.kind).toBe("NeedsAuthentication");
            yield* TestClock.adjust(60_000);
            yield* manager.wake;
            expect(yield* manager.runs).toMatchObject([{ status: "uncertain", attempts: 1 }]);
            expect(calls).toBe(1);
        })
    ));

test("an access-only grant remains usable and never attempts an unsupported renewal", () =>
    run(
        Effect.gen(function* () {
            const { open } = yield* fixture();
            const manager = yield* open(refresh);
            yield* manager.store.put("OAuthConnection", {
                id: "access",
                application: "user",
                status: "active",
                title: "Access",
                accessTokenExpiresAt: instant(2_000),
            });
            yield* manager.wake;
            yield* TestClock.adjust(1_000);
            yield* manager.wake;
            expect((yield* manager.store.get("OAuthConnection", "access"))?.status).toBe("active");
            expect(yield* manager.runs).toEqual([]);
        })
    ));

test("a late wake drains the earliest effective deadline even when later leases have older tokens", () =>
    run(
        Effect.gen(function* () {
            const { open, slot } = yield* fixture();
            const manager = yield* open();
            const fields = {
                application: "user",
                title: "Login",
                userId: "reader",
                status: "active",
            } as const;
            yield* manager.store.transaction(
                Effect.gen(function* () {
                    for (let i = 0; i < 100; i++)
                        yield* manager.store.put("OAuthConnection", {
                            ...fields,
                            id: "late-" + i,
                            refreshTokenExpiresAt: instant(20),
                            operationId: "hold-" + i,
                            operationExpiresAt: instant(80),
                        });
                    yield* manager.store.put("OAuthConnection", {
                        ...fields,
                        id: "first",
                        refreshTokenExpiresAt: instant(60),
                    });
                })
            );
            yield* manager.wake;
            expect(slot.at).toBe(60);
            yield* TestClock.adjust(90);
            yield* manager.wake;
            expect((yield* manager.store.get("OAuthConnection", "first"))?.status).toBe("needs-auth");
            for (let i = 0; i < 3; i++) yield* manager.wake;
            expect(
                (yield* manager.store.load("OAuthConnection", {})).filter((r) => r.status === "active")
            ).toEqual([]);
            expect(slot.at).toBe(60_000);
        })
    ));

test("a credential with a fractional millisecond expiry gets a wake after its exact instant", () =>
    run(
        Effect.gen(function* () {
            const { open, slot } = yield* fixture();
            const manager = yield* open();
            yield* manager.store.put("ApiKeyConnection", {
                id: "key",
                title: "Login",
                serviceInstance: "instance",
                userId: "reader",
                status: "active",
                expiresAt: instant(10).add({ microseconds: 100 }),
            });
            yield* manager.wake;
            expect(slot.at).toBe(11);
            yield* TestClock.adjust(11);
            yield* manager.wake;
            expect((yield* manager.store.get("ApiKeyConnection", "key"))?.status).toBe("needs-auth");
        })
    ));

test("two inventories share a runtime alarm without sharing task rows, credentials or workflow activity", () =>
    run(
        Effect.gen(function* () {
            let calls = 0;
            const { open, slot } = yield* fixture({ refresh: () => credentials(++calls) });
            const left = yield* open({ namespace: "left", ...refresh });
            const right = yield* open(
                { namespace: "right", autoRefresh: { beforeExpiryMs: 2_000 } },
                left.runtime
            );
            yield* left.save("same");
            yield* right.save("same");
            expect(slot.at).toBe(8000);
            yield* TestClock.adjust(8000);
            yield* right.wake;
            expect(calls).toBe(1);
            expect(yield* right.runs).toMatchObject([{ status: "completed" }]);
            expect(yield* left.runs).toEqual([]);
            expect((yield* left.store.get("OAuthConnection", "same"))!.accessTokenExpiresAt).toEqual(
                instant(10000)
            );
            yield* left.wake;
            expect(slot.at).toBe(9000);
            yield* TestClock.adjust(1000);
            yield* left.wake;
            expect(calls).toBe(2);
            expect(yield* left.runs).toMatchObject([{ status: "completed" }]);
            expect(yield* right.runs).toHaveLength(1);
        })
    ));

test("moving device subscriptions into the module respects a queued retry and a terminal exchange", () =>
    run(
        Effect.gen(function* () {
            let calls = 0;
            const { open, slot, runtimeForOpen } = yield* fixture({
                clientCredentials: Effect.suspend(() => credentials(++calls)),
            });
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const runtime = yield* runtimeForOpen;
                    const installation = yield* deploy(buildModule(inventory), {
                        namespace: JSON.stringify(["inventory", "connect", 4]),
                    }).pipe(Effect.provideService(Runtime, runtime));
                    const owner = yield* installation.open;
                    yield* owner.storage.transaction((tx) =>
                        Effect.gen(function* () {
                            yield* tx.put("ServiceInstance", {
                                id: "instance",
                                service: "example",
                                instanceUrl: "https://example.test",
                                title: "Example",
                            });
                            yield* tx.put("OAuthApplication", {
                                id: "robot",
                                title: "Robot",
                                clientId: "service",
                                serviceInstance: "instance",
                                flow: "client-credentials",
                            });
                            for (const id of ["retry", "failed"])
                                yield* tx.put("OAuthConnection", {
                                    id,
                                    application: "robot",
                                    status: "active",
                                    title: "Robot",
                                    userId: "reader",
                                    accessTokenExpiresAt: instant(10_000),
                                });
                        })
                    );
                    const previous = yield* subscribeToQuery(owner, {
                        name: JSON.stringify(["connect", "inventory", "refresh"]),
                        includeExisting: true,
                        query: queryBuilder<ConnectOntology>()
                            .from({ c: "OAuthConnection" })
                            .select(({ c }) => ({
                                id: c.id,
                                application: c.application,
                                expiresAt: c.accessTokenExpiresAt,
                            })),
                        key: "id",
                        revision: (row) => JSON.stringify([row.application, row.expiresAt!.toString()]),
                        at: () => 9000,
                        run: (row) =>
                            Effect.fail(connectError("Provider", "Unavailable.", row.id === "retry")),
                        retryable: (error) => error.retryable,
                    }).pipe(Effect.provideService(Runtime, runtime));
                    yield* runtime.scheduler.start;
                    yield* runtime.scheduler.wake;
                    yield* TestClock.adjust(9000);
                    yield* runtime.scheduler.wake;
                    expect(yield* previous.state("retry")).toMatchObject({
                        status: "retrying",
                        retryAt: 10_000,
                    });
                    expect(yield* previous.state("failed")).toMatchObject({ status: "failed" });
                })
            );
            const manager = yield* open(refresh);
            expect(calls).toBe(0);
            expect(yield* manager.runs).toEqual([]);
            expect(slot.at).toBe(10_000);
            yield* TestClock.adjust(999);
            yield* manager.wake;
            expect(calls).toBe(0);
            yield* TestClock.adjust(1);
            yield* manager.wake;
            expect(calls).toBe(1);
            expect(yield* manager.runs).toMatchObject([{ status: "completed" }]);
            expect((yield* manager.store.get("OAuthConnection", "retry"))?.accessTokenExpiresAt).toEqual(
                instant(20_000)
            );
            expect((yield* manager.store.get("OAuthConnection", "failed"))?.accessTokenExpiresAt).toEqual(
                instant(10_000)
            );
        })
    ));

test("a lead-time change and later opt-out supersede already accepted renewal retries", () =>
    run(
        Effect.gen(function* () {
            let calls = 0;
            const { open, slot } = yield* fixture({
                clientCredentials: Effect.suspend(() =>
                    ++calls === 1
                        ? credentials(calls)
                        : Effect.fail(connectError("Provider", "Unavailable.", true))
                ),
            });
            const account = yield* Effect.scoped(
                Effect.gen(function* () {
                    const first = yield* open({ autoRefresh: { beforeExpiryMs: 5000 } });
                    const created = yield* first.connect.clientCredentials({ applicationId: "robot" });
                    yield* first.wake;
                    expect(slot.at).toBe(5000);
                    yield* TestClock.adjust(5000);
                    yield* first.wake;
                    expect(calls).toBe(2);
                    expect(yield* first.runs).toMatchObject([{ status: "retrying", wakeAt: instant(6000) }]);
                    return created;
                })
            );
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const second = yield* open(refresh);
                    expect(
                        (yield* second.store.get("OAuthConnection", account.id))?.renewAt?.epochMilliseconds
                    ).toBe(9000);
                    yield* TestClock.adjust(1000);
                    yield* second.wake;
                    expect(calls).toBe(2);
                    expect(slot.at).toBe(9000);
                    yield* TestClock.adjust(3000);
                    yield* second.wake;
                    expect(calls).toBe(3);
                })
            );
            const third = yield* open();
            expect((yield* third.store.get("OAuthConnection", account.id))?.renewAt).toBeUndefined();
            yield* TestClock.adjust(11_000);
            yield* third.wake;
            expect(calls).toBe(3);
        })
    ));
