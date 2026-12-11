import { it } from "@effect/vitest";
import { IR, type LoadSubsetOptions } from "@tanstack/db";
import { Deferred, Effect, Fiber, PubSub, Schema, Stream } from "effect";
import { expect, vi } from "vite-plus/test";
import { scopedCollection } from "./collections.js";
import { mirroredCollectionOptions } from "./mirror.js";

type Row = { id: string; group: string; rank: number };
type Batch = {
    revision: number;
    reset: boolean;
    rows: readonly { key: string; value: Row }[];
    removed: readonly string[];
};
const inGroup = (group: string): LoadSubsetOptions => ({
    where: new IR.Func("eq", [new IR.PropRef(["group"]), new IR.Value(group)]),
});
const point = (id: string): LoadSubsetOptions => ({
    where: new IR.Func("eq", [new IR.PropRef(["id"]), new IR.Value(id)]),
});

/** A replica stand-in: a store of visible rows at a revision, its change feed, and demands
 * whose readiness the test controls. */
const fixture = Effect.fnUntraced(function* (
    options: { readonly ready?: (subset: LoadSubsetOptions) => Effect.Effect<void> } = {}
) {
    const store = new Map<string, Row>();
    let revision = 0;
    let observers = 0;
    const feed = yield* PubSub.unbounded<Batch>();
    const acquisitions: { subset: LoadSubsetOptions; released: boolean }[] = [];
    let failure: unknown;
    const config = yield* mirroredCollectionOptions<Row>({
        id: "mirror",
        getKey: (row) => row.id,
        primaryKey: "id",
        rows: Stream.unwrap(
            Effect.gen(function* () {
                // Subscribe before the snapshot, so no change between them is missed.
                const changes = yield* PubSub.subscribe(feed);
                observers++;
                const snapshot: Batch = {
                    revision,
                    reset: true,
                    rows: [...store.values()].map((value) => ({ key: value.id, value })),
                    removed: [],
                };
                return Stream.concat(Stream.make(snapshot), Stream.fromSubscription(changes));
            })
        ),
        revision: Effect.sync(() => revision),
        acquire: (subset) =>
            Effect.gen(function* () {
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
                if (failure !== undefined) return yield* Effect.fail(failure);
                if (options.ready) yield* options.ready(subset);
            }),
    });
    const collection = yield* scopedCollection(config);
    /** Changes the store at the next revision and publishes the change. */
    const edit = (rows: readonly Row[], removed: readonly string[] = []) =>
        Effect.gen(function* () {
            for (const row of rows) store.set(row.id, row);
            for (const key of removed) store.delete(key);
            revision++;
            yield* PubSub.publish(feed, {
                revision,
                reset: false,
                rows: rows.map((value) => ({ key: value.id, value })),
                removed,
            });
        });
    /** Changes the store at the next revision now, and publishes the change once `wait` ends, as
     * a replica's commit reaches its observers after it is visible. */
    const editAfter = (rows: readonly Row[], wait: Effect.Effect<void>) =>
        Effect.sync(() => {
            for (const row of rows) store.set(row.id, row);
            revision++;
            const batch: Batch = {
                revision,
                reset: false,
                rows: rows.map((value) => ({ key: value.id, value })),
                removed: [],
            };
            Effect.runFork(Effect.andThen(wait, PubSub.publish(feed, batch)));
        });
    return {
        collection,
        acquisitions,
        editAfter,
        observers: () => observers,
        edit,
        visible: () => [...store.keys()].sort(),
        keys: () => [...collection.keys()].map(String).sort(),
        load: (subset: LoadSubsetOptions) => Promise.resolve(collection._sync.loadSubset(subset)),
        unload: (subset: LoadSubsetOptions) => collection._sync.unloadSubset(subset),
        failAcquisitions: (error: unknown) => {
            failure = error;
        },
    };
});

it.live("one observation mirrors every visible row, and each load holds its own demand", () =>
    Effect.scoped(
        Effect.gen(function* () {
            const f = yield* fixture();
            yield* f.edit([
                { id: "a1", group: "a", rank: 1 },
                { id: "b1", group: "b", rank: 1 },
            ]);
            const a = inGroup("a");
            const controller = new AbortController();
            const b = { ...inGroup("b"), signal: controller.signal };
            yield* Effect.promise(() => Promise.all([f.load(a), f.load(b)]));
            expect(f.observers()).toBe(1);
            expect(f.keys()).toEqual(["a1", "b1"]);
            expect(f.acquisitions.map((entry) => entry.released)).toEqual([false, false]);
            f.unload(a);
            controller.abort();
            yield* Effect.sleep(5);
            expect(f.acquisitions.map((entry) => entry.released)).toEqual([true, true]);
            // Releasing demand removes no row: the replica decides when rows go.
            expect(f.keys()).toEqual(["a1", "b1"]);
        })
    )
);

it.live("a load resolves only once the mirror holds the replica state its demand made ready", () =>
    Effect.scoped(
        Effect.gen(function* () {
            const gate = yield* Deferred.make<void>();
            let install: Effect.Effect<void> = Effect.void;
            // The demand becomes ready once the replica has installed its rows at a new revision,
            // as a load does. That commit reaches the mirror only when the gate opens.
            const f = yield* fixture({ ready: () => install });
            install = f.editAfter([{ id: "a1", group: "a", rank: 1 }], Deferred.await(gate));
            let resolved = false;
            const loading = f.load(inGroup("a")).then(() => {
                resolved = true;
            });
            yield* Effect.sleep(20);
            expect(resolved).toBe(false);
            yield* Deferred.succeed(gate, undefined);
            yield* Effect.promise(() => loading);
            // When the load resolved, its rows were already in the collection.
            expect(f.keys()).toEqual(["a1"]);
        })
    )
);

it.live("the mirror applies the replica's removals and resets, and leaves unchanged rows alone", () =>
    Effect.scoped(
        Effect.gen(function* () {
            const f = yield* fixture();
            yield* f.edit([
                { id: "a1", group: "a", rank: 1 },
                { id: "a2", group: "a", rank: 2 },
            ]);
            yield* Effect.promise(() => f.load(inGroup("a")));
            const before = f.collection.get("a1");
            yield* f.edit([], ["a2"]);
            yield* Effect.promise(() =>
                vi.waitFor(() => expect(f.keys()).toEqual(["a1"]), { timeout: 1_000 })
            );
            expect(f.collection.get("a1")).toBe(before);
        })
    )
);

it.live("a failed demand rejects its own load and leaves the collection usable", () =>
    Effect.scoped(
        Effect.gen(function* () {
            const f = yield* fixture();
            yield* f.edit([{ id: "a1", group: "a", rank: 1 }]);
            f.failAcquisitions(new Error("Unavailable"));
            const failed = yield* Effect.promise(() =>
                f.load(inGroup("a")).then(
                    () => false,
                    () => true
                )
            );
            expect(failed).toBe(true);
            expect(f.acquisitions.at(-1)?.released).toBe(true);
            expect(f.collection.status).not.toBe("error");
        })
    )
);

it.live("a present point row is shown at once while its demand still loads", () =>
    Effect.scoped(
        Effect.gen(function* () {
            const gate = yield* Deferred.make<void>();
            const f = yield* fixture({ ready: () => Deferred.await(gate) });
            yield* f.edit([{ id: "a1", group: "a", rank: 1 }]);
            yield* Effect.promise(() => vi.waitFor(() => expect(f.keys()).toEqual(["a1"])));
            expect(f.collection._sync.loadSubset(point("a1"))).toBe(true);
            expect(f.acquisitions).toHaveLength(1);
            yield* Deferred.succeed(gate, undefined);
        })
    )
);

const Step = Schema.Union([
    Schema.Struct({ kind: Schema.Literal("load"), group: Schema.Literals(["a", "b", "c"]) }),
    Schema.Struct({ kind: Schema.Literal("unload"), group: Schema.Literals(["a", "b", "c"]) }),
    Schema.Struct({
        kind: Schema.Literal("upsert"),
        id: Schema.Literals(["r1", "r2", "r3", "r4"]),
        group: Schema.Literals(["a", "b", "c"]),
    }),
    Schema.Struct({ kind: Schema.Literal("remove"), id: Schema.Literals(["r1", "r2", "r3", "r4"]) }),
]);

// Safety: once the replica stops changing, the collection holds exactly the replica's visible
// rows, and every demand is held exactly while its load is. Progress: every load resolves while
// the replica keeps changing, each demand taking a few milliseconds of clock time to be ready.
it.live.prop(
    "the mirror converges on the replica's rows, and loads complete while it keeps changing",
    [Schema.Array(Step).check(Schema.isMinLength(1), Schema.isMaxLength(25))],
    ([steps]) =>
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture({ ready: () => Effect.sleep("3 millis") });
                const failures: string[] = [];
                const held = new Map<string, LoadSubsetOptions>();
                const loads: Promise<boolean>[] = [];
                let rank = 0;
                // Interference: the replica keeps changing during the whole run.
                const churn = yield* Effect.forkScoped(
                    Effect.forever(
                        Effect.andThen(
                            f.edit([{ id: "noise", group: "z", rank: rank++ }]),
                            Effect.sleep("2 millis")
                        )
                    )
                );
                for (const step of steps) {
                    if (step.kind === "load" && !held.has(step.group)) {
                        const subset = inGroup(step.group);
                        held.set(step.group, subset);
                        loads.push(
                            Promise.race([
                                f.load(subset).then(() => true),
                                new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_000)),
                            ])
                        );
                    } else if (step.kind === "unload") {
                        const subset = held.get(step.group);
                        if (subset) f.unload(subset);
                        held.delete(step.group);
                    } else if (step.kind === "upsert")
                        yield* f.edit([{ id: step.id, group: step.group, rank: rank++ }]);
                    else if (step.kind === "remove") yield* f.edit([], [step.id]);
                    yield* Effect.sleep("1 millis");
                }
                const completed = yield* Effect.promise(() => Promise.all(loads));
                if (completed.some((done) => !done))
                    failures.push("a load did not complete while the replica kept changing");
                yield* Fiber.interrupt(churn);
                const settled = yield* Effect.promise(() =>
                    vi
                        .waitFor(() => expect(f.keys()).toEqual(f.visible()), { timeout: 1_000 })
                        .then(
                            () => true,
                            () => false
                        )
                );
                if (!settled)
                    failures.push(
                        `collection ${JSON.stringify(f.keys())} != replica ${JSON.stringify(f.visible())}`
                    );
                const unreleased = f.acquisitions.filter((entry) => !entry.released).length;
                if (unreleased !== held.size)
                    failures.push(`${unreleased} demands held for ${held.size} loads`);
                if (failures.length) return yield* Effect.fail(new Error(failures.join("; ")));
                return true;
            })
        ),
    { arbitrary: { runs: 30, seed: "collection-mirror-v1" }, timeout: 120_000 }
);
