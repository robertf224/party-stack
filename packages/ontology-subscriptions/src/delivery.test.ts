import { it } from "@effect/vitest";
import {
    BackendError,
    type ActionReceipt,
    type ActionRequest,
    type OntologyBackendService,
} from "@party-stack/ontology-backend";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { onEnter, type ReleaseManifest } from "@party-stack/ontology-spec";
import { implementation, schema as s } from "@party-stack/ontology-spec";
import { eq, queryBuilder } from "@party-stack/ontology-spec/query";
import {
    moduleObjects,
    moduleSubscriptions,
    buildModule,
    encodeRelease,
    decodeRelease,
} from "@party-stack/ontology-storage/module";
import { Runtime } from "@party-stack/runtime";
import { Deferred, Effect, Exit, Fiber, Request, RequestResolver, Schema, Scope } from "effect";
import { TestClock } from "effect/testing";
import { fixture } from "./fixture.js";
import { prepareRule } from "./rule.js";
import type { SubscriptionSource } from "./delivery.js";

// Exercise the same delivery engine as a stored handle, with deterministic
// identity across simulated host restarts and unreliable remote backends.
const startRule = (manifest: ReleaseManifest, source: SubscriptionSource) =>
    Effect.flatMap(
        Effect.try({
            try: () => {
                const { objectType, key, property, definition } = moduleSubscriptions(manifest)[0]!;
                return prepareRule(
                    manifest.ontology,
                    source,
                    JSON.stringify([source.identity, objectType, key, property]),
                    definition
                );
            },
            catch: (cause) => cause,
        }),
        (effect) => effect
    );

const ontology = s.ontology({
    id: "support",
    objectTypes: {
        Automation: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), subscription: s.subscription() },
        }),

        Ticket: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), ready: s.boolean(), author: s.string() },
        }),
        Notice: s.objectType({
            primaryKey: "ticket",
            properties: { ticket: s.string(), recipient: s.string() },
        }),
    },
    actionTypes: ({ createObject }) => ({
        mark: s.actionType({
            parameters: { author: s.string() },
            program: ({ author }) => [createObject("Notice", { ticket: author, recipient: author })],
        }),
        notify: s.actionType({
            parameters: { ticket: s.string(), recipient: s.string() },
            program: (args) => [createObject("Notice", args)],
        }),
    }),
});
const tickets = queryBuilder<typeof ontology.Type>()
    .from({ t: "Ticket" })
    .where(({ t }) => eq(t.ready, true))
    .select(({ t }) => ({ ticket: t.id, recipient: t.author }));
const release = decodeRelease(
    encodeRelease(
        buildModule(
            implementation({
                ontology,
                objects: {
                    Automation: [{ id: "notices", subscription: onEnter(tickets, { actionType: "notify" }) }],
                },
            })
        )
    )
);
const setup = Effect.gen(function* () {
    const { open, slot } = yield* fixture();
    const runtime = yield* open;
    const owner = yield* makeOwnedBackend({ ir: ontology }).pipe(Effect.provideService(Runtime, runtime));
    const put = (id: string, ready: boolean, author = "a") =>
        owner.storage.transaction((tx) => tx.put("Ticket", { id, ready, author }));
    const get = (ticket: string) => owner.storage.read((tx) => tx.get("Notice", ticket));
    const start = (backend: OntologyBackendService, version?: string) =>
        startRule({ ...release.manifest, version }, { backend, owner, identity: "service" }).pipe(
            Effect.provideService(Runtime, runtime)
        );
    return { runtime, owner, slot, put, get, start, wake: runtime.scheduler.wake };
});

it.effect("an action whose acknowledgement is lost survives a rollout and only writes once", ({ expect }) =>
    Effect.gen(function* () {
        const { owner, runtime, wake, put, get, start } = yield* setup;
        yield* put("existing", true);
        const sent: ActionRequest[] = [];
        const destination = {
            ...owner,
            applyAction: (request: ActionRequest) =>
                Effect.gen(function* () {
                    sent.push(request);
                    const receipt = yield* owner.applyAction(request);
                    if (sent.length === 1)
                        return yield* new BackendError({
                            operation: "applyAction",
                            kind: "Unavailable",
                            retryable: true,
                            message: "lost",
                            actionOutcome: "unknown",
                        });
                    return receipt;
                }),
        };
        const session = yield* Scope.fork(yield* Effect.scope);
        const first = yield* Scope.provide(start(destination, "1.0.0"), session);
        yield* runtime.scheduler.start;
        yield* put("new", true);
        yield* wake;
        expect(yield* get("new")).toEqual({ ticket: "new", recipient: "a" });
        expect((yield* first.state("new"))?.status).toBe("retrying");
        expect(yield* get("existing")).toBeUndefined();
        yield* Scope.close(session, Exit.void);
        const second = yield* start(destination, "1.0.1");
        yield* wake;
        expect(sent).toHaveLength(1);
        yield* TestClock.adjust(1_000);
        yield* wake;
        expect(sent).toHaveLength(2);
        expect(sent[1]).toEqual(sent[0]);
        expect((yield* second.state("new"))?.status).toBe("completed");
        yield* put("existing", false);
        yield* put("new", true, "b");
        yield* wake;
        expect(sent).toHaveLength(2);
        yield* put("existing", true);
        yield* wake;
        expect(yield* get("existing")).toEqual({ ticket: "existing", recipient: "a" });
        expect(sent[2]?.id).not.toBe(sent[0]!.id);
    })
);
it.effect("an old delivery id cannot be retried with a different payload", ({ expect }) =>
    Effect.gen(function* () {
        const { owner, runtime, wake, put, start } = yield* setup;
        const sent: ActionRequest[] = [];
        const handle = yield* start({
            ...owner,
            applyAction: (request) =>
                Effect.gen(function* () {
                    sent.push(request);
                    return yield* new BackendError({
                        operation: "applyAction",
                        kind: "Unavailable",
                        retryable: true,
                        message: "offline",
                        actionOutcome: "not-committed",
                    });
                }),
        });
        yield* runtime.scheduler.start;
        yield* put("T", true, "first");
        yield* wake;
        yield* put("T", true, "second");
        yield* TestClock.adjust(1000);
        yield* wake;
        expect(sent).toHaveLength(1);
        expect(yield* handle.state("T")).toMatchObject({ status: "failed", attempt: 1 });
        expect(yield* handle.retry("T")).toBe(true);
        yield* wake;
        expect(sent).toHaveLength(1);
        yield* put("T", false);
        yield* wake;
        yield* put("T", true, "second");
        yield* wake;
        expect(sent[1]?.parameters).toEqual({ ticket: "T", recipient: "second" });
        expect(sent[1]?.id).not.toBe(sent[0]!.id);
    })
);
it.effect("a remote source must accept keyed retries and observes arrivals while offline", ({ expect }) =>
    Effect.gen(function* () {
        const { owner, put, get } = yield* setup;
        const { open } = yield* fixture();
        const runtime = yield* open;
        const install = (backend: OntologyBackendService) =>
            startRule(release.manifest, { backend, identity: "service", recheckMs: 250 }).pipe(
                Effect.provideService(Runtime, runtime)
            );
        expect(
            yield* Effect.isFailure(install({ ...owner, supportsIdempotency: false, actionCapabilities: [] }))
        ).toBe(true);
        yield* install({
            ...owner,
            watch: undefined,
            changes: undefined,
            liveQuery: undefined,
            supports: undefined,
        });
        yield* runtime.scheduler.start;
        yield* put("remote", true);
        yield* TestClock.adjust(250);
        yield* runtime.scheduler.wake;
        expect(yield* get("remote")).toMatchObject({ ticket: "remote" });
    })
);

it.effect(
    "an inferred group key identifies a result independently of the contributing objects",
    ({ expect }) =>
        Effect.gen(function* () {
            const { owner, runtime, put, wake } = yield* setup;
            const teams = queryBuilder<typeof ontology.Type>()
                .from({ t: "Ticket" })
                .where(({ t }) => eq(t.ready, true))
                .groupBy(({ t }) => ({ name: t.author }))
                .select(({ name }) => ({ author: name }));
            const grouped = buildModule(
                implementation({
                    ontology,
                    objects: {
                        Automation: [
                            { id: "byAuthor", subscription: onEnter(teams, { actionType: "mark" }) },
                        ],
                    },
                })
            );
            const seen: ActionRequest[] = [];
            const handle = yield* startRule(grouped.manifest, {
                owner,
                identity: "service",
                backend: {
                    ...owner,
                    applyAction: (request) =>
                        Effect.sync(() => {
                            seen.push(request);
                            return { outcome: "committed" as const, operationId: request.id };
                        }),
                },
            }).pipe(Effect.provideService(Runtime, runtime));
            yield* runtime.scheduler.start;
            yield* put("a", true, "team");
            yield* wake;
            yield* put("b", true, "team");
            yield* put("a", false, "team");
            yield* wake;
            expect(seen.map((r) => r.parameters)).toEqual([{ author: "team" }]);
            expect((yield* handle.state("team"))?.status).toBe("completed");
            yield* put("b", false, "team");
            yield* wake;
            yield* put("b", true, "team");
            yield* wake;
            expect(seen).toHaveLength(2);
            expect(seen[0]!.id).not.toBe(seen[1]!.id);
        })
);

interface Delivery extends Request.Request<ActionReceipt, BackendError> {
    readonly command: ActionRequest;
}
const delivery = Request.of<Delivery>();
const lost = new BackendError({
    kind: "Unavailable",
    operation: "applyAction",
    message: "lost",
    actionOutcome: "unknown",
    retryable: true,
});
const ok = (request: ActionRequest): ActionReceipt => ({ operationId: request.id, outcome: "committed" });

it.effect("the provider batches independent calls and only retries the throttled member", ({ expect }) =>
    Effect.gen(function* () {
        const { owner, runtime, put, wake } = yield* setup;
        const batches: ActionRequest[][] = [];
        // One resolver per authorized destination. No new batch RPC or shared
        // retry key. A provider can cap its own wire batch independently.
        const resolver = RequestResolver.make<Delivery>((entries) =>
            Effect.sync(() => {
                batches.push(entries.map((e) => e.request.command));
                for (const entry of entries) {
                    const req = entry.request.command;
                    const ticket = req.parameters.ticket;
                    if (
                        ticket === "1" &&
                        batches.flat().filter((r) => r.parameters.ticket === ticket).length === 1
                    )
                        entry.completeUnsafe(
                            Exit.fail(
                                new BackendError({
                                    kind: "Unavailable",
                                    operation: "applyAction",
                                    message: "slow down",
                                    retryable: true,
                                    actionOutcome: "not-committed",
                                    retryAfterMs: 3500,
                                })
                            )
                        );
                    else if (ticket === "2")
                        entry.completeUnsafe(
                            Exit.fail(
                                new BackendError({
                                    kind: "Forbidden",
                                    operation: "applyAction",
                                    message: "denied",
                                    retryable: false,
                                    actionOutcome: "not-committed",
                                })
                            )
                        );
                    else if (ticket === "3")
                        entry.completeUnsafe(Exit.succeed({ ...ok(req), operationId: "somebody-else" }));
                    else entry.completeUnsafe(Exit.succeed(ok(req)));
                }
            })
        );
        const packaged = buildModule(
            implementation({
                ontology,
                objects: {
                    Automation: [
                        {
                            id: "notices",
                            subscription: onEnter(tickets, { actionType: "notify", concurrency: 3 }),
                        },
                    ],
                },
            })
        );
        const source = {
            owner,
            identity: "service",
            backend: {
                ...owner,
                applyAction: (command: ActionRequest) => Effect.request(delivery({ command }), resolver),
            },
        };
        const handle = yield* startRule(packaged.manifest, source).pipe(
            Effect.provideService(Runtime, runtime)
        );
        yield* runtime.scheduler.start;
        for (let i = 0; i < 7; i++) yield* put(String(i), true);
        yield* wake;
        expect(batches.map((b) => b.length)).toEqual([3, 3, 1]);
        expect(yield* handle.state("1")).toMatchObject({ status: "retrying", attempt: 1, retryAt: 3500 });
        expect(yield* handle.state("2")).toMatchObject({ status: "failed" });
        expect(yield* handle.state("3")).toMatchObject({ status: "uncertain" });
        expect(yield* handle.retry("3")).toBe(false);
        for (const key of ["0", "4", "5", "6"])
            expect(yield* handle.state(key)).toMatchObject({ status: "completed", attempt: 1 });
        yield* TestClock.adjust(3499);
        yield* wake;
        expect(batches).toHaveLength(3);
        yield* TestClock.adjust(1);
        yield* wake;
        const original = batches.flat().find((r) => r.parameters.ticket === "1");
        expect(batches[3]).toEqual([original]);
        expect(yield* handle.state("1")).toMatchObject({ status: "completed", attempt: 2 });
        expect(batches).toHaveLength(4);
    })
);

it.effect(
    "a lost reply cannot be replayed beyond the shorter of the original and current receipt guarantees",
    ({ expect }) =>
        Effect.gen(function* () {
            const { owner, runtime, put, wake } = yield* setup;
            const calls: ActionRequest[] = [];
            const install = (window: number, concurrency: number) => {
                const manifest = buildModule(
                    implementation({
                        ontology,
                        objects: {
                            Automation: [
                                {
                                    id: "notices",
                                    subscription: onEnter(tickets, { actionType: "notify", concurrency }),
                                },
                            ],
                        },
                    })
                ).manifest;
                return startRule(manifest, {
                    owner,
                    identity: "service",
                    resultRetentionMs: window,
                    backend: {
                        ...owner,
                        applyAction: (request) => {
                            calls.push(request);
                            return Effect.fail(lost);
                        },
                    },
                }).pipe(Effect.provideService(Runtime, runtime));
            };
            const first = yield* Scope.fork(yield* Effect.scope);
            yield* Scope.provide(install(2_000, 1), first);
            yield* runtime.scheduler.start;
            yield* put("x", true);
            yield* wake;
            yield* Scope.close(first, Exit.void);
            // A rollout with higher parallelism and a longer advertised retention
            // cannot reset the trigger or extend an existing action's retry window.
            yield* TestClock.adjust(2000);
            const handle = yield* install(50_000, 4);
            yield* wake;
            expect(calls).toHaveLength(1);
            expect(yield* handle.state("x")).toMatchObject({ status: "uncertain", attempt: 1 });
            expect(yield* handle.retry("x")).toBe(false);
            yield* put("y", true);
            yield* wake;
            expect(calls).toHaveLength(2);
            expect(yield* handle.state("y")).toMatchObject({ status: "retrying" });
        })
);
it.effect("an interruption can only replay the unconfirmed member of a concurrent batch", ({ expect }) =>
    Effect.gen(function* () {
        const { owner, runtime, put, wake, start } = yield* setup;
        const session = yield* Scope.fork(yield* Effect.scope);
        const blocked = yield* Deferred.make<void>();
        const calls: ActionRequest[] = [];
        const backend = {
            ...owner,
            applyAction: (request: ActionRequest) =>
                Effect.gen(function* () {
                    calls.push(request);
                    if (
                        request.parameters.ticket === "a" &&
                        calls.filter((r) => r.id === request.id).length === 1
                    ) {
                        yield* Deferred.succeed(blocked, undefined);
                        yield* Effect.never;
                    }
                    return ok(request);
                }),
        };
        const { manifest } = buildModule(
            implementation({
                ontology,
                objects: {
                    Automation: [
                        {
                            id: "notices",
                            subscription: onEnter(tickets, { actionType: "notify", concurrency: 2 }),
                        },
                    ],
                },
            })
        );
        const handle = yield* startRule(manifest, { backend, owner, identity: "service" }).pipe(
            Effect.provideService(Runtime, runtime),
            Scope.provide(session)
        );
        yield* runtime.scheduler.start;
        yield* put("a", true);
        yield* put("b", true);
        const fiber = yield* wake.pipe(Effect.forkIn(session));
        yield* Deferred.await(blocked);
        for (let i = 0; i < 40 && (yield* handle.state("b"))?.status !== "completed"; i++)
            yield* Effect.yieldNow;
        expect(yield* handle.state("b")).toMatchObject({ status: "completed" });
        yield* Scope.close(session, Exit.void);
        expect(Exit.isFailure(yield* Fiber.await(fiber))).toBe(true);
        const second = yield* start(backend);
        yield* wake;
        expect(calls.filter((r) => r.parameters.ticket === "b")).toHaveLength(1);
        const resumed = calls.filter((r) => r.parameters.ticket === "a");
        expect(resumed).toHaveLength(2);
        expect(resumed[1]).toEqual(resumed[0]);
        expect(yield* second.state("a")).toMatchObject({ status: "completed", attempt: 2 });
    })
);

const window = Schema.Literals([0, 999, 1000, 1001, 1999, 2000, 2001, 5000]);
it.effect.prop(
    "a late wake uses the intersection of old and new receipt windows, even when restarted",
    [window, window, Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: 2001 }))],
    ([first, second, elapsed], { expect }) =>
        Effect.gen(function* () {
            const { owner, runtime, put, wake } = yield* setup;
            const calls: ActionRequest[] = [];
            const observe = (resultRetentionMs: number) =>
                startRule(release.manifest, {
                    owner,
                    identity: "service",
                    resultRetentionMs,
                    backend: {
                        ...owner,
                        applyAction: (request) => {
                            calls.push(request);
                            return calls.length === 1 ? Effect.fail(lost) : Effect.succeed(ok(request));
                        },
                    },
                }).pipe(Effect.provideService(Runtime, runtime));
            const session = yield* Scope.fork(yield* Effect.scope);
            yield* Scope.provide(observe(first), session);
            yield* runtime.scheduler.start;
            yield* put("fresh", true);
            yield* wake;
            yield* Scope.close(session, Exit.void);
            yield* TestClock.adjust(elapsed);
            const handle = yield* observe(second);
            yield* wake;
            const retry = elapsed < first && elapsed < second;
            expect(calls.length).toBe(retry ? 2 : 1);
            if (retry) expect(calls[0]).toEqual(calls[1]);
            expect(yield* handle.state("fresh")).toMatchObject({ status: retry ? "completed" : "uncertain" });
        }),
    15_000
);

it.effect("a slow permission check cannot start a replay after its receipt expires", ({ expect }) =>
    Effect.gen(function* () {
        const { owner, runtime, put, wake } = yield* setup;
        const rule = moduleObjects(release.manifest)[0]!.subscriptions.subscription!;

        let checked = 0;
        const calls: ActionRequest[] = [];
        const handle = yield* prepareRule(
            ontology,
            {
                owner,
                identity: "service",
                resultRetentionMs: 2000,
                backend: {
                    ...owner,
                    applyAction(request) {
                        calls.push(request);
                        return ++checked === 1
                            ? Effect.fail(lost)
                            : TestClock.adjust(1000).pipe(Effect.andThen(owner.applyAction(request)));
                    },
                },
            },
            "guard",
            rule
        ).pipe(Effect.provideService(Runtime, runtime));
        yield* runtime.scheduler.start;
        yield* put("x", true);
        yield* wake;
        yield* TestClock.adjust(1000);
        yield* wake;
        expect(checked).toBe(2);
        expect(calls[0]).toEqual(calls[1]);
        expect(yield* owner.storage.read((tx) => tx.loadSubset("Notice"))).toEqual([]);
        expect(yield* handle.state("x")).toMatchObject({ status: "uncertain" });
    })
);

it.effect("a remote destination with no receipt guarantee can retry only known rejections", ({ expect }) =>
    Effect.gen(function* () {
        const { owner, runtime, put, wake } = yield* setup;
        const calls: ActionRequest[] = [];
        const handle = yield* startRule(release.manifest, {
            identity: "remote",
            recheckMs: 250,
            backend: {
                ...owner,
                watch: undefined,
                changes: undefined,
                liveQuery: undefined,
                supports: undefined,
                applyAction(request) {
                    const retry = calls.some((r) => r.id === request.id);
                    calls.push(request);
                    if (request.parameters.ticket === "lost") return Effect.fail(lost);
                    return retry
                        ? Effect.succeed(ok(request))
                        : Effect.fail(
                              new BackendError({
                                  operation: "applyAction",
                                  kind: "Unavailable",
                                  actionOutcome: "not-committed",
                                  retryable: true,
                                  message: "unavailable",
                              })
                          );
                },
            },
        }).pipe(Effect.provideService(Runtime, runtime));
        yield* runtime.scheduler.start;
        yield* put("lost", true);
        yield* put("retry", true);
        yield* TestClock.adjust(250);
        yield* wake;
        yield* TestClock.adjust(1000);
        yield* wake;
        expect(calls).toHaveLength(3);
        expect(calls.filter((c) => c.parameters.ticket === "lost")).toHaveLength(1);
        expect(yield* handle.state("lost")).toMatchObject({ status: "uncertain", attempt: 1 });
        expect(yield* handle.state("retry")).toMatchObject({ status: "completed", attempt: 2 });
    })
);
