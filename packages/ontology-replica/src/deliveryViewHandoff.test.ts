import { it } from "@effect/vitest";
import { objectDocument } from "@party-stack/ontology-backend";
import { makeOntologyBackend } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { o, type OntologyIR } from "@party-stack/ontology-spec";
import { eq, evaluateQuery, field } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Deferred, Effect, Exit, Fiber, Option, Schema, Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import { connectReplicaDelivery } from "./parent.js";
import { makeReplica, replicaStateSource } from "./testing.js";
import type { BoundParent } from "./parent.js";
import type { DeliverySubscription } from "@party-stack/ontology-backend/delivery";

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Item",
            displayName: "Item",
            pluralDisplayName: "Items",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: o.string({}) },
                { name: "group", displayName: "Group", type: o.string({}) },
            ],
        },
    ],
    actionTypes: [],
};
const rows = [
    { id: "a1", group: "a" },
    { id: "b1", group: "b" },
    { id: "c1", group: "c" },
];
const groupA = { objectType: "Item", query: { where: eq(field("group"), "a") } };
const groupB = { objectType: "Item", query: { where: eq(field("group"), "b") } };
const groupC = { objectType: "Item", query: { where: eq(field("group"), "c") } };

// Like an RPC client: subscribing returns at once, and the parent opens the subscription,
// acquiring its demand, only once its frames are consumed.
const lazySubscriptions = (source: BoundParent, inPlace: boolean, subscribed?: () => void): BoundParent => ({
    ...source,
    // Without in-place updates the child replaces its subscription on every view change.
    updateView: inPlace ? source.updateView : undefined,
    subscribe: (session, view, policy, resume) =>
        Effect.sync(() => {
            subscribed?.();
            let opened: DeliverySubscription | undefined;
            return {
                frames: Stream.unwrap(
                    // A round trip before the parent opens it.
                    Effect.map(
                        Effect.andThen(
                            Effect.sleep("30 millis"),
                            source.subscribe!(session, view, policy, resume)
                        ),
                        (subscription) => {
                            opened = subscription;
                            // Frames take time to cross too, so a view can change while a
                            // frame captured for the previous one is still on its way.
                            return subscription.frames.pipe(Stream.tap(() => Effect.sleep("20 millis")));
                        }
                    )
                ),
                acknowledge: (position) => (opened ? opened.acknowledge(position) : Effect.void),
            };
        }),
});

// A child replica fed by its owner's client delivery, as a browser tab is by its worker.
// The owner holds a selection's demand only while a subscription selects it. A view
// change either edits the open subscription in place, keeping the demand both views
// share, or replaces it. A replaced subscription ends like a disconnect: idle retention
// keeps the subsets that loaded, and a fetch that had not finished is cancelled.
const handoff = (options: { rapid: boolean; inPlace: boolean; idleRetentionMs?: number }) =>
    Effect.scoped(
        Effect.gen(function* () {
            const fetches = new Map<string, number>();
            const release = yield* Deferred.make<void>();
            const upstream = makeOntologyBackend({
                ir,
                name: "upstream",
                sourceId: "upstream",
                supportsIdempotency: false,
                executeFunction: () => Effect.void,
                applyAction: (request) => Effect.succeed({ operationId: request.id, outcome: "committed" }),
                scan: (request) =>
                    Effect.gen(function* () {
                        const subset = yield* compileObjectSubset(ir, request);
                        const key = JSON.stringify(subset.query?.where ?? null);
                        fetches.set(key, (fetches.get(key) ?? 0) + 1);
                        yield* Deferred.await(release);
                        return {
                            complete: true,
                            rows: evaluateQuery(
                                rows.map((value) => ({ key: value.id, value })),
                                subset.query ?? {}
                            ),
                        };
                    }),
            });
            const owner = yield* makeReplica({
                namespace: "handoff-owner",
                ir,
                tables: yield* Memory.make(),
                backend: upstream,
                execute: () => Effect.void,
                demand:
                    options.idleRetentionMs === undefined
                        ? undefined
                        : { idleRetentionMs: options.idleRetentionMs },
            });
            const child = yield* makeReplica({
                namespace: "handoff-child",
                ir,
                tables: yield* Memory.make(),
                source: lazySubscriptions(replicaStateSource(owner), options.inPlace),
                execute: () => Effect.void,
            });
            const fetchesOf = (subset: typeof groupA) => fetches.get(JSON.stringify(subset.query.where)) ?? 0;
            const until = (condition: () => boolean, label: string) =>
                Effect.gen(function* () {
                    for (let waited = 0; waited < 5_000; waited += 10) {
                        if (condition()) return;
                        yield* Effect.sleep("10 millis");
                    }
                    return yield* Effect.die(new Error(`${label}; fetches ${JSON.stringify([...fetches])}`));
                });

            yield* child.demand(groupA);
            const read = yield* Effect.forkScoped(child.syncSubset(groupA));
            yield* until(() => fetchesOf(groupA) === 1, "group A never fetched");
            // The view gains a subset while group A's fetch is still in flight. Rapid:
            // another change follows before the replacement has delivered anything.
            yield* child.demand(groupB);
            if (options.rapid) yield* Effect.andThen(Effect.sleep("10 millis"), child.demand(groupC));
            yield* until(() => fetchesOf(groupB) === 1, "group B never fetched");
            yield* Effect.sleep("100 millis");
            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(read);
            yield* child.syncSubset(groupB);

            expect(yield* child.get("Item", "a1")).toMatchObject({ id: "a1" });
            expect(yield* child.get("Item", "b1")).toMatchObject({ id: "b1" });
            // In place, group A's fetch survives the view change. Replacing the subscription ends
            // the old one, which cancels group A's unfinished fetch, so the new one fetches it again.
            expect(fetchesOf(groupA)).toBe(options.inPlace ? 1 : 2);
            expect(fetchesOf(groupB)).toBe(1);
        })
    );

it.live(
    "an in-place view change keeps the loads both views select, without idle retention",
    () => handoff({ rapid: false, inPlace: true, idleRetentionMs: 0 }),
    20_000
);
it.live(
    "rapid in-place view changes keep the loads they still select",
    () => handoff({ rapid: true, inPlace: true, idleRetentionMs: 0 }),
    20_000
);
it.live(
    "replacing a child's view cancels its unfinished loads and fetches them again",
    () => handoff({ rapid: false, inPlace: false }),
    20_000
);
it.live(
    "rapid replaced views cancel their unfinished loads and fetch them again",
    () => handoff({ rapid: true, inPlace: false }),
    20_000
);

// Views keep changing while selected subsets are still loading. In place, the child keeps
// one subscription, never fetches a subset again while some view still selects it, and
// every read of a selected subset completes while later changes keep arriving.
const Step = Schema.Struct({
    group: Schema.Literals(["a", "b", "c"]),
    select: Schema.Boolean,
    pauseMs: Schema.Literals([0, 5, 40]),
});
it.live.prop(
    "in-place view changes keep one subscription, never refetch a selected subset and keep reads completing",
    [Schema.Array(Step).check(Schema.isMinLength(1), Schema.isMaxLength(10))],
    ([steps]) =>
        Effect.scoped(
            Effect.gen(function* () {
                const fetches = new Map<string, number>();
                const upstream = makeOntologyBackend({
                    ir,
                    name: "upstream",
                    sourceId: "upstream",
                    supportsIdempotency: false,
                    executeFunction: () => Effect.void,
                    applyAction: (request) =>
                        Effect.succeed({ operationId: request.id, outcome: "committed" }),
                    scan: (request) =>
                        Effect.gen(function* () {
                            const subset = yield* compileObjectSubset(ir, request);
                            const key = JSON.stringify(subset.query?.where ?? null);
                            fetches.set(key, (fetches.get(key) ?? 0) + 1);
                            yield* Effect.sleep("30 millis");
                            return {
                                complete: true,
                                rows: evaluateQuery(
                                    rows.map((value) => ({ key: value.id, value })),
                                    subset.query ?? {}
                                ),
                            };
                        }),
                });
                const owner = yield* makeReplica({
                    namespace: "churn-owner",
                    ir,
                    tables: yield* Memory.make(),
                    backend: upstream,
                    execute: () => Effect.void,
                    demand: { idleRetentionMs: 0 },
                });
                let subscriptions = 0;
                const child = yield* makeReplica({
                    namespace: "churn-child",
                    ir,
                    tables: yield* Memory.make(),
                    source: lazySubscriptions(replicaStateSource(owner), true, () => subscriptions++),
                    execute: () => Effect.void,
                });
                const groups = { a: groupA, b: groupB, c: groupC };
                const held = new Map<string, Scope.Closeable>();
                const failures: string[] = [];
                const reads: Fiber.Fiber<boolean>[] = [];
                // Selected continuously since its first fetch: a second fetch is a restart.
                const continuous = new Set<string>();
                for (const step of steps) {
                    const subset = groups[step.group];
                    const lease = held.get(step.group);
                    if (step.select && !lease) {
                        const scope = yield* Scope.make();
                        yield* child.demand(subset).pipe(Scope.provide(scope));
                        held.set(step.group, scope);
                        continuous.add(step.group);
                        reads.push(
                            yield* Effect.forkScoped(
                                child.syncSubset(subset).pipe(
                                    Effect.timeoutOption("3 seconds"),
                                    Effect.map((done) => done._tag === "Some"),
                                    Effect.orElseSucceed(() => false)
                                )
                            )
                        );
                    } else if (!step.select && lease) {
                        held.delete(step.group);
                        continuous.delete(step.group);
                        yield* Scope.close(lease, Exit.void);
                    }
                    for (const group of continuous)
                        if ((fetches.get(JSON.stringify(groups[group as "a"].query.where)) ?? 0) > 1)
                            failures.push(`group ${group} was fetched again while selected`);
                    if (step.pauseMs) yield* Effect.sleep(step.pauseMs);
                }
                for (const read of reads)
                    if (!(yield* Fiber.join(read)))
                        failures.push("a read of a selected subset never completed");
                for (const [group] of held) {
                    const id = `${group}1`;
                    if ((yield* child.get("Item", id)) === undefined) failures.push(`${id} missing`);
                }
                if (subscriptions !== 1) failures.push(`subscribed ${subscriptions} times`);
                for (const scope of held.values()) yield* Scope.close(scope, Exit.void);
                if (failures.length) return yield* Effect.fail(new Error([...new Set(failures)].join("; ")));
                return true;
            })
        ),
    { arbitrary: { runs: 25, seed: "delivery-view-churn-v1" }, timeout: 120_000 }
);

const updateDuringCapture = (outboxMode: "unobserved" | "empty" | "pending") =>
    Effect.scoped(
        Effect.gen(function* () {
            const definition: OntologyIR = {
                ...ir,
                actionTypes: [{ name: "save", displayName: "Save", parameters: [], logic: [] }],
            };
            const inspectActions = outboxMode !== "unobserved";
            const entered = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            const upstream = yield* ownedFixture({
                ir: definition,
                namespace: "capture-upstream",
                tables: yield* Memory.make(),
                mutators: { save: () => Effect.void },
            });
            yield* upstream.storage.transaction((tx) =>
                Effect.forEach(rows, (row) => tx.put("Item", row), { discard: true })
            );
            let pages = 0;
            const parent = yield* makeReplica({
                ir: definition,
                namespace: "capture-owner",
                backend: upstream,
                execute: () => Effect.void,
                startSync: false,
                tables: {
                    ...(yield* Memory.make()),
                    withAsyncPageRead: (read) =>
                        Effect.gen(function* () {
                            pages++;
                            if (pages === 1) {
                                yield* Deferred.succeed(entered, undefined);
                                yield* Deferred.await(release);
                            }
                            return yield* read;
                        }),
                },
            });
            yield* parent.demand({ objectType: "Item" });
            yield* parent.syncOnce;
            if (outboxMode === "pending")
                yield* parent.enqueue({ id: "active-edit", name: "save", parameters: {} });
            const session = yield* parent.openClient();
            const delivery = yield* parent.subscribeClient(session, {
                generation: 1,
                query: objectDocument([
                    objectSubset("Item", groupA.query),
                    objectSubset("Item", groupB.query),
                    ...(inspectActions
                        ? [
                              {
                                  from: {
                                      source: { ontology: "system", objectType: "PendingAction" },
                                      binding: "row",
                                  },
                              },
                          ]
                        : []),
                ]),
                actionIds: [],
            });
            const next = yield* Effect.forkScoped(Stream.runHead(delivery.frames));
            yield* Deferred.await(entered);
            const update = yield* Effect.forkScoped(
                parent.updateClientView(session, {
                    generation: 2,
                    query: objectDocument([
                        objectSubset("Item", groupB.query),
                        objectSubset("Item", groupC.query),
                        ...(inspectActions
                            ? [
                                  {
                                      from: {
                                          source: { ontology: "system", objectType: "PendingAction" },
                                          binding: "row",
                                      },
                                  },
                              ]
                            : []),
                    ]),
                    actionIds: [],
                }),
                { startImmediately: true }
            );
            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(update);
            const first = Option.getOrThrow(yield* Fiber.join(next));
            if (outboxMode === "pending") {
                expect(first.metadata?.generation).toBe(1);
                expect(first.changes).toContainEqual(
                    expect.objectContaining({
                        kind: "put",
                        record: expect.objectContaining({ kind: "pending", id: "active-edit" }),
                    })
                );
                yield* delivery.acknowledge(first);
                return;
            }
            // Read A before the replacement. Don't read B for the abandoned
            // view as well as B and C for the replacement.
            expect(pages).toBe(3);
            expect(first).toMatchObject({
                kind: "snapshot",
                previous: 0,
                sequence: 1,
                end: true,
                metadata: { generation: 2 },
            });
            expect(
                first.changes
                    .map((change) =>
                        change.kind === "put" && change.record.kind === "base" ? change.record.key : undefined
                    )
                    .sort((a, b) => String(a).localeCompare(String(b)))
            ).toEqual(["b1", "c1"]);
            yield* delivery.acknowledge(first);
        })
    ).pipe(Effect.timeout("5 seconds"));

it.live("an update during a row capture replaces the unpublished view without losing shared rows", () =>
    updateDuringCapture("unobserved")
);
it.live("watching an empty outbox allows a superseded capture to stop between pages", () =>
    updateDuringCapture("empty")
);
it.live("a pending edit in a watched outbox survives replacement during capture", () =>
    updateDuringCapture("pending")
);

// The next capture starts at the transport ACK. If another selection is on the way,
// giving it a chance to arrive first avoids a full round trip for an intermediate view.
const ackDuringUpdate = (stalled: boolean) =>
    Effect.scoped(
        Effect.gen(function* () {
            const backend = yield* ownedFixture({
                ir,
                namespace: "ack-upstream",
                tables: yield* Memory.make(),
                mutators: {},
            });
            yield* backend.storage.transaction((tx) =>
                Effect.forEach(rows, (row) => tx.put("Item", row), { discard: true })
            );
            const parent = yield* makeReplica({
                ir,
                namespace: "ack-parent",
                tables: yield* Memory.make(),
                backend,
                startSync: false,
                execute: () => Effect.void,
            });
            yield* parent.demand({ objectType: "Item" });
            yield* parent.syncOnce;
            const direct = replicaStateSource(parent);
            const inTransit = yield* Deferred.make<void>();
            const arrive = yield* Deferred.make<void>();
            const updating = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            const events: string[] = [];
            const source: BoundParent = {
                ...direct,
                subscribe: (session, view, policy, resume) =>
                    Effect.map(direct.subscribe!(session, view, policy, resume), (delivery) => ({
                        ...delivery,
                        frames: delivery.frames.pipe(
                            Stream.tap(() =>
                                Deferred.succeed(inTransit, undefined).pipe(
                                    Effect.andThen(Deferred.await(arrive))
                                )
                            )
                        ),
                        acknowledge: (position) =>
                            Effect.suspend(() => {
                                events.push("ack");
                                return delivery.acknowledge(position);
                            }),
                    })),
                updateView: (session, view) =>
                    Effect.gen(function* () {
                        yield* Deferred.succeed(updating, undefined);
                        yield* Deferred.await(release);
                        yield* direct.updateView!(session, view);
                        events.push("updated");
                    }),
            };
            const child = yield* makeReplica({
                ir,
                namespace: "ack-child",
                tables: yield* Memory.make(),
                source,
                startSync: false,
                execute: () => Effect.void,
            });
            yield* child.demand(groupA);
            yield* connectReplicaDelivery(child, source);
            yield* Deferred.await(inTransit);
            yield* child.demand(groupB);
            yield* Deferred.await(updating);
            yield* Deferred.succeed(arrive, undefined);
            yield* TestClock.adjust(0);
            expect(yield* child.get("Item", "a1")).toMatchObject({ id: "a1" });
            expect(events).toEqual([]);
            if (stalled) {
                yield* TestClock.adjust(250);
                expect(events[0]).toBe("ack");
            }
            yield* Deferred.succeed(release, undefined);
            yield* TestClock.adjust(0);
            if (!stalled) expect(events.slice(0, 2)).toEqual(["updated", "ack"]);
            // Allow the producer to observe the transport ACK and deliver the new view.
            yield* TestClock.adjust(250);
            expect(yield* child.get("Item", "b1")).toMatchObject({ id: "b1" });
        })
    );

it.effect("a newer selection reaches the parent before the installed delivery unlocks another capture", () =>
    ackDuringUpdate(false)
);
it.effect("a stalled view change cannot indefinitely hold an installed delivery's ACK", () =>
    ackDuringUpdate(true)
);

it.effect("releasing an unfinished subset advances the child view while the parent reads its page", () =>
    Effect.scoped(
        Effect.gen(function* () {
            const backend = yield* ownedFixture({
                ir,
                namespace: "release-upstream",
                tables: yield* Memory.make(),
                mutators: {},
            });
            yield* backend.storage.transaction((tx) =>
                Effect.forEach(rows, (row) => tx.put("Item", row), { discard: true })
            );
            const entered = yield* Deferred.make<void>();
            const resume = yield* Deferred.make<void>();
            const owner = yield* makeReplica({
                namespace: "release-owner",
                ir,
                backend,
                startSync: false,
                execute: () => Effect.void,
                tables: {
                    ...(yield* Memory.make()),
                    withAsyncPageRead: (read) =>
                        Effect.gen(function* () {
                            yield* Deferred.succeed(entered, undefined);
                            yield* Deferred.await(resume);
                            return yield* read;
                        }),
                },
            });
            yield* owner.demand({ objectType: "Item" });
            yield* owner.syncOnce;
            const direct = replicaStateSource(owner);
            const published: number[] = [];
            const source: BoundParent = {
                ...direct,
                subscribe: (session, view, policy, resumeFrom) =>
                    Effect.map(direct.subscribe!(session, view, policy, resumeFrom), (delivery) => ({
                        ...delivery,
                        frames: delivery.frames.pipe(
                            Stream.tap((frame) =>
                                Effect.sync(() => {
                                    if (frame.metadata) published.push(frame.metadata.generation);
                                })
                            )
                        ),
                    })),
            };
            const child = yield* makeReplica({
                ir,
                namespace: "release-child",
                tables: yield* Memory.make(),
                source,
                startSync: false,
                demand: { idleRetentionMs: 5000 },
                execute: () => Effect.void,
            });
            const transient = yield* Scope.make();
            yield* child.demand(groupA).pipe(Scope.provide(transient));
            yield* child.demand(groupB);
            yield* connectReplicaDelivery(child, source);
            yield* Deferred.await(entered);
            const initial = yield* child.parentDeliveryGeneration;
            // The subscriber leaves before the first page arrives. No new read or
            // explicit view update is needed to notify the owner.
            yield* Scope.close(transient, Exit.void);
            yield* TestClock.adjust(0);
            yield* Deferred.succeed(resume, undefined);
            yield* TestClock.adjust(500);
            const latest = yield* child.parentDeliveryGeneration;
            expect(latest).toBe(initial + 1);
            expect(published[0]).toBe(latest);
            expect(yield* child.get("Item", "a1")).toBeUndefined();
            expect(yield* child.get("Item", "b1")).toMatchObject({ id: "b1" });
        })
    )
);

// The native SQLite driver has no per-query abort. Closing a consumer while
// its page is being read must still await that call before ending the transaction.
const interruptWorkerRead = () =>
    Effect.scoped(
        Effect.gen(function* () {
            const backend = yield* ownedFixture({
                ir,
                namespace: "interrupt-source",
                tables: yield* Memory.make(),
                mutators: {},
            });
            const entered = yield* Deferred.make<void>();
            const resume = yield* Deferred.make<void>();
            const events: string[] = [];
            const parent = yield* makeReplica({
                ir,
                tables: {
                    ...(yield* Memory.make()),
                    withAsyncPageRead: (read) =>
                        Effect.gen(function* () {
                            yield* Deferred.succeed(entered, undefined);
                            yield* Deferred.await(resume);
                            const rows = yield* read;
                            events.push("read");
                            return rows;
                        }),
                },
                namespace: "interrupt-parent",
                backend,
                startSync: false,
                execute: () => Effect.void,
            });
            const session = yield* parent.openClient();
            const subscription = yield* parent.subscribeClient(session, {
                generation: 1,
                query: objectDocument(objectSubset("Item", groupA.query)),
                actionIds: [],
            });
            const capture = yield* Effect.forkScoped(
                Stream.runHead(subscription.frames).pipe(
                    Effect.ensuring(
                        Effect.sync(() => {
                            events.push("closed");
                        })
                    )
                )
            );
            yield* Deferred.await(entered);
            const stop = yield* Effect.forkScoped(Fiber.interrupt(capture));
            yield* TestClock.adjust(0);
            const whileReading = [...events];
            yield* Deferred.succeed(resume, undefined);
            yield* Fiber.join(stop);
            expect(whileReading).toEqual([]);
            expect(events).toEqual(["read", "closed"]);
            expect(Exit.isFailure(yield* Fiber.await(capture))).toBe(true);
        })
    );

it.effect(
    "interrupting a worker subscription drains its outstanding page before releasing storage",
    interruptWorkerRead
);

it.effect("a replacement queued during coverage lookup wins before an obsolete view is published", () =>
    Effect.scoped(
        Effect.gen(function* () {
            const entered = yield* Deferred.make<void>();
            const finishLookup = yield* Deferred.make<void>();
            const tables = yield* Memory.make();
            const parent = yield* makeReplica({
                namespace: "slow-coverage",
                ir,
                backend: makeOntologyBackend({
                    ir,
                    name: "slow",
                    sourceId: "slow",
                    supportsIdempotency: false,
                    executeFunction: () => Effect.void,
                    applyAction: () => Effect.die("unexpected action"),
                    scan: () => Effect.never,
                }),
                startSync: false,
                execute: () => Effect.void,
                tables: {
                    ...tables,
                    withAsyncPageRead: (read) => read,
                    transaction: (body) =>
                        tables.transaction((tx) =>
                            body({
                                ...tx,
                                query: new Proxy(tx.query, {
                                    apply(target, receiver, args) {
                                        const [table] = args as Parameters<typeof tx.query>;
                                        const read = Reflect.apply(target, receiver, args);
                                        if (!("name" in table) || !table.name.includes('"coverage"'))
                                            return read;
                                        return Effect.gen(function* () {
                                            const span = yield* Effect.option(Effect.currentSpan);
                                            if (
                                                span._tag === "Some" &&
                                                span.value.name === "Delivery.capture"
                                            ) {
                                                yield* Deferred.succeed(entered, undefined);
                                                yield* Deferred.await(finishLookup);
                                            }
                                            return yield* read;
                                        });
                                    },
                                }),
                            })
                        ),
                },
            });
            const session = yield* parent.openClient();
            const delivery = yield* parent.subscribeClient(session, {
                generation: 1,
                query: objectDocument(objectSubset("Item", groupA.query)),
                actionIds: [],
            });
            const first = yield* Effect.forkScoped(Stream.runHead(delivery.frames));
            yield* Deferred.await(entered);
            // A queued worker message cannot run until synchronous decoding
            // finishes and the worker gives the event loop another turn.
            yield* TestClock.adjust(200);
            yield* Deferred.succeed(finishLookup, undefined);
            yield* TestClock.adjust(0);
            const update = yield* Effect.forkScoped(
                parent.updateClientView(session, {
                    generation: 2,
                    query: objectDocument(objectSubset("Item", groupB.query)),
                    actionIds: [],
                }),
                { startImmediately: true }
            );
            yield* TestClock.adjust(10);
            yield* Fiber.join(update);
            const frame = Option.getOrThrow(yield* Fiber.join(first));
            expect(frame).toMatchObject({
                sequence: 1,
                previous: 0,
                metadata: { generation: 2, coverage: [{ subset: groupB }] },
            });
            yield* delivery.acknowledge(frame);
        })
    )
);
