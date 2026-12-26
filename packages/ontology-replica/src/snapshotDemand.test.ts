import { BackendError } from "@party-stack/ontology-backend";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { Type, type OntologyIR } from "@party-stack/ontology-spec";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Deferred, Effect, Exit, Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect, test } from "vitest";
import { makeReplica } from "./service.js";
import { sessionFixture as sessions, testSessions } from "./testing.js";

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Item",
            displayName: "Item",
            pluralDisplayName: "Items",
            primaryKey: "id",
            properties: [{ name: "id", displayName: "ID", type: Type.string({}) }],
        },
    ],
};
const subset = { from: { source: { objectType: "Item" }, binding: "item" } };
const setup = Effect.fnUntraced(function* () {
    const owned = yield* ownedFixture({
        namespace: "authority",
        ir,
        tables: yield* Memory.make(),
        mutators: {},
    });
    yield* owned.storage.transaction((tx) => tx.put("Item", { id: "one" }));
    const parent = yield* makeReplica({
        namespace: "parent",
        ir,
        tables: yield* Memory.make(),
        backend: owned,
        live: false,
    });

    return {
        owned,
        parent: {
            supportsIdempotency: true,
            ...testSessions(sessions(parent)),
            fixture: sessions(parent),
        },
    };
});

test("device offline status does not block a finite read from a reachable local parent", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { owned, parent } = yield* setup();
                const child = yield* makeReplica({
                    namespace: "offline-child",
                    ir,
                    tables: yield* Memory.make(),
                    live: false,
                    network: { online: Effect.succeed(false), changes: Stream.never },
                    backend: {
                        ...owned,
                        ...parent,
                        liveQuery: undefined,
                        acknowledgeDelivery: undefined,
                    },
                });
                yield* child.demand.acquire(subset).pipe(Effect.timeout(500));
                expect(yield* child.get("Item", "one")).toEqual({ id: "one" });
                expect((yield* child.status.get).networkOnline).toBe(false);
            })
        )
    );
});

test("a parent without selected delivery can only serve one-shot children", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { owned, parent } = yield* setup();
                const result = yield* Effect.result(
                    makeReplica({
                        namespace: "invalid",
                        ir,
                        tables: yield* Memory.make(),
                        backend: {
                            ...owned,
                            ...parent,
                            liveQuery: undefined,
                            acknowledgeDelivery: undefined,
                        },
                    })
                );
                expect(result).toMatchObject({ _tag: "Failure", failure: { kind: "InvalidConfiguration" } });
            })
        )
    );
});

test.each(["RateLimited", "Forbidden"] as const)(
    "a snapshot stream reports %s after readiness, respects retry delays and releases its scope",
    async (kind) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const { owned, parent } = yield* setup();
                    const disconnect = yield* Deferred.make<void>();
                    let attempts = 0,
                        active = 0;
                    const owner = yield* Scope.fork(yield* Effect.scope);
                    const child = yield* makeReplica({
                        namespace: "live",
                        ir,
                        tables: yield* Memory.make(),
                        backend: {
                            ...owned,
                            ...parent,
                            ...testSessions({
                                ...parent.fixture,
                                openDelivery: (session, view, policy) =>
                                    Effect.gen(function* () {
                                        const attempt = yield* Effect.acquireRelease(
                                            Effect.sync(() => {
                                                active++;
                                                return ++attempts;
                                            }),
                                            () =>
                                                Effect.sync(() => {
                                                    active--;
                                                })
                                        );
                                        const subscription = yield* parent.fixture.openDelivery!(
                                            session,
                                            view,
                                            { ...policy, snapshotOnly: true }
                                        );
                                        return {
                                            ...subscription,
                                            frames: subscription.frames.pipe(
                                                Stream.mergeEffect(
                                                    attempt === 1
                                                        ? Deferred.await(disconnect).pipe(
                                                              Effect.andThen(
                                                                  Effect.fail(
                                                                      new BackendError({
                                                                          operation: "LiveQuery",
                                                                          kind,
                                                                          retryable: kind === "RateLimited",
                                                                          retryAfterMs: 2500,
                                                                          message: "Stopped.",
                                                                      })
                                                                  )
                                                              )
                                                          )
                                                        : Effect.never
                                                )
                                            ),
                                        };
                                    }),
                            }),
                        },
                    }).pipe(Scope.provide(owner));
                    yield* Scope.provide(child.demand.acquire(subset), owner);
                    expect(yield* child.get("Item", "one")).toEqual({ id: "one" });
                    yield* Deferred.succeed(disconnect, undefined);
                    yield* TestClock.adjust(0);
                    expect((yield* child.status.get).replicationError?.kind).toBe(kind);
                    expect(active).toBe(0);
                    yield* TestClock.adjust(2499);
                    expect(attempts).toBe(1);
                    yield* TestClock.adjust(1);
                    expect(attempts).toBe(kind === "RateLimited" ? 2 : 1);
                    expect((yield* child.status.get).replicationError?.kind).toBe(
                        kind === "RateLimited" ? undefined : kind
                    );
                    yield* Scope.close(owner, Exit.void);
                    expect(active).toBe(0);
                    const stopped = attempts;
                    yield* TestClock.adjust(60000);
                    expect(attempts).toBe(stopped);
                })
            ).pipe(Effect.provide(TestClock.layer()))
        );
    }
);

test.each(["failure", "defect"] as const)(
    "initial subscription %s fails waiting readers and releases acquisition",
    async (mode) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const { owned, parent } = yield* setup();
                    let active = 0;
                    const child = yield* makeReplica({
                        namespace: "terminal",
                        ir,
                        tables: yield* Memory.make(),
                        backend: {
                            ...owned,
                            ...parent,
                            ...testSessions({
                                ...parent.fixture,
                                openDelivery: () =>
                                    Effect.gen(function* () {
                                        yield* Effect.acquireRelease(
                                            Effect.sync(() => active++),
                                            () =>
                                                Effect.sync(() => {
                                                    active--;
                                                })
                                        );
                                        return yield* mode === "defect"
                                            ? Effect.die("private startup detail")
                                            : Effect.fail(
                                                  new BackendError({
                                                      operation: "LiveQuery",
                                                      kind: "Forbidden",
                                                      retryable: false,
                                                      message: "Stopped.",
                                                  })
                                              );
                                    }),
                            }),
                        },
                    });
                    const result = yield* Effect.result(
                        Effect.scoped(child.demand.acquire(subset)).pipe(Effect.timeout(1000))
                    );
                    expect(result).toMatchObject({
                        _tag: "Failure",
                        failure: { kind: mode === "defect" ? "Internal" : "Forbidden" },
                    });
                    expect(active).toBe(0);
                })
            )
        );
    }
);
