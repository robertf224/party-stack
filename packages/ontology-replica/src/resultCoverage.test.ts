import { it } from "@effect/vitest";
import { BackendError, liveQueryHandler } from "@party-stack/ontology-backend";
import { CurrentUser } from "@party-stack/ontology-backend/policy";
import { queryMaterializer, type LiveQueryBatch } from "@party-stack/ontology-backend/query";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { schema as s } from "@party-stack/ontology-spec";
import { compileQuery, count, min, sum, queryBuilder } from "@party-stack/ontology-spec/query";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect, Fiber, Queue, Stream } from "effect";
import { TestClock } from "effect/testing";
import { makeReplica } from "./service.js";

const ir = s.ontology({
    id: "league",
    objectTypes: {
        Score: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), team: s.string(), points: s.integer() },
        }),
    },
});
const rows = queryBuilder<typeof ir.Type>().from({ item: "Score" });
const document = compileQuery({
    totals: rows
        .groupBy(({ item }) => ({ team: item.team }))
        .orderBy(({ team }) => team)
        .select(({ team, item }) => ({ team, n: count(), total: sum(item.points), first: min(item.points) })),
}).document;
const score = (id: string, team: string, points: number) => ({ id, team, points });
const source = Effect.gen(function* () {
    return yield* ownedFixture({ ir, namespace: "source", tables: yield* Memory.make() });
});
const start = Effect.fnUntraced(function* (stream: Stream.Stream<LiveQueryBatch, BackendError>) {
    const queue = yield* Queue.unbounded<LiveQueryBatch, BackendError>();
    const fiber = yield* stream.pipe(
        Stream.runForEach((b) => Queue.offer(queue, b)),
        Effect.tapCause((cause) => Queue.failCause(queue, cause)),
        Effect.forkScoped
    );
    const material = queryMaterializer();
    const next = Effect.gen(function* () {
        const batch = yield* Queue.take(queue);
        const { data } = material.update(batch);
        return { batch, data };
    });
    return { next, queue, stop: Fiber.interrupt(fiber) };
});

it.effect("a late reader shares a maintained aggregate, which confers no object coverage", ({ expect }) =>
    Effect.gen(function* () {
        const origin = yield* source;
        const write = (id: string, team: string, points: number) =>
            origin.storage.transaction((tx) => tx.put("Score", score(id, team, points)));
        yield* write("a", "blue", 1);
        yield* write("b", "blue", 12);
        let streams = 0;
        let active = 0;
        const backend = {
            ...origin,
            liveQuery: liveQueryHandler((doc, options) => {
                const upstream = origin.liveQuery!(doc, options);
                if (!upstream) return;
                return Stream.unwrap(
                    Effect.gen(function* () {
                        streams++;
                        active++;
                        yield* Effect.addFinalizer(() =>
                            Effect.sync(() => {
                                active--;
                            })
                        );
                        return upstream;
                    })
                );
            }),
        };
        const replica = yield* makeReplica({
            ir,
            backend,
            tables: yield* Memory.make(),
            namespace: "cup",
            live: false,
        });
        const first = yield* start(replica.liveQuery(document));
        expect((yield* first.next).data.totals).toEqual([{ team: "blue", n: 2, total: 13, first: 1 }]);
        yield* write("a", "red", 8);
        const moved = yield* first.next;
        expect(moved.data.totals).toEqual([
            { team: "blue", n: 1, total: 12, first: 12 },
            { team: "red", n: 1, total: 8, first: 8 },
        ]);
        const other = yield* start(replica.liveQuery(structuredClone(document), { waitFor: "complete" }));
        const joined = yield* other.next;
        expect(joined.batch.reset).toBe(true);
        expect(joined.data).toEqual(moved.data);
        expect([streams, active]).toEqual([1, 1]);
        yield* first.stop;
        yield* origin.storage.transaction((tx) => tx.delete("Score", "b"));
        expect((yield* other.next).data.totals).toEqual([{ team: "red", n: 1, total: 8, first: 8 }]);
        const objects = compileQuery({
            rows: rows.select(({ item }) => ({ id: item.id, team: item.team, points: item.points })),
        }).document;
        expect(yield* replica.query(objects, { readFrom: "local" })).toEqual({ rows: [] });
        expect(yield* replica.query(objects, { readFrom: "replica", waitFor: "complete" })).toEqual({
            rows: [score("a", "red", 8)],
        });
        expect([streams, active]).toEqual([1, 1]);
        yield* other.stop;
        expect(active).toBe(0);
        const again = yield* start(replica.liveQuery(document));
        yield* again.next;
        expect([streams, active]).toEqual([2, 1]);
        yield* again.stop;
    })
);

const countPatch = (n: number, reset = false): LiveQueryBatch => ({
    revision: n,
    reset,
    completeness: "complete",
    roots: {
        totals: {
            kind: "rows",
            rows: [{ key: "team", value: { team: "red", n }, after: null }],
            removed: [],
        },
    },
});
const feed = Effect.gen(function* () {
    const origin = yield* source;
    const subscribers = yield* Queue.unbounded<Queue.Queue<LiveQueryBatch, BackendError>>();
    const backend = {
        ...origin,
        liveQuery: liveQueryHandler(() =>
            Stream.unwrap(
                Effect.gen(function* () {
                    const updates = yield* Queue.unbounded<LiveQueryBatch, BackendError>();
                    yield* Queue.offer(subscribers, updates);
                    return Stream.fromQueue(updates);
                })
            )
        ),
    };
    const tables = yield* Memory.make();
    const open = (namespace = "cup", accessRevision?: string) =>
        makeReplica({ ir, backend, tables, namespace, accessRevision, live: false });
    return { open, tables, next: Queue.take(subscribers) };
});

it.effect(
    "progress gates are per observer, and inputs, users and replica sessions never alias",
    ({ expect }) =>
        Effect.gen(function* () {
            const { open, next } = yield* feed;
            const replica = yield* open();
            const primary = yield* start(replica.liveQuery(document, { waitFor: "complete" }));
            const updates = yield* next;
            yield* Queue.offer(updates, { ...countPatch(1, true), completeness: "local" });
            const partial = yield* start(replica.liveQuery(document, { waitFor: "local" }));
            expect((yield* partial.next).batch.completeness).toBe("local");
            expect(Queue.sizeUnsafe(primary.queue)).toBe(0);
            yield* Queue.offer(updates, { revision: 2, reset: false, completeness: "complete", roots: {} });
            expect(yield* primary.next).toMatchObject({
                batch: { reset: true, revision: 2 },
                data: { totals: [{ n: 1 }] },
            });
            expect((yield* partial.next).batch).toMatchObject({ reset: false, revision: 2, roots: {} });
            const different = yield* open("other");
            for (const read of [
                start(replica.liveQuery(document, { inputs: { name: "other" } })),
                start(different.liveQuery(document)),
                start(replica.liveQuery(document)).pipe(Effect.provideService(CurrentUser, "other")),
            ]) {
                const separate = yield* read;
                const own = yield* next;
                yield* Queue.offer(own, countPatch(9, true));
                expect((yield* separate.next).data.totals).toEqual([{ team: "red", n: 9 }]);
                yield* separate.stop;
            }
            yield* Queue.fail(
                updates,
                new BackendError({
                    operation: "liveQuery",
                    kind: "Forbidden",
                    retryable: false,
                    message: "revoked",
                })
            );
            expect(yield* Effect.flip(primary.next)).toMatchObject({ kind: "Forbidden" });
            expect(yield* Effect.flip(partial.next)).toMatchObject({ kind: "Forbidden" });
            const retry = yield* start(replica.liveQuery(document));
            yield* Queue.offer(yield* next, countPatch(10, true));
            expect((yield* retry.next).data.totals).toEqual([{ team: "red", n: 10 }]);
        })
);

it.effect("a slow consumer repairs a dropped predecessor from a current keyed baseline", ({ expect }) =>
    Effect.gen(function* () {
        const { open, next } = yield* feed;
        const replica = yield* open();
        const pull = yield* Stream.toPull(replica.liveQuery(document));
        const first = yield* Effect.forkScoped(pull);
        const updates = yield* next;
        yield* Queue.offer(updates, countPatch(1, true));
        yield* Fiber.join(first);
        const fast = yield* start(replica.liveQuery(document));
        yield* fast.next;
        for (let n = 2; n <= 25; n++) {
            yield* Queue.offer(updates, countPatch(n));
            expect((yield* fast.next).batch).toEqual(countPatch(n));
        }
        yield* TestClock.adjust(0);
        expect(yield* pull).toEqual([countPatch(25, true)]);
        yield* Queue.offer(updates, countPatch(26));
        expect(yield* pull).toEqual([countPatch(26)]);
    })
);

const checkpoints = Table.make<unknown>({ name: JSON.stringify(["replica", "cup", "query-answer-v1"]) });
const quick = { checkpoint: true, waitFor: "local" } as const;
const failure = (kind: "Forbidden" | "Unavailable") =>
    new BackendError({ operation: "liveQuery", kind, retryable: kind === "Unavailable", message: kind });

it.effect(
    "restart only recovers the last complete aggregate, then replaces it at the provider's reset",
    ({ expect }) =>
        Effect.gen(function* () {
            const { open, next, tables } = yield* feed;
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const replica = yield* open();
                    const reader = yield* start(replica.liveQuery(document));
                    const upstream = yield* next;
                    yield* Queue.offer(upstream, countPatch(3, true));
                    yield* reader.next;
                    expect(yield* tables.query(checkpoints)).toHaveLength(0);
                    const writer = yield* start(replica.liveQuery(document, quick));
                    expect((yield* writer.next).batch).toEqual(countPatch(3, true));
                    expect(yield* tables.query(checkpoints)).toHaveLength(1);
                    yield* reader.stop;
                    yield* Queue.offer(upstream, countPatch(4));
                    expect((yield* writer.next).data.totals).toEqual([{ team: "red", n: 4 }]);
                    yield* Queue.fail(upstream, failure("Unavailable"));
                    expect(yield* Effect.flip(writer.next)).toMatchObject({ kind: "Unavailable" });
                })
            );
            const replica = yield* open();
            expect(yield* replica.query(document, quick)).toEqual({ totals: [{ team: "red", n: 4 }] });
            expect(yield* replica.query(document)).toEqual({ totals: [] });
            expect(yield* replica.query(document, { ...quick, inputs: { outside: 1 } })).not.toEqual({
                totals: [{ team: "red", n: 4 }],
            });
            const writer = yield* start(replica.liveQuery(document, quick));
            const upstream = yield* next;
            const snapshot = yield* writer.next;
            expect(snapshot.batch).toEqual({
                completeness: "local",
                reset: true,
                roots: countPatch(4).roots,
            });
            expect(snapshot.data).toEqual({ totals: [{ team: "red", n: 4 }] });
            const fresh = yield* start(
                replica.liveQuery(document, { checkpoint: true, waitFor: "complete" })
            );
            yield* TestClock.adjust(0);
            expect(Queue.sizeUnsafe(fresh.queue)).toBe(0);
            // The independent upstream has restarted at a smaller revision.
            const empty = {
                reset: true,
                revision: 1,
                completeness: "complete",
                roots: { totals: { kind: "rows", rows: [], removed: [] } },
            } as const;
            yield* Queue.offer(upstream, empty);
            expect(yield* writer.next).toEqual({ batch: empty, data: { totals: [] } });
            expect(yield* fresh.next).toEqual({ batch: empty, data: { totals: [] } });
            yield* Queue.fail(upstream, failure("Forbidden"));
            expect(yield* Effect.flip(writer.next)).toMatchObject({ kind: "Forbidden" });
            expect(yield* tables.query(checkpoints)).toHaveLength(0);
        })
);

it.effect.each(["changed claims", "incomplete", "oversize", "invalid delta"] as const)(
    "an earlier aggregate is forgotten after %s",
    (mode, { expect }) =>
        Effect.gen(function* () {
            const { open, next, tables } = yield* feed;
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const replica = yield* open("cup", "one");
                    const reader = yield* start(replica.liveQuery(document, quick));
                    const upstream = yield* next;
                    yield* Queue.offer(upstream, countPatch(5, true));
                    yield* reader.next;
                    expect(yield* tables.query(checkpoints)).toHaveLength(1);
                    if (mode === "changed claims") return;
                    if (mode === "invalid delta") {
                        yield* Queue.offer(upstream, {
                            reset: false,
                            completeness: "complete",
                            roots: {
                                totals: {
                                    kind: "rows",
                                    rows: [{ key: "second", after: "missing", value: {} }],
                                    removed: [],
                                },
                            },
                        });
                        expect(yield* Effect.flip(reader.next)).toMatchObject({ kind: "InvalidResponse" });
                    } else {
                        yield* Queue.offer(
                            upstream,
                            mode === "incomplete"
                                ? { ...countPatch(6), completeness: "local" }
                                : {
                                      ...countPatch(6),
                                      roots: { totals: { kind: "value", value: ["q".repeat(70_000)] } },
                                  }
                        );
                        yield* reader.next;
                    }
                })
            );
            const replica = yield* open("cup", mode === "changed claims" ? "two" : "one");
            expect(yield* tables.query(checkpoints)).toHaveLength(0);
            expect(yield* replica.query(document, quick)).toEqual({ totals: [] });
        })
);
