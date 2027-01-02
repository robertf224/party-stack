import { BackendError } from "@party-stack/ontology-backend";
import { liveQueryHandler } from "@party-stack/ontology-backend";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { replicaSessions } from "@party-stack/ontology-replica/infrastructure";
import { Type, type OntologyIR } from "@party-stack/ontology-spec";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Runtime } from "@party-stack/runtime";
import { makeTestRuntime } from "@party-stack/runtime/testing";
import { memoryRuntimeFixture } from "@party-stack/runtime/testing";
import { Effect, Exit, Scope, Fiber, Deferred } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { replicaController } from "../../../ontology-replica/lib/internal.js";
import { makeReplica as makeNativeReplica } from "../../../ontology-replica/lib/service.js";
import { observe } from "../live/observe.test-support.js";
import { makeReplicaOntologyView } from "./view.js";
import type { OntologyReplica } from "../live/OntologyReplica.js";
import type { ActionRequest } from "@party-stack/ontology-backend";
import type { OwnedTransaction } from "@party-stack/ontology-backend/owned";

// Deterministic control fixtures exercise the private controller's manual outbox,
// while the production one-shot facade deliberately rejects enqueue.
const makeReplica = Effect.fnUntraced(function* (options: Parameters<typeof makeNativeReplica>[0]) {
    const replica = yield* makeNativeReplica(options);
    return options.live === false
        ? { ...replica, outbox: { ...replica.outbox, enqueue: replicaController(replica).enqueue } }
        : replica;
});
const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Note",
            displayName: "Note",
            pluralDisplayName: "Notes",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "title", displayName: "Title", type: Type.string({}) },
            ],
        },
    ],
    actionTypes: [{ name: "rename", displayName: "Rename", parameters: [] }],
};
const rename = (tx: OwnedTransaction, invocation: ActionRequest) =>
    tx.put("Note", { id: "one", title: invocation.parameters.title });

test("SDK commands start local work before returning their Promise and never run after closure", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const runtime = yield* makeTestRuntime(memoryRuntimeFixture("test", "immediate-command"));
                const backend = yield* ownedFixture({
                    namespace: "immediate-owner",
                    ir,
                    tables: yield* Memory.make(),
                    mutators: { rename },
                });
                const replica = yield* makeReplica({
                    namespace: "immediate-view",
                    ir,
                    tables: runtime.tables,
                    backend,
                    mutators: { rename },
                    live: false,
                    cache: { objects: false },
                });
                const owner = yield* Scope.fork(yield* Effect.scope);
                let starts = 0;
                const view = yield* Scope.provide(
                    makeReplicaOntologyView({
                        ir,
                        context: {},
                        attachments: {} as OntologyReplica["attachments"],
                        replica: {
                            ...replica,
                            actions: {
                                ...replica.actions,
                                apply: (request) =>
                                    Effect.sync(() => {
                                        starts++;
                                        return {
                                            operationId: request.id,
                                            outcome: "committed" as const,
                                            affected: [],
                                        };
                                    }),
                            },
                        },
                    }).pipe(Effect.provideService(Runtime, runtime)),
                    owner
                );
                const result = view.actions.rename!({});
                expect(starts).toBe(1);
                yield* Effect.promise(() => result);
                yield* Scope.close(owner, Exit.void);
                yield* Effect.promise(() => expect(view.actions.rename!({})).rejects.toBeDefined());
                expect(starts).toBe(1);
            })
        )
    );
});

test.each(["incremental", "snapshot"] as const)(
    "parent outbox controls propagate through %s replication without a bridge sync pass",
    async (delivery) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const adapter = memoryRuntimeFixture("test", `outbox-controls-${delivery}`);
                    yield* Effect.addFinalizer(() =>
                        Effect.promise(async () => {
                            await adapter.cleanup?.();
                        })
                    );
                    const runtime = yield* makeTestRuntime(adapter);
                    const owned = yield* ownedFixture({
                        namespace: "controls-server",
                        ir,
                        tables: yield* Memory.make(),
                        mutators: { rename },
                    });
                    let dispatches = 0;
                    const owner = yield* makeReplica({
                        namespace: "controls-owner",
                        ir,
                        tables: yield* Memory.make(),
                        backend: {
                            ...owned,
                            applyAction: () => {
                                dispatches++;
                                return Effect.fail(
                                    new BackendError({
                                        operation: "applyAction",
                                        kind: "ValidationFailed",
                                        message: "Invalid title.",
                                        retryable: false,
                                        actionOutcome: "not-committed",
                                    })
                                );
                            },
                        },
                        mutators: { rename },
                        live: false,
                        cache: { objects: false },
                    });
                    yield* replicaController(owner).enqueue({
                        id: "controlled",
                        name: "rename",
                        parameters: { title: "old" },
                    });
                    yield* Effect.result(owner.syncOnce);
                    const parent = replicaSessions(owner);
                    const child = yield* makeReplica({
                        namespace: "controls-child",
                        ir,
                        tables: runtime.tables,
                        backend: {
                            ...owned,
                            sourceId: owner.sourceId,
                            ...parent,
                            liveQuery: liveQueryHandler(parent.liveQuery, {
                                acknowledge: parent.liveQuery?.acknowledge ?? {},
                                open: (document, { delivery: request }) =>
                                    parent.liveQuery(document, {
                                        delivery: {
                                            ...request,
                                            policy: {
                                                ...request.policy,
                                                snapshotOnly: delivery === "snapshot",
                                            },
                                        },
                                    }),
                            }),
                        },
                        mutators: { rename },
                        cache: { objects: false },
                    });
                    const view = yield* makeReplicaOntologyView({
                        ir,
                        context: {},
                        replica: {
                            ...child,
                            syncOnce: Effect.die("Outbox controls must not run a bridge sync pass."),
                        },
                        attachments: {} as OntologyReplica["attachments"],
                    }).pipe(Effect.provideService(Runtime, runtime));
                    yield* Effect.promise(async () => {
                        const entries = await observe(view.outbox.entries);
                        await vi.waitFor(() =>
                            expect(entries().find((entry) => entry.id === "controlled")).toMatchObject({
                                status: "blocked",
                            })
                        );
                        await view.outbox.retry("controlled");
                        await vi.waitFor(() =>
                            expect(entries().find((entry) => entry.id === "controlled")).toMatchObject({
                                status: "queued",
                            })
                        );
                        await view.outbox.edit("controlled", (request) => {
                            request.parameters.title = "corrected";
                        });
                        await vi.waitFor(() =>
                            expect(
                                entries().find((entry) => entry.id === "controlled")?.request.parameters.title
                            ).toBe("corrected")
                        );
                        expect(
                            (await Effect.runPromise(replicaController(owner).pending))[0]?.failureOutcome
                        ).toBe("not-committed");
                        await view.outbox.remove("controlled");
                        await vi.waitFor(() =>
                            expect(entries().find((entry) => entry.id === "controlled")).toBeUndefined()
                        );
                    });
                    expect(yield* replicaController(owner).pendingActions).toEqual([]);
                    expect(yield* replicaController(child).pendingActions).toEqual([]);
                    expect(dispatches).toBe(1);
                })
            )
        );
    }
);

test.each(["pause", "discard-all"] as const)(
    "parent rejections preserve field issues with %s recovery",
    async (failureStrategy) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const adapter = memoryRuntimeFixture("test", "rejected-view");
                    yield* Effect.addFinalizer(() =>
                        Effect.promise(async () => {
                            await adapter.cleanup?.();
                        })
                    );
                    const runtime = yield* makeTestRuntime(adapter);
                    const owned = yield* ownedFixture({
                        namespace: "rejected-server",
                        ir,
                        tables: yield* Memory.make(),
                        mutators: { rename },
                    });
                    let invocations = 0;
                    const owner = yield* makeReplica({
                        namespace: "rejected-owner",
                        ir,
                        tables: yield* Memory.make(),
                        backend: {
                            ...owned,
                            applyAction: (invocation) =>
                                Effect.suspend(() => {
                                    invocations++;
                                    return invocation.parameters.title === "invalid"
                                        ? Effect.fail(
                                              new BackendError({
                                                  operation: "applyAction",
                                                  kind: "ValidationFailed",
                                                  message: "Invalid title.",
                                                  retryable: false,
                                                  actionOutcome: "not-committed",
                                                  issues: [
                                                      {
                                                          path: ["title"],
                                                          code: "TooShort",
                                                          category: "input",
                                                          source: "parameter",
                                                          messageSource: "standard",
                                                          message: "Choose a longer title.",
                                                      },
                                                  ],
                                              })
                                          )
                                        : owned.applyAction(invocation);
                                }),
                        },
                        mutators: { rename },
                        live: false,
                        cache: { objects: false },
                        outbox: { failureStrategy },
                    });
                    const child = yield* makeReplica({
                        namespace: "rejected-child",
                        ir,
                        tables: runtime.tables,
                        backend: {
                            ...owned,
                            sourceId: owner.sourceId,
                            ...replicaSessions(owner),
                        },
                        mutators: { rename },
                        live: false,
                        cache: { objects: false },
                    });
                    const view = yield* makeReplicaOntologyView({
                        ir,
                        context: {},
                        replica: child,
                        attachments: {} as OntologyReplica["attachments"],
                    }).pipe(Effect.provideService(Runtime, runtime));
                    yield* replicaController(child).retainActions();
                    const enqueue = Effect.fnUntraced(function* (id: string) {
                        const pending = yield* Effect.promise(() =>
                            view.outbox.enqueue({
                                idempotencyKey: id,
                                actionTypeName: "rename",
                                parameters: { title: "invalid" },
                            })
                        ).pipe(Effect.forkScoped({ startImmediately: true }));
                        yield* Effect.promise(() =>
                            vi.waitFor(async () => {
                                expect(
                                    (await Effect.runPromise(replicaController(child).pendingActions)).some(
                                        (entry) => entry.invocation.id === id
                                    )
                                ).toBe(true);
                            })
                        );
                        // This manual fixture advances forwarding before awaiting durable acceptance.
                        yield* child.syncOnce;
                        return yield* Fiber.join(pending);
                    });
                    const first = yield* enqueue("correct");
                    yield* child.syncOnce;
                    yield* Effect.result(owner.syncOnce);
                    yield* child.syncOnce;
                    yield* Effect.promise(async () => {
                        await expect(first.completed).rejects.toMatchObject({
                            kind: "ValidationFailed",
                            actionOutcome: "not-committed",
                            issues: [{ path: ["title"], code: "TooShort" }],
                        });
                    });
                    const entries = yield* Effect.promise(() => observe(view.outbox.entries));
                    if (failureStrategy === "discard-all") {
                        expect(entries().find((entry) => entry.id === "correct")).toBeUndefined();
                        expect(yield* replicaController(owner).pendingActions).toEqual([]);
                        expect(yield* replicaController(child).pendingActions).toEqual([]);
                        const lateWait = yield* Effect.result(child.outbox.wait("correct"));
                        expect(lateWait).toMatchObject({
                            _tag: "Failure",
                            failure: { kind: "ValidationFailed", issues: [{ path: ["title"] }] },
                        });
                        return;
                    }
                    expect(entries().find((entry) => entry.id === "correct")).toMatchObject({
                        status: "blocked",
                        attempts: 1,
                        lastError: {
                            kind: "ValidationFailed",
                            issues: [{ path: ["title"], code: "TooShort" }],
                        },
                    });
                    yield* Effect.promise(() =>
                        view.outbox.edit("correct", (request) => {
                            request.parameters.title = "corrected";
                        })
                    );
                    // This fixture disables background replication and advances it explicitly.
                    yield* child.syncOnce;
                    expect(
                        (yield* replicaController(child).pendingActions)[0]?.invocation.parameters.title
                    ).toBe("corrected");
                    yield* Effect.result(owner.syncOnce);
                    yield* child.syncOnce;
                    yield* Effect.promise(() => view.outbox.wait("correct"));
                    expect(invocations).toBe(2);
                    expect((yield* owned.storage.read((tx) => tx.get("Note", "one")))?.title).toBe(
                        "corrected"
                    );
                    yield* enqueue("remove");
                    yield* child.syncOnce;
                    yield* Effect.result(owner.syncOnce);
                    yield* child.syncOnce;
                    yield* Effect.promise(() => view.outbox.remove("remove"));
                    yield* child.syncOnce;
                    yield* child.syncOnce;
                    expect(yield* replicaController(owner).pendingActions).toEqual([]);
                    expect(yield* replicaController(child).pendingActions).toEqual([]);
                    expect(yield* replicaController(child).receipt("remove")).toBeUndefined();
                    expect(invocations).toBe(3);
                })
            )
        );
    }
);

test("memory views await durable owner acceptance, inspect shared actions and survive an initiating tab closing", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const backend = yield* ownedFixture({
                    namespace: "view-server",
                    ir,
                    tables: yield* Memory.make(),
                    mutators: { rename },
                });
                const forwarding = yield* Deferred.make<void>();
                const allowForward = yield* Deferred.make<void>();
                const executing = yield* Deferred.make<void>();
                const allowExecute = yield* Deferred.make<void>();
                const owner = yield* makeReplica({
                    namespace: "view-owner",
                    ir,
                    tables: yield* Memory.make(),
                    backend: {
                        ...backend,
                        applyAction: (invocation) =>
                            Deferred.succeed(executing, undefined).pipe(
                                Effect.andThen(Deferred.await(allowExecute)),
                                Effect.andThen(backend.applyAction(invocation))
                            ),
                    },
                    mutators: { rename },
                    live: false,
                    cache: { objects: false },
                });
                const parent = replicaSessions(owner);
                const source = {
                    ...parent.speculative,
                    submit: (request: Parameters<typeof parent.speculative.submit>[0]) =>
                        Deferred.succeed(forwarding, undefined).pipe(
                            Effect.andThen(Deferred.await(allowForward)),
                            Effect.andThen(parent.speculative.submit(request))
                        ),
                };
                const open = Effect.fnUntraced(function* (name: string) {
                    const scope = yield* Scope.fork(yield* Effect.scope);
                    const tab = yield* Scope.provide(
                        Effect.gen(function* () {
                            const adapter = memoryRuntimeFixture("test", name);
                            yield* Effect.addFinalizer(() =>
                                Effect.promise(async () => {
                                    await adapter.cleanup?.();
                                })
                            );
                            const runtime = yield* makeTestRuntime(adapter);
                            const replica = yield* makeReplica({
                                namespace: name,
                                ir,
                                tables: runtime.tables,
                                backend: {
                                    ...backend,
                                    sourceId: owner.sourceId,
                                    ...parent,
                                    speculative: source,
                                },
                                mutators: { rename },
                                live: false,
                                cache: { objects: false },
                            });
                            const view = yield* makeReplicaOntologyView({
                                ir,
                                context: {},
                                replica,
                                writes: { defaultVisibility: "optimistic" },
                                attachments: {} as OntologyReplica["attachments"],
                            }).pipe(Effect.provideService(Runtime, runtime));
                            return { replica, view };
                        }),
                        scope
                    );
                    return { ...tab, scope };
                });
                const first = yield* open("first");
                const second = yield* open("second");
                yield* replicaController(second.replica).retainActions();
                yield* replicaController(second.replica).demand({ objectType: "Note" });
                let accepted = false;
                const submitting = yield* Effect.forkChild(
                    Effect.promise(() =>
                        first.view.outbox
                            .enqueue({
                                idempotencyKey: "rename",
                                actionTypeName: "rename",
                                parameters: { title: "Pending" },
                            })
                            .then((result) => {
                                accepted = true;
                                return result;
                            })
                    )
                );
                yield* Effect.promise(() =>
                    vi.waitFor(async () =>
                        expect(
                            (await Effect.runPromise(replicaController(first.replica).pending)).length
                        ).toBe(1)
                    )
                );
                expect(accepted).toBe(false);
                const firstEntries = yield* Effect.promise(() => observe(first.view.outbox.entries));
                const forwardingFiber = yield* Effect.forkChild(first.replica.syncOnce);
                yield* Deferred.await(forwarding);
                expect((yield* first.replica.outbox.entries)[0]).toMatchObject({
                    state: "sending",
                    forwarding: true,
                });
                yield* Effect.promise(() =>
                    vi.waitFor(() =>
                        expect(firstEntries().find((entry) => entry.id === "rename")).toMatchObject({
                            status: "sending",
                            attemptStage: "forwarding",
                        })
                    )
                );
                yield* Deferred.succeed(allowForward, undefined);
                yield* Fiber.join(forwardingFiber);
                const queued = yield* Fiber.join(submitting);
                expect(accepted).toBe(true);
                expect((yield* replicaController(owner).pending).map((entry) => entry.invocation.id)).toEqual(
                    ["rename"]
                );
                expect((yield* first.replica.outbox.entries)[0]).toMatchObject({
                    state: "queued",
                    forwarding: false,
                    attempts: 0,
                });
                yield* Effect.promise(() =>
                    vi.waitFor(() =>
                        expect(firstEntries().find((entry) => entry.id === "rename")).toMatchObject({
                            status: "queued",
                            attemptStage: "execution",
                            attempts: 0,
                        })
                    )
                );
                yield* second.replica.syncOnce;
                const secondEntries = yield* Effect.promise(() => observe(second.view.outbox.entries));
                expect((yield* second.replica.outbox.entries).map((entry) => entry.invocation.id)).toEqual([
                    "rename",
                ]);
                expect((yield* second.replica.get("Note", "one"))?.title).toBe("Pending");
                // Closing the tab cancels its local completion waiter, while the accepted action remains owned.
                void queued.completed.catch(() => undefined);
                yield* Scope.close(first.scope, Exit.void);
                expect((yield* replicaController(owner).pending).length).toBe(1);
                const dispatch = yield* Effect.forkChild(owner.syncOnce);
                yield* Deferred.await(executing);
                yield* second.replica.syncOnce;
                yield* Effect.promise(() =>
                    vi.waitFor(() =>
                        expect(secondEntries().find((entry) => entry.id === "rename")).toMatchObject({
                            status: "sending",
                            attemptStage: "execution",
                            attempts: 1,
                        })
                    )
                );
                yield* second.replica.syncOnce;
                expect((yield* second.replica.outbox.entries)[0]).toMatchObject({
                    state: "sending",
                    forwarding: false,
                    attempts: 1,
                });
                yield* Deferred.succeed(allowExecute, undefined);
                yield* Fiber.join(dispatch);
                yield* second.replica.syncOnce;
                expect(yield* second.replica.outbox.entries).toEqual([]);
                expect((yield* replicaController(second.replica).receipt("rename"))?.outcome).toBe(
                    "committed"
                );
                expect((yield* second.replica.get("Note", "one"))?.title).toBe("Pending");
            })
        )
    );
});
