import { IR, whenSyncAccepted, type LoadSubsetOptions } from "@tanstack/db";
import { Deferred, Effect, Queue, Stream } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { replicatedCollectionOptions, scopedCollection } from "./collections.js";
import type { ReplicaService } from "@party-stack/ontology-replica";
import type { ObjectSubset } from "@party-stack/ontology-spec/query/ir";

const fences = vi.hoisted(() => ({
    revisions: new WeakMap<object, number>(),
    reads: new WeakMap<object, number>(),
}));
vi.mock("@party-stack/ontology-replica/infrastructure", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@party-stack/ontology-replica/infrastructure")>();
    const { Effect } = await import("effect");
    return {
        ...actual,
        observeReplicaRows: (replica: { rows: (subset: unknown) => unknown }, subset: unknown) =>
            replica.rows(subset),
        readVisibleRevision: (replica: ReplicaService) =>
            fences.revisions.has(replica)
                ? Effect.sync(() => {
                      fences.reads.set(replica, (fences.reads.get(replica) ?? 0) + 1);
                      return fences.revisions.get(replica)!;
                  })
                : undefined,
    };
});

type Row = { id: string; rank: number; value: string };
type Batch = {
    revision: number;
    reset: boolean;
    rows: readonly { key: string; value: Row }[];
    removed: readonly string[];
};
type Observer = {
    subset: ObjectSubset;
    queue: Queue.Enqueue<Batch>;
    closed: boolean;
    delivered: number;
};
const ir: ReplicaService["ir"] = {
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
                { name: "id", displayName: "Id", type: { kind: "string", value: {} } },
                { name: "rank", displayName: "Rank", type: { kind: "integer", value: {} } },
                { name: "value", displayName: "Value", type: { kind: "string", value: {} } },
            ],
        },
    ],
};
const snapshot = (revision: number, ...rows: Row[]): Batch => ({
    revision,
    reset: true,
    rows: rows.map((value) => ({ key: value.id, value })),
    removed: [],
});
const where = (name: string, field: string, value: unknown): LoadSubsetOptions => ({
    where: new IR.Func(name, [new IR.PropRef([field]), new IR.Value(value)]),
});
const point = (id: string) => where("eq", "id", id);
const row = (id: string, value: string, rank = 1): Row => ({ id, value, rank });

const fixture = Effect.fnUntraced(function* (
    options: {
        native?: boolean;
        initial?: (subset: ObjectSubset, index: number) => Batch | undefined;
        acquire?: (subset: ObjectSubset, index: number) => Effect.Effect<void>;
        observerOpened?: (observer: Observer, index: number) => void;
    } = {}
) {
    const observers: Observer[] = [];
    const acquisitions: { subset: ObjectSubset; released: boolean }[] = [];
    let onCommit: (() => void) | undefined;
    let holdCommit: (() => Promise<void> | undefined) | undefined;
    let commits = 0;
    const replica = {
        ir,
        readSubset: () => Effect.succeed([]),
        demand: {
            acquire: (subset: ObjectSubset) =>
                Effect.gen(function* () {
                    const index = acquisitions.length;
                    yield* Effect.acquireRelease(
                        Effect.sync(() => {
                            const acquisition = { subset, released: false };
                            acquisitions.push(acquisition);
                            return acquisition;
                        }),
                        (acquisition) =>
                            Effect.sync(() => {
                                acquisition.released = true;
                            })
                    );
                    if (options.acquire) yield* options.acquire(subset, index);
                }),
        },
        rows: (subset: ObjectSubset) =>
            Stream.unwrap(
                Effect.gen(function* () {
                    const queue = yield* Queue.unbounded<Batch>();
                    const index = observers.length;
                    const observer = yield* Effect.acquireRelease(
                        Effect.sync(() => {
                            const observer: Observer = { subset, queue, closed: false, delivered: 0 };
                            observers.push(observer);
                            options.observerOpened?.(observer, index);
                            return observer;
                        }),
                        (observer) =>
                            Effect.sync(() => {
                                observer.closed = true;
                            }).pipe(Effect.andThen(Queue.shutdown(queue)))
                    );
                    const initial = options.initial?.(subset, index);
                    return Stream.concat(
                        initial ? Stream.make(initial) : Stream.empty,
                        Stream.fromQueue(queue)
                    ).pipe(
                        Stream.tap(() =>
                            Effect.sync(() => {
                                observer.delivered++;
                            })
                        )
                    );
                })
            ),
    } as unknown as ReplicaService;
    if (options.native !== false) fences.revisions.set(replica, 0);
    const config = yield* replicatedCollectionOptions<Row>({
        id: "revisioned-native-observations",
        objectType: "Item",
        replica,
        getKey: (value) => value.id,
    });
    const sync = config.sync.sync;
    const source = yield* scopedCollection({
        ...config,
        sync: {
            ...config.sync,
            sync: (methods) =>
                sync({
                    ...methods,
                    commit: () => {
                        commits++;
                        const receipt = methods.commit();
                        onCommit?.();
                        const held = holdCommit?.();
                        return held ? Promise.resolve(whenSyncAccepted(receipt)).then(() => held) : receipt;
                    },
                }),
        },
    });
    const lease = source.subscribeChanges(() => {});
    yield* Effect.addFinalizer(() => Effect.sync(() => lease.unsubscribe()));
    return {
        source,
        observers,
        acquisitions,
        commits: () => commits,
        revision: (value: number) => fences.revisions.set(replica, value),
        fenceReads: () => fences.reads.get(replica) ?? 0,
        load: (subset: LoadSubsetOptions) => source._sync.loadSubset(subset),
        unload: (subset: LoadSubsetOptions) => source._sync.unloadSubset(subset),
        publish: (observer: Observer, batch: Batch) => Queue.offerUnsafe(observer.queue, batch),
        onCommit: (callback: () => void) => {
            onCommit = callback;
        },
        holdCommit: (callback: () => Promise<void> | undefined) => {
            holdCommit = callback;
        },
    };
});

test("an observed empty point still waits for its own upstream acquisition", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const gate = yield* Deferred.make<void>();
                const f = yield* fixture({ initial: () => snapshot(0), acquire: () => Deferred.await(gate) });
                const first = point("missing"),
                    second = point("missing");
                let completed = 0;
                const one = Promise.resolve(f.load(first)).then(() => {
                    completed++;
                });
                const two = Promise.resolve(f.load(second)).then(() => {
                    completed++;
                });
                void one.catch(() => undefined);
                void two.catch(() => undefined);
                yield* Effect.promise(() => vi.waitFor(() => expect(f.acquisitions).toHaveLength(2)));
                yield* Effect.yieldNow;
                expect(f.observers).toHaveLength(1);
                expect(completed).toBe(0);
                yield* Deferred.succeed(gate, undefined);
                yield* Effect.promise(() => Promise.all([one, two]));
                expect(completed).toBe(2);
                expect(f.source.size).toBe(0);
            })
        )
    );
});

test("a synchronous positive point remains usable while each upstream lease is still acquiring", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const gate = yield* Deferred.make<void>();
                yield* Effect.addFinalizer(() => Deferred.succeed(gate, undefined));
                const f = yield* fixture({
                    initial: () => snapshot(0, row("one", "Ready locally")),
                    acquire: () => Deferred.await(gate),
                });
                expect(f.load(point("one"))).toBe(true);
                expect(f.load(point("one"))).toBe(true);
                expect(f.observers).toHaveLength(1);
                expect(f.acquisitions).toHaveLength(2);
                expect(f.source.get("one")?.value).toBe("Ready locally");
            })
        )
    );
});
