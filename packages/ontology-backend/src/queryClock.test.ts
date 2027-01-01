import { it } from "@effect/vitest";
import { schema as s, type QueryDocument } from "@party-stack/ontology-spec";
import { compileQuery, lte, now, queryBuilder } from "@party-stack/ontology-spec/query";
import { Runtime } from "@party-stack/runtime";
import { makeTestRuntime, memoryRuntimeFixture } from "@party-stack/runtime/testing";
import { Clock, Effect, Fiber, Queue, Stream } from "effect";
import { TestClock } from "effect/testing";
import { Temporal } from "temporal-polyfill";
import { makeOwnedBackend } from "./owned.js";
import { liveQuery, makeOntologyBackend, type LiveQueryBatch } from "./query.js";
import { waitForQueryBoundary } from "./queryClock.js";

const ir = s.ontology({
    id: "deadlines",
    objectTypes: {
        Task: s.objectType({ primaryKey: "id", properties: { id: s.string(), due: s.timestamp() } }),
    },
});
const { document } = compileQuery({
    due: queryBuilder<typeof ir.Type>()
        .from({ t: "Task" })
        .where(({ t }) => lte(t.due, now())),
});
const head = (at: number | undefined, reset = false): LiveQueryBatch => ({
    completeness: "complete",
    reset,
    roots: {
        ...(reset ? { due: { kind: "rows" as const, removed: [], rows: [] } } : {}),
        nextBoundary0: {
            kind: "rows",
            removed: at === undefined ? ["k"] : [],
            rows:
                at === undefined
                    ? []
                    : [{ key: "k", value: { at: Temporal.Instant.fromEpochMilliseconds(at) }, after: null }],
        },
    },
});
it.effect(
    "native deltas move and remove a wake without leaking hidden roots or dropping progress",
    ({ expect }) =>
        Effect.gen(function* () {
            const queue = yield* Queue.unbounded<LiveQueryBatch>();
            const starts: number[] = [];
            let active = 0;
            const backend = makeOntologyBackend({
                execute: () => undefined,
                ir,
                name: "native",
                sourceId: "native",
                action: () => undefined,
                executeFunction: () => Effect.die("unused"),
                liveQuery: (bound: QueryDocument) =>
                    Stream.unwrap(
                        Effect.gen(function* () {
                            expect(bound.select).toHaveLength(2);
                            yield* Effect.acquireRelease(
                                Effect.sync(() => {
                                    active++;
                                }),
                                () =>
                                    Effect.sync(() => {
                                        active--;
                                    })
                            );
                            expect(active).toBe(1);
                            starts.push(yield* Clock.currentTimeMillis);
                            if (starts.length === 1)
                                return Stream.concat(Stream.make(head(20, true)), Stream.fromQueue(queue));
                            return Stream.concat(
                                Stream.make<[LiveQueryBatch]>({
                                    reset: true,
                                    completeness: "complete",
                                    roots: {
                                        due: {
                                            kind: "rows",
                                            removed: [],
                                            rows: [{ key: "k", value: { id: "k" }, after: null }],
                                        },
                                        nextBoundary0: {
                                            kind: "value",
                                            value: [{ at: Temporal.Instant.fromEpochMilliseconds(500) }],
                                        },
                                    },
                                }),
                                Stream.never
                            );
                        })
                    ),
            });
            const received: LiveQueryBatch[] = [];
            const consumer = yield* liveQuery(backend, ir, document).pipe(
                Stream.runForEach((batch) =>
                    Effect.sync(() => {
                        received.push(batch);
                    })
                ),
                Effect.forkScoped
            );
            yield* TestClock.adjust(1);
            yield* Queue.offer(queue, head(30));
            yield* TestClock.adjust(21);
            expect(starts).toEqual([0]);
            yield* Queue.offer(queue, head(undefined));
            yield* TestClock.adjust(10);
            expect(starts).toEqual([0]);
            yield* Queue.offer(queue, { ...head(40), completeness: "local" });
            yield* TestClock.adjust(9);
            expect(starts).toEqual([0, 40]);
            expect(received.map((b) => [b.completeness, Object.keys(b.roots)])).toEqual([
                ["complete", ["due"]],
                ["local", []],
                ["complete", ["due"]],
            ]);
            expect(received.at(-1)!.roots.due).toMatchObject({ rows: [{ key: "k" }] });
            yield* Fiber.interrupt(consumer);
            expect(active).toBe(0);
            yield* TestClock.adjust(1000);
            expect(starts).toEqual([0, 40]);
        })
);

it.effect("a malformed boundary fails instead of arming an immediate loop", ({ expect }) =>
    Effect.gen(function* () {
        const backend = makeOntologyBackend({
            execute: () => undefined,
            ir,
            name: "invalid",
            sourceId: "invalid",
            action: () => undefined,
            executeFunction: () => Effect.die("unused"),
            liveQuery: () => Stream.concat(Stream.make(head(0, true)), Stream.never),
        });
        expect(yield* liveQuery(backend, ir, document).pipe(Stream.runHead, Effect.result)).toMatchObject({
            _tag: "Failure",
            failure: { kind: "InvalidResponse" },
        });
    })
);

it.effect("a future date beyond the host timer range never wakes early", ({ expect }) =>
    Effect.gen(function* () {
        const at = 2 ** 32 + 250;
        const wake = yield* waitForQueryBoundary(at).pipe(Effect.forkScoped);
        yield* TestClock.adjust(at - 1);
        expect(wake.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust(1);
        yield* Fiber.join(wake);
    })
);

it.effect("an owned clock retains its plan through boundaries and re-arms after edits", ({ expect }) =>
    Effect.gen(function* () {
        const runtime = yield* makeTestRuntime(memoryRuntimeFixture("user", "clock"));
        const owner = yield* makeOwnedBackend({ ir }).pipe(Effect.provideService(Runtime, runtime));
        const write = (id: string, due: number) =>
            owner.storage.transaction((tx) =>
                tx.put("Task", { id, due: Temporal.Instant.fromEpochMilliseconds(due) })
            );
        yield* write("existing", 0);
        yield* write("first", 10);
        yield* write("second", 20);
        const frames: LiveQueryBatch[] = [];
        const subscription = yield* liveQuery(owner, ir, document).pipe(
            Stream.runForEach((batch) =>
                Effect.sync(() => {
                    frames.push(batch);
                })
            ),
            Effect.forkScoped
        );
        yield* TestClock.adjust(10);
        expect(frames.map((b) => b.reset)).toEqual([true, false]);
        expect(frames[1]!.roots).toMatchObject({ due: { rows: [{ key: "first" }], removed: [] } });
        yield* write("second", 30);
        yield* TestClock.adjust(10);
        expect(frames).toHaveLength(2);
        yield* write("first", 50);
        yield* TestClock.adjust(10);
        expect(frames[2]?.roots.due).toMatchObject({ rows: [], removed: ["first"] });
        expect(frames[3]?.roots.due).toMatchObject({ rows: [{ key: "second" }], removed: [] });
        yield* TestClock.adjust(20);
        expect(frames.map((b) => b.reset)).toEqual([true, false, false, false, false]);
        expect(frames[4]?.roots.due).toMatchObject({ rows: [{ key: "first" }], removed: [] });
        yield* Fiber.interrupt(subscription);
    })
);
