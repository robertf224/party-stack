import { it } from "@effect/vitest";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Table } from "@party-stack/ontology-storage/tables";
import { Deferred, Effect, Fiber, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";
import {
    makeDeliveryManager,
    type DeliveryManager,
    type DeliveryOpenOptions,
    type DeliveryResume,
    type DeliveryRecord,
    type DeliverySubscription,
} from "./delivery.js";

const row = (key: string) =>
    ({
        kind: "base",
        objectType: "Row",
        key,
        value: { id: key, value: key.length },
    }) satisfies DeliveryRecord;
const openView = Effect.fnUntraced(function* (
    manager: DeliveryManager,
    view: {
        readonly generation: number;
        readonly rowSelection: string;
        readonly keys: readonly string[];
        readonly resume?: DeliveryResume;
        readonly binding?: string;
    }
) {
    return yield* manager.open({
        binding: view.binding ?? "caller",
        identity: JSON.stringify({ generation: view.generation, selection: view.rowSelection }),
        rowSelection: view.rowSelection,
        resume: view.resume,
        policy: { maxSubscriptions: 1 },
        changes: Effect.succeed(Stream.never),
        capture: (_tx, emit) =>
            Effect.gen(function* () {
                for (const key of view.keys) yield* emit(row(key));
                return {
                    sourceId: "source",
                    schemaHash: "schema",
                    generation: view.generation,
                    revision: view.generation,
                    coverage: [],
                };
            }),
    });
});
const collect = Effect.fnUntraced(function* (subscription: DeliverySubscription) {
    return yield* subscription.frames.pipe(
        Stream.takeUntil((frame) => frame.end),
        Stream.runCollect
    );
});

it.effect.each([true, false])(
    "installed membership is reused across query changes (acknowledged: %s)",
    (acknowledged) =>
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const manager = yield* makeDeliveryManager({ tables, namespace: "query-reuse" });
            const first = yield* openView(manager, {
                generation: 1,
                rowSelection: "all rows",
                keys: ["one", "two"],
            });
            const initial = yield* collect(first);
            const installed = initial.at(-1)!;
            if (acknowledged) yield* first.acknowledge(installed);
            const second = yield* openView(manager, {
                generation: 2,
                rowSelection: "all rows plus the selected row one",
                keys: ["one", "two", "one"],
                resume: installed,
            });
            const next = yield* collect(second);
            expect(next).toHaveLength(1);
            expect(next[0]).toMatchObject({
                streamId: installed.streamId,
                sequence: installed.sequence + 1,
                previous: installed.sequence,
                kind: "patch",
                changes: [],
                metadata: { generation: 2 },
            });
            const sessions = Table.make<{ rowSelection: string }>({
                name: JSON.stringify(["query-reuse", "delivery", "sessions"]),
            });
            expect((yield* tables.get(sessions, installed.streamId))?.rowSelection).toBe(
                "all rows plus the selected row one"
            );
            yield* second.acknowledge(next[0]!);
        })
);

it.effect("query membership changes send only additions and removals, including a lost ACK", () =>
    Effect.gen(function* () {
        const tables = yield* Memory.make();
        const manager = yield* makeDeliveryManager({ tables, namespace: "query-delta" });
        const first = yield* openView(manager, {
            generation: 1,
            rowSelection: "first folder",
            keys: ["one", "two"],
        });
        const initial = yield* collect(first);
        const installed = initial.at(-1)!;
        // The client installed the target; its ACK did not reach the source.
        const second = yield* openView(manager, {
            generation: 2,
            rowSelection: "second folder",
            keys: ["two", "three"],
            resume: installed,
        });
        const next = yield* collect(second);
        expect(next[0]).toMatchObject({
            streamId: installed.streamId,
            sequence: 2,
            previous: 1,
            kind: "patch",
            metadata: { generation: 2 },
        });
        const changes = next.flatMap((frame) => frame.changes);
        expect(changes).toEqual([
            { kind: "put", record: row("three") },
            { kind: "remove", ref: { kind: "base", objectType: "Row", key: "one" } },
        ]);
        const expected = new Map([row("two"), row("three")].map((record) => [record.key, record]));
        const observed = new Map(
            initial
                .flatMap((frame) => frame.changes)
                .flatMap((change) =>
                    change.kind === "put" && change.record.kind === "base"
                        ? [[change.record.key, change.record] as const]
                        : []
                )
        );
        for (const change of changes) {
            if (change.kind === "put" && change.record.kind === "base")
                observed.set(change.record.key, change.record);
            if (change.kind === "remove" && "key" in change.ref) observed.delete(change.ref.key);
        }
        expect(observed).toEqual(expected);
        yield* second.acknowledge(next.at(-1)!);
    })
);

it.effect("a query change cannot reuse an uninstalled target", () =>
    Effect.gen(function* () {
        const tables = yield* Memory.make();
        const manager = yield* makeDeliveryManager({ tables, namespace: "query-uninstalled" });
        const first = yield* openView(manager, {
            generation: 1,
            rowSelection: "first folder",
            keys: ["one", "two"],
        });
        const initial = yield* collect(first);
        const second = yield* openView(manager, {
            generation: 2,
            rowSelection: "second folder",
            keys: ["two", "three"],
            resume: { streamId: initial[0]!.streamId, sequence: 0 },
        });
        const next = yield* collect(second);
        expect(next[0]).toMatchObject({ kind: "snapshot", sequence: 1, previous: 0 });
        expect(next[0]!.streamId).not.toBe(initial[0]!.streamId);
        expect(next.flatMap((frame) => frame.changes)).toEqual([
            { kind: "put", record: row("two") },
            { kind: "put", record: row("three") },
        ]);
        yield* second.acknowledge(next.at(-1)!);
    })
);

it.effect("query reuse never crosses the authenticated binding or retires its source view", () =>
    Effect.gen(function* () {
        const tables = yield* Memory.make();
        const manager = yield* makeDeliveryManager({ tables, namespace: "query-binding" });
        const first = yield* openView(manager, {
            generation: 1,
            rowSelection: "first query",
            keys: ["one"],
        });
        const initial = yield* collect(first);
        const installed = initial.at(-1)!;
        expect(
            yield* Effect.result(
                openView(manager, {
                    generation: 2,
                    rowSelection: "other query",
                    keys: ["one"],
                    resume: installed,
                    binding: "another caller",
                })
            )
        ).toMatchObject({ _tag: "Failure", failure: { kind: "HistoryExpired" } });
        const sessions = Table.make({ name: JSON.stringify(["query-binding", "delivery", "sessions"]) });
        expect(yield* tables.query(sessions)).toHaveLength(1);
        const second = yield* openView(manager, {
            generation: 2,
            rowSelection: "equivalent query",
            keys: ["one"],
            resume: installed,
        });
        const next = yield* collect(second);
        expect(next[0]).toMatchObject({ streamId: installed.streamId, kind: "patch", changes: [] });
        yield* second.acknowledge(next.at(-1)!);
    })
);

it.effect("committed query sources can reuse an installed target without a row-selection hint", () =>
    Effect.gen(function* () {
        const tables = yield* Memory.make();
        const manager = yield* makeDeliveryManager({ tables, namespace: "committed-query-reuse" });
        let generation = 1;
        const options: Omit<DeliveryOpenOptions, "identity"> = {
            binding: "source",
            changes: Effect.succeed(Stream.never),
            capture: (_tx, emit) =>
                emit(row("one")).pipe(
                    Effect.as({
                        sourceId: "source",
                        schemaHash: "schema",
                        revision: generation,
                        generation,
                        coverage: [],
                    })
                ),
        };
        const first = yield* manager.open({ ...options, identity: "first query" });
        const initial = yield* collect(first);
        generation++;
        const second = yield* manager.open({
            ...options,
            identity: "equivalent query",
            resume: initial.at(-1)!,
        });
        const next = yield* collect(second);
        expect(next[0]).toMatchObject({
            streamId: initial[0]!.streamId,
            kind: "patch",
            previous: 1,
            sequence: 2,
            changes: [],
            metadata: { generation: 2 },
        });
        yield* second.acknowledge(next.at(-1)!);
    })
);

it.effect("a superseded capture does not advance the installed diff or leak transaction writes", () =>
    Effect.gen(function* () {
        const tables = yield* Memory.make();
        const manager = yield* makeDeliveryManager({ tables, namespace: "coalescing" });
        const first = yield* openView(manager, { generation: 1, rowSelection: "old", keys: ["one", "two"] });
        const initial = (yield* collect(first)).at(-1)!;
        yield* first.acknowledge(initial);
        const markers = Table.make<number>({ name: "capture-side-effects" });
        let attempt = 0;
        const next = yield* manager.open({
            identity: "new",
            binding: "caller",
            resume: initial,
            changes: Effect.succeed(Stream.never),
            retrySuperseded: (generation) => (generation === 2 ? Effect.void : undefined),
            capture: (tx, emit) =>
                Effect.gen(function* () {
                    const generation = ++attempt + 1;
                    yield* tx.put(markers, generation, generation).pipe(Effect.orDie);
                    for (const key of generation === 2 ? ["one", "three", "temp"] : ["two", "three"])
                        yield* emit(row(key));
                    return {
                        sourceId: "source",
                        schemaHash: "schema",
                        generation,
                        revision: generation,
                        coverage: [],
                    };
                }),
        });
        const result = yield* collect(next);
        expect(attempt).toBe(2);
        expect(result).toHaveLength(1);
        expect(result[0]).toMatchObject({
            sequence: 2,
            previous: 1,
            kind: "patch",
            metadata: { generation: 3 },
            changes: [
                { kind: "put", record: { key: "three" } },
                { kind: "remove", ref: { key: "one" } },
            ],
        });
        expect(yield* tables.read((tx) => tx.keys(markers))).toEqual([3]);
    }).pipe(Effect.timeout("2 seconds"))
);

it.effect(
    "two supersessions skip both unpublished views but continuous edits cannot starve a shared row",
    () =>
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const manager = yield* makeDeliveryManager({ tables, namespace: "rapid-views" });
            const markers = Table.make<number>({ name: "attempts" });
            const waiting = yield* Deferred.make<void>();
            const superseded: number[] = [];
            let attempts = 0;
            const delivery = yield* manager.open({
                identity: "changing",
                binding: "caller",
                changes: Effect.succeed(Stream.never),
                retrySuperseded: (generation) => {
                    superseded.push(generation);
                    return Effect.andThen(Deferred.succeed(waiting, undefined), Effect.sleep("20 millis"));
                },
                capture: (tx, emit, checkpoint) =>
                    Effect.gen(function* () {
                        const generation = ++attempts;
                        yield* tx.put(markers, generation, generation).pipe(Effect.orDie);
                        yield* emit(row("stable"));
                        if (generation > 1 && checkpoint) yield* checkpoint(generation);
                        yield* emit(row(String(generation)));
                        return {
                            sourceId: "source",
                            schemaHash: "schema",
                            generation,
                            revision: generation,
                            coverage: [],
                        };
                    }),
            });
            const read = yield* Effect.forkChild(collect(delivery));
            yield* Deferred.await(waiting);
            yield* TestClock.adjust("50 millis");
            expect(read.pollUnsafe()).toBeDefined();
            const result = yield* Fiber.join(read);
            expect(attempts).toBe(3);
            expect(superseded).toEqual([1, 2]);
            expect(yield* tables.read((tx) => tx.keys(markers))).toEqual([3]);
            expect(result).toHaveLength(1);
            expect(result[0]).toMatchObject({
                sequence: 1,
                metadata: { generation: 3 },
                changes: [
                    { kind: "put", record: row("stable") },
                    { kind: "put", record: row("3") },
                ],
            });
        })
);

it.effect("a stalled replacement cannot starve a shared row", () =>
    Effect.gen(function* () {
        const tables = yield* Memory.make();
        const manager = yield* makeDeliveryManager({ tables, namespace: "stalled-view" });
        const waiting = yield* Deferred.make<void>();
        let attempts = 0;
        const delivery = yield* manager.open({
            identity: "stable",
            binding: "caller",
            changes: Effect.succeed(Stream.never),
            retrySuperseded: () => Effect.andThen(Deferred.succeed(waiting, undefined), Effect.never),
            capture: (_tx, emit) =>
                Effect.gen(function* () {
                    attempts++;
                    yield* emit(row("stable"));
                    return {
                        sourceId: "source",
                        schemaHash: "schema",
                        generation: 1,
                        revision: 1,
                        coverage: [],
                    };
                }),
        });
        const read = yield* Effect.forkChild(collect(delivery));
        yield* Deferred.await(waiting);
        yield* TestClock.adjust(300);
        const completed = read.pollUnsafe();
        expect(completed).toBeDefined();
        const result = yield* Fiber.join(read);
        expect(attempts).toBe(2);
        expect(result[0]?.changes).toEqual([{ kind: "put", record: row("stable") }]);
    })
);

it.effect("pending actions publish immediately even when the row selection changes during capture", () =>
    Effect.gen(function* () {
        const manager = yield* makeDeliveryManager({
            tables: yield* Memory.make(),
            namespace: "action-view",
        });
        let attempts = 0;
        const delivery = yield* manager.open({
            identity: "actions",
            binding: "caller",
            changes: Effect.succeed(Stream.never),
            retrySuperseded: () => Effect.void,
            capture: (_tx, emit) =>
                Effect.gen(function* () {
                    attempts++;
                    yield* emit(row("stable"));
                    yield* emit({
                        kind: "pending",
                        id: "edit",
                        value: {
                            invocation: { id: "edit", name: "update", parameters: {} },
                            requestIdentity: "edit",
                            state: "queued",
                            createdAt: 1,
                            sequence: 1,
                            optimistic: true,
                            attempts: 0,
                        },
                    });
                    return {
                        sourceId: "source",
                        schemaHash: "schema",
                        revision: 1,
                        generation: 1,
                        coverage: [],
                    };
                }),
        });
        const result = yield* collect(delivery);
        expect(attempts).toBe(1);
        expect(result[0]?.changes).toHaveLength(2);
        expect(result[0]?.changes[1]).toMatchObject({ kind: "put", record: { kind: "pending", id: "edit" } });
    })
);

it.effect("a read-back supersedes buffered changes without resending unchanged rows", () =>
    Effect.gen(function* () {
        const manager = yield* makeDeliveryManager({ tables: yield* Memory.make(), namespace: "refresh" });
        const stable = Array.from({ length: 250 }, (_, i) => "id" + i);
        const source = { rowSelection: "all", generation: 1 };
        const first = yield* openView(manager, { ...source, keys: [...stable, "kept", "dropped"] });
        const installed = (yield* collect(first)).at(-1)!;
        yield* first.acknowledge(installed);
        const second = yield* openView(manager, {
            ...source,
            generation: 2,
            keys: [...stable, "stale"],
            resume: installed,
        });
        const buffered = (yield* collect(second)).at(-1)!;
        expect(buffered.kind).toBe("patch");
        const resumed = yield* openView(manager, {
            ...source,
            generation: 2,
            keys: [...stable, "kept", "new"],
            resume: { streamId: installed.streamId, sequence: installed.sequence, refresh: true },
        });
        const fresh = yield* collect(resumed);
        expect(fresh[0]).toMatchObject({
            streamId: installed.streamId,
            previous: installed.sequence,
            kind: "patch",
        });
        const rows = fresh.flatMap((f) => f.changes);
        expect(rows).toContainEqual({ kind: "put", record: row("kept") });
        expect(rows).toContainEqual({ kind: "put", record: row("new") });
        expect(rows).toContainEqual({
            kind: "remove",
            ref: { kind: "base", objectType: "Row", key: "dropped" },
        });
        expect(rows).toHaveLength(4);
        expect(
            rows.some((r) => r.kind === "put" && r.record.kind === "base" && r.record.key === "stale")
        ).toBe(false);
        yield* resumed.acknowledge(fresh.at(-1)!);
    })
);
