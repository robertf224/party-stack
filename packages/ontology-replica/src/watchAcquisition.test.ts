import { BackendError, makeOntologyBackend } from "@party-stack/ontology-backend";
import { objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { Type } from "@party-stack/ontology-spec";
import { eq, evaluateQuery, field, type Query } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Table, type TablesService } from "@party-stack/ontology-storage/tables";
import { makeNetworkConnectivity } from "@party-stack/runtime";
import { Deferred, Effect, Exit, Fiber, PubSub, Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect, test } from "vitest";
import { makeReplica } from "./testing.js";
import type { OntologyBackendService, SubsetWatchEvent } from "@party-stack/ontology-backend";
import type { OntologyIR } from "@party-stack/ontology-spec";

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
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "value", displayName: "Value", type: Type.integer({}) },
            ],
        },
    ],
};
const subset = { objectType: "Item" };
const point = (id: string) => ({ objectType: "Item", query: { where: eq(field("id"), id) } });
const until = <E, R>(predicate: Effect.Effect<boolean, E, R>) =>
    Effect.repeat(Effect.yieldNow, { until: () => predicate }).pipe(Effect.asVoid);
const fixture = Effect.fnUntraced(function* (
    watch: NonNullable<OntologyBackendService["watch"]>,
    settings?: {
        withAsyncPageRead?: TablesService["withAsyncPageRead"];
        beforeResponse?: Effect.Effect<void>;
        onCoverageScan?: (query: Query) => void;
        startSync?: boolean;
        applyAction?: OntologyBackendService["applyAction"];
    }
) {
    const tables = { ...(yield* Memory.make()), withAsyncPageRead: settings?.withAsyncPageRead };
    const network = yield* makeNetworkConnectivity(true);
    let values = ["a", "b"].map((id) => ({ key: id, value: { id, value: 0 } }));
    let loads = 0;
    const replica = yield* makeReplica({
        namespace: "watch-acquisition",
        ir,
        tables: settings?.onCoverageScan
            ? {
                  ...tables,
                  read: (body) =>
                      tables.read((tx) =>
                          body({
                              ...tx,
                              query: new Proxy(tx.query, {
                                  apply(target, receiver, args) {
                                      const [table, query] = args as Parameters<typeof tx.query>;
                                      if (
                                          "name" in table &&
                                          table.name ===
                                              JSON.stringify(["replica", "watch-acquisition", "coverage"])
                                      )
                                          settings.onCoverageScan?.(query ?? {});
                                      return Reflect.apply(target, receiver, args);
                                  },
                              }),
                          })
                      ),
              }
            : tables,
        connectivity: network,
        startSync: settings?.startSync ?? false,
        demand: { idleRetentionMs: 0 },
        objectCacheGc: false,
        execute: () => Effect.void,
        backend: makeOntologyBackend({
            ir,
            name: "watch-test",
            sourceId: "watch-test",
            supportsIdempotency: false,
            applyAction: settings?.applyAction ?? (() => Effect.die("Unexpected action")),
            executeFunction: () => Effect.void,
            watch,
            scan: (request) =>
                Effect.gen(function* () {
                    const compiled = yield* compileObjectSubset(ir, request);
                    loads++;
                    if (settings?.beforeResponse) yield* settings.beforeResponse;
                    return {
                        rows: evaluateQuery(values, compiled.query),
                        complete: true,
                    };
                }),
        }),
    });
    return {
        replica,
        tables,
        network,
        get loads() {
            return loads;
        },
        edit(value: number) {
            values = values.map((row) => ({ ...row, value: { ...row.value, value } }));
        },
        remove(id: string) {
            values = values.filter((row) => row.key !== id);
        },
    };
});

test("fresh reads wait for actual watch acquisition while demand and unrelated sync remain usable", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const opening = yield* Deferred.make<void>();
                const release = yield* Deferred.make<void>();
                const f = yield* fixture((request) =>
                    Effect.gen(function* () {
                        if (JSON.stringify(request).includes('"a"')) {
                            yield* Deferred.succeed(opening, undefined);
                            yield* Deferred.await(release);
                        }
                        return Stream.never;
                    })
                );
                yield* f.replica.demand(point("a"));
                yield* Deferred.await(opening);
                const read = yield* f.replica.syncSubset(point("a")).pipe(Effect.forkScoped);
                // This second demand cannot complete if watch setup owns the publication gate.
                yield* f.replica.demand(point("b"));
                yield* f.replica.syncSubset(point("b"));
                expect(f.loads).toBe(1);
                expect(yield* f.replica.get("Item", "a")).toBeUndefined();
                f.edit(1);
                yield* Deferred.succeed(release, undefined);
                yield* Fiber.join(read);
                expect(f.loads).toBe(2);
                expect(yield* f.replica.get("Item", "a")).toEqual({ id: "a", value: 1 });
            })
        ).pipe(Effect.timeout("2 seconds"))
    );
});

test("an acquired buffered watch observes a mutation before its first snapshot", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const registered = yield* Deferred.make<void>();
                const release = yield* Deferred.make<void>();
                const hints = yield* PubSub.unbounded<void>();
                const f = yield* fixture(
                    () =>
                        Effect.gen(function* () {
                            const subscription = yield* PubSub.subscribe(hints);
                            yield* Deferred.succeed(registered, undefined);
                            yield* Deferred.await(release);
                            return Stream.fromSubscription(subscription);
                        }),
                    { startSync: true }
                );
                yield* f.replica.demand(subset);
                yield* Deferred.await(registered);
                expect(f.loads).toBe(0);
                f.edit(1);
                yield* PubSub.publish(hints, undefined);
                yield* Deferred.succeed(release, undefined);
                yield* f.replica.syncSubset(subset);
                yield* until(f.tables.read((tx) => f.replica.hasCoverage(tx, subset)));
                expect(yield* f.replica.get("Item", "a")).toEqual({ id: "a", value: 1 });
                expect(f.loads).toBe(1);
            })
        ).pipe(Effect.timeout("2 seconds"))
    );
});

test("warm coverage and offline local reads do not wait for a newly opening watch", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const opening = yield* Deferred.make<void>();
                const release = yield* Deferred.make<void>();
                let attempt = 0;
                const f = yield* fixture(() =>
                    ++attempt === 1
                        ? Effect.succeed(Stream.never)
                        : Effect.gen(function* () {
                              yield* Deferred.succeed(opening, undefined);
                              yield* Deferred.await(release);
                              return Stream.never;
                          })
                );
                yield* f.replica.demand(subset);
                yield* f.replica.syncSubset(subset);
                yield* f.replica.demand(point("a"));
                yield* Deferred.await(opening);
                yield* f.replica.syncSubset(point("a"));
                expect(f.loads).toBe(1);
                yield* f.network.set(false);
                yield* f.replica.demand(point("missing"));
                yield* f.replica.syncSubset(point("missing"));
                expect(f.loads).toBe(1);
                expect(yield* f.replica.get("Item", "a")).toEqual({ id: "a", value: 0 });
            })
        ).pipe(Effect.timeout("2 seconds"))
    );
});

test("releasing demand interrupts watch acquisition and wakes a waiting fresh read", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const opening = yield* Deferred.make<void>();
                const closed = yield* Deferred.make<void>();
                const f = yield* fixture(() =>
                    Effect.gen(function* () {
                        yield* Effect.acquireRelease(Deferred.succeed(opening, undefined), () =>
                            Deferred.succeed(closed, undefined)
                        );
                        return yield* Effect.never;
                    })
                );
                const owner = yield* Scope.make();
                yield* f.replica.demand(subset).pipe(Scope.provide(owner));
                yield* Deferred.await(opening);
                const read = yield* f.replica.syncSubset(subset).pipe(Effect.forkScoped);
                yield* Scope.close(owner, Exit.void);
                yield* Deferred.await(closed);
                yield* Fiber.join(read);
                expect(f.loads).toBe(0);
                expect((yield* f.replica.status).demands).toEqual([]);
            })
        ).pipe(Effect.timeout("2 seconds"))
    );
});

test("a failed acquisition permits finite reads and reconnect becomes healthy only after acquisition", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const retrying = yield* Deferred.make<void>();
                const release = yield* Deferred.make<void>();
                let attempt = 0;
                const f = yield* fixture(() =>
                    ++attempt === 1
                        ? Effect.fail(
                              new BackendError({
                                  operation: "watch",
                                  kind: "Unavailable",
                                  retryable: true,
                                  message: "Disconnected",
                              })
                          )
                        : Effect.gen(function* () {
                              yield* Deferred.succeed(retrying, undefined);
                              yield* Deferred.await(release);
                              return Stream.never;
                          })
                );
                yield* f.replica.demand(subset);
                yield* until(
                    f.replica.status.pipe(Effect.map((status) => Boolean(status.demands[0]?.watchError)))
                );
                yield* f.replica.syncSubset(subset);
                expect(f.loads).toBe(1);
                yield* TestClock.adjust(1_000);
                yield* Deferred.await(retrying);
                expect((yield* f.replica.status).demands[0]).toMatchObject({
                    watchers: 0,
                    watchError: { kind: "Unavailable" },
                });
                f.edit(2);
                yield* Deferred.succeed(release, undefined);
                yield* until(
                    f.replica.status.pipe(
                        Effect.map(
                            (status) => status.demands[0]?.watchers === 1 && !status.demands[0]?.watchError
                        )
                    )
                );
                yield* f.replica.syncSubset(subset);
                expect(f.loads).toBe(2);
                expect(yield* f.replica.get("Item", "a")).toEqual({ id: "a", value: 2 });
            })
        ).pipe(Effect.provide(TestClock.layer()))
    );
});

test("a ready quiet watch needs no first event and makes only one cold load", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture(() => Effect.succeed(Stream.never));
                yield* f.replica.demand(subset);
                yield* f.replica.syncSubset(subset);
                expect(f.loads).toBe(1);
                expect((yield* f.replica.status).demands[0]).toMatchObject({
                    watchers: 1,
                    watchError: undefined,
                });
            })
        ).pipe(Effect.timeout("2 seconds"))
    );
});

test("marking demanded data stale reloads a subset a healthy watch keeps current", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture(() => Effect.succeed(Stream.never));
                yield* f.replica.demand(subset);
                yield* f.replica.syncSubset(subset);
                expect(f.loads).toBe(1);
                // A change the watch never reported: an ordinary checkpoint trusts the watch.
                f.edit(2);
                yield* f.replica.syncOnce;
                expect(f.loads).toBe(1);
                expect(yield* f.replica.get("Item", "a")).toEqual({ id: "a", value: 0 });
                yield* f.replica.markDemandedStale;
                // Rows stay readable until the reload replaces them.
                expect(yield* f.replica.get("Item", "a")).toEqual({ id: "a", value: 0 });
                yield* f.replica.syncOnce;
                expect(f.loads).toBe(2);
                expect(yield* f.replica.get("Item", "a")).toEqual({ id: "a", value: 2 });
            })
        ).pipe(Effect.timeout("2 seconds"))
    );
});

const changeFeed = Effect.fnUntraced(function* () {
    const events = yield* PubSub.unbounded<SubsetWatchEvent>();
    const watch: NonNullable<OntologyBackendService["watch"]> = () =>
        Effect.map(PubSub.subscribe(events), (subscription) => Stream.fromSubscription(subscription));
    return { events, watch };
});
const valueOf = (
    replica: { get: (type: string, key: string) => Effect.Effect<unknown, BackendError> },
    key: string
) => Effect.map(replica.get("Item", key), (row) => (row as { value?: number } | undefined)?.value);

test("watch row changes apply without reloading, and an exit is read back by key", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const feed = yield* changeFeed();
                const f = yield* fixture(feed.watch);
                yield* f.replica.demand(subset);
                yield* f.replica.syncSubset(subset);
                expect(f.loads).toBe(1);
                yield* PubSub.publish(feed.events, {
                    changes: [
                        { kind: "put", key: "a", value: { id: "a", value: 5 } },
                        { kind: "put", key: "c", value: { id: "c", value: 7 } },
                        { kind: "delete", key: "b" },
                    ],
                });
                yield* until(Effect.map(valueOf(f.replica, "c"), (value) => value === 7));
                expect(yield* valueOf(f.replica, "a")).toBe(5);
                expect(yield* f.replica.get("Item", "b")).toBeUndefined();
                expect(f.loads).toBe(1);
                // The subset is still maintained by the watch: a checkpoint does not reload it.
                yield* f.replica.syncOnce;
                expect(f.loads).toBe(1);
                // "a" left the subset: one keyed read finds it changed; "c" is gone.
                f.edit(9);
                yield* PubSub.publish(feed.events, {
                    changes: [
                        { kind: "exit", key: "a" },
                        { kind: "exit", key: "c" },
                    ],
                });
                yield* until(Effect.map(valueOf(f.replica, "a"), (value) => value === 9));
                expect(yield* f.replica.get("Item", "c")).toBeUndefined();
                expect(f.loads).toBe(2);
            })
        ).pipe(Effect.timeout("2 seconds"))
    );
});

test("watch row changes wait while our own action is in flight, then reload", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const feed = yield* changeFeed();
                const sending = yield* Deferred.make<void>();
                const reply = yield* Deferred.make<void>();
                let f: Effect.Success<ReturnType<typeof fixture>> | undefined;
                f = yield* fixture(feed.watch, {
                    applyAction: (action) =>
                        Effect.gen(function* () {
                            yield* Deferred.succeed(sending, undefined);
                            yield* Deferred.await(reply);
                            f!.edit(3);
                            return {
                                operationId: action.id,
                                outcome: "committed" as const,
                                affected: [{ objectType: "Item", keys: ["a", "b"] }],
                            };
                        }),
                });
                yield* f.replica.demand(subset);
                yield* f.replica.syncSubset(subset);
                yield* f.replica.enqueue({ id: "mine", name: "noop", parameters: {} }, { optimistic: false });
                const dispatch = yield* f.replica.syncOnce.pipe(Effect.forkScoped);
                yield* Deferred.await(sending);
                // The source already includes our edit; the watch reports it before our receipt.
                const before = f.loads;
                yield* PubSub.publish(feed.events, {
                    changes: [{ kind: "put", key: "a", value: { id: "a", value: 3 } }],
                });
                yield* Effect.sleep("20 millis");
                // Held: the synced base does not move while our action awaits its receipt.
                expect(yield* valueOf(f.replica, "a")).toBe(0);
                yield* Deferred.succeed(reply, undefined);
                yield* Fiber.join(dispatch);
                yield* f.replica.syncOnce;
                // The receipt is read back before anything else is applied.
                expect(f.loads).toBeGreaterThan(before);
                expect(yield* valueOf(f.replica, "a")).toBe(3);
                expect(yield* valueOf(f.replica, "b")).toBe(3);
            })
        ).pipe(Effect.timeout("2 seconds"))
    );
});

test("admitting a freshly proven single query avoids scanning same-type coverage", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                let scans = 0;
                const f = yield* fixture(() => Effect.succeed(Stream.never), {
                    onCoverageScan: () => {
                        scans++;
                    },
                });
                const query = point("a");
                yield* f.replica.demand(query);
                yield* f.replica.syncSubset(query);
                expect(scans).toBeGreaterThan(0);
                scans = 0;
                yield* f.replica.syncSubset(query);
                const page = { objectType: "Item", query: { where: eq(field("id"), "a"), limit: 8 } };
                yield* f.replica.demand(page);
                yield* f.replica.syncSubset(page);
                yield* f.replica.syncSubset(page, { resultType: "cached" });
                expect(scans).toBe(0);
                expect(f.loads).toBe(1);
                expect(yield* f.replica.get("Item", "a")).toEqual({ id: "a", value: 0 });
            })
        ).pipe(Effect.timeout("2 seconds"))
    );
});

test("a worker lets a queued watch send run before coverage scans without waiting for the response", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const events: string[] = [];
                const response = yield* Deferred.make<void>();
                const f = yield* fixture(
                    () =>
                        Effect.gen(function* () {
                            yield* Effect.forkScoped(
                                // Queue a timer for the next turn. The test clock runs
                                // equal deadlines in the order they were registered.
                                Effect.sleep(1).pipe(
                                    Effect.andThen(
                                        Effect.sync(() => {
                                            events.push("send");
                                        })
                                    )
                                ),
                                { startImmediately: true }
                            );
                            yield* Deferred.await(response);
                            return Stream.never;
                        }),
                    {
                        withAsyncPageRead: (read) => read,
                        onCoverageScan: () => {
                            events.push("scan");
                        },
                    }
                );
                const session = yield* f.replica.openClient();

                yield* f.replica.subscribeClient(session, {
                    generation: 1,
                    query: { select: [] },
                });
                events.length = 0;
                const update = yield* f.replica
                    .updateClientView(session, {
                        generation: 2,
                        query: objectDocument(objectSubset("Item", point("b").query)),
                    })
                    .pipe(Effect.forkScoped({ startImmediately: true }));
                yield* TestClock.adjust(1);
                yield* Fiber.join(update);
                yield* until(Effect.sync(() => events.includes("scan") && events.includes("send")));
                expect(events[0]).toBe("send");
                expect(f.loads).toBe(0);
                yield* Deferred.succeed(response, undefined);
                yield* f.replica.syncSubset(point("b"));
                expect(f.loads).toBe(1);
            })
        ).pipe(Effect.provide(TestClock.layer()), Effect.timeout("2 seconds"))
    );
});

test("fresh coverage reads exclude invalidated history in storage and accept absent and false flags", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const scans: Query[] = [];
                const f = yield* fixture(() => Effect.succeed(Stream.never), {
                    onCoverageScan: (query) => scans.push(query),
                });
                const coverage = Table.make<{ subset: { objectType: string }; invalidated?: boolean }>({
                    name: JSON.stringify(["replica", "watch-acquisition", "coverage"]),
                });
                const rows = [
                    { key: "removed", value: { subset, invalidated: true } },
                    { key: "confirmed", value: { subset, invalidated: false } },
                    { key: "implicit", value: { subset } },
                    { key: "elsewhere", value: { subset: { objectType: "Another" } } },
                ];
                yield* f.replica.demand(point("a"));
                yield* f.replica.syncSubset(point("a"));
                expect(f.loads).toBe(1);
                expect(scans.length).toBeGreaterThan(0);
                for (const query of scans) {
                    const keys = evaluateQuery<{ subset: typeof subset; invalidated?: boolean }>(
                        rows,
                        query
                    ).map((row) => String(row.key));
                    expect(keys.sort((a, b) => a.localeCompare(b))).toEqual(["confirmed", "implicit"]);
                }
                // SQL can filter before returning row data only for projected fields.
                expect(yield* f.tables.indexes(coverage)).toEqual(
                    expect.arrayContaining([
                        expect.objectContaining({ field: field("invalidated") }),
                        expect.objectContaining({ field: field("subset", "objectType") }),
                    ])
                );
            })
        ).pipe(Effect.timeout("2 seconds"))
    );
});

test("opening a quiet watch wakes readers without recapturing unchanged client rows", async () => {
    let scans = 0;
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const watch = yield* Deferred.make<void>();
                const response = yield* Deferred.make<void>();
                const f = yield* fixture(() => Deferred.await(watch).pipe(Effect.as(Stream.never)), {
                    withAsyncPageRead: (query) => {
                        scans++;
                        return query;
                    },
                    beforeResponse: Deferred.await(response),
                });
                // Drain the initial connectivity notification before subscribing.
                yield* TestClock.adjust(1);
                const client = yield* f.replica.openClient();
                const delivery = yield* f.replica.subscribeClient(client, {
                    generation: 1,
                    query: objectDocument(objectSubset("Item", point("a").query)),
                });
                const received: boolean[] = [];
                yield* Stream.runForEach(delivery.frames, (frame) =>
                    Effect.gen(function* () {
                        if (!frame.end) return;
                        received.push(frame.metadata?.coverage[0]?.complete === true);
                        yield* delivery.acknowledge(frame);
                    })
                ).pipe(Effect.forkScoped);
                yield* until(Effect.sync(() => received.length > 0));
                expect(received).toEqual([false]);
                yield* TestClock.adjust(100);
                expect(scans).toBe(1);
                const updates = yield* f.replica.subscribeChanges;
                yield* Deferred.succeed(watch, undefined);
                yield* Stream.runHead(updates);
                yield* until(Effect.sync(() => f.loads === 1));
                // While the response is outstanding, let any pending delivery wake run.
                yield* TestClock.adjust(100);
                expect(scans).toBe(1);
                yield* Deferred.succeed(response, undefined);
                yield* until(Effect.sync(() => received.includes(true)));
                expect(received).toEqual([false, true]);
                expect(f.loads).toBe(1);
            })
        ).pipe(Effect.provide(TestClock.layer()), Effect.timeout("3 seconds"))
    );
});

test("dropping a link retires watches and reconnect repairs the gap without waiting for a retry", () =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                let attempts = 0;
                let active = 0;
                const f = yield* fixture(
                    () =>
                        Effect.acquireRelease(
                            Effect.sync(() => {
                                attempts++;
                                active++;
                                return Stream.never;
                            }),
                            () =>
                                Effect.sync(() => {
                                    active--;
                                })
                        ),
                    { startSync: true }
                );
                yield* f.replica.demand(subset);
                yield* f.replica.syncSubset(subset);
                expect(f.loads).toBe(1);
                expect(active).toBe(1);
                yield* f.network.set(false);
                yield* TestClock.adjust(0);
                expect(active).toBe(0);
                f.edit(7);
                yield* TestClock.adjust("10 minutes");
                expect(attempts).toBe(1);
                expect(f.loads).toBe(1);
                expect((yield* f.replica.get("Item", "a"))?.value).toBe(0);
                yield* f.network.set(true);
                yield* TestClock.adjust(0);
                yield* f.replica.syncSubset(subset);
                expect(attempts).toBe(2);
                expect(active).toBe(1);
                expect((yield* f.replica.get("Item", "a"))?.value).toBe(7);
            })
        ).pipe(Effect.provide(TestClock.layer()), Effect.timeout("3 seconds"))
    ));
