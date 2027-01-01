import { it } from "@effect/vitest";
import { objectResult, coverageSelection, readObjects } from "@party-stack/ontology-backend";
import { querySnapshots } from "@party-stack/ontology-backend/query";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { schema as s } from "@party-stack/ontology-spec";
import { and, compileQuery, gt, lte, now, queryBuilder } from "@party-stack/ontology-spec/query";
import { evaluateQuery } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Clock, Effect, Exit, Fiber, PubSub, Schema, Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import { Temporal } from "temporal-polyfill";
import { QueryDemandObserver } from "./queryRows.js";
import { makeReplica } from "./service.js";
import { residentQuery, type VisibleCommit } from "./visible.js";

const ir = s.ontology({
    id: "schedule",
    objectTypes: {
        Slot: s.objectType({
            primaryKey: "id",
            properties: {
                id: s.string(),
                from: s.timestamp(),
                until: s.timestamp(),
                label: s.string(),
            },
        }),
    },
});
const slots = queryBuilder<typeof ir.Type>().from({ s: "Slot" });
const open = slots.where(({ s }) => and(lte(s.from, now()), gt(s.until, now()))).orderBy(({ s }) => s.id);
const { document } = compileQuery({ open: open.select(({ s }) => ({ key: s.id })) });
const fixture = Effect.fnUntraced(function* (live = false, latency = 0) {
    const source = yield* ownedFixture({ ir, tables: yield* Memory.make(), namespace: "authority" });
    const put = (id: string, from: number, until: number, label = "") =>
        source.storage.transaction((tx) =>
            tx.put("Slot", {
                id,
                from: Temporal.Instant.fromEpochMilliseconds(from),
                until: Temporal.Instant.fromEpochMilliseconds(until),
                label,
            })
        );
    const replica = yield* makeReplica({
        ir,
        tables: yield* Memory.make(),
        namespace: "clock",
        live,
        backend: latency
            ? {
                  ...source,
                  changes: undefined,
                  liveQuery: undefined,
                  execute: (requestDocument, requestSettings) => {
                      if (requestSettings?.coverage)
                          return coverageSelection(requestDocument, requestSettings).pipe(
                              Effect.flatMap((subset) => {
                                  const options = requestSettings;
                                  return Effect.andThen(
                                      Effect.sleep(latency),
                                      readObjects(source, subset, options)
                                  );
                              }),
                              Effect.map((snapshot) => objectResult(snapshot))
                          );
                      return source.execute(requestDocument, requestSettings);
                  },
              }
            : source,
    });
    return { put, replica, source };
});
const keys = (data: Record<string, unknown>) => (data.open as { key: string }[]).map((row) => row.key);
for (const readFrom of ["replica", "local", "committed"] as const) {
    it.effect(
        readFrom + " crosses timestamps without another edit and releases clock demand on close",
        ({ expect }) =>
            Effect.gen(function* () {
                const { put, replica } = yield* fixture();
                yield* put("a", 20, 60);
                yield* put("b", 30, 40);
                if (readFrom === "local")
                    yield* replica.query(compileQuery(slots).document, { readFrom: "replica" });
                const active = yield* Scope.fork(yield* Effect.scope);
                const results: string[][] = [];
                const proofs: string[] = [];
                let leases = 0;
                const subscription = Stream.runForEach(
                    querySnapshots(
                        replica.liveQuery(document, {
                            readFrom,
                            waitFor: readFrom === "local" ? "local" : "complete",
                        })
                    ),
                    ({ data, completeness }) =>
                        Effect.sync(() => {
                            expect(Object.keys(data)).toEqual(["open"]);
                            results.push(keys(data));
                            proofs.push(completeness);
                        })
                ).pipe(
                    Effect.provideService(QueryDemandObserver, () => {
                        leases++;
                        return () => {
                            leases--;
                        };
                    }),
                    Effect.forkIn(active)
                );
                const fiber = yield* subscription;
                for (const [ms, expected] of [
                    [0, []],
                    [20, ["a"]],
                    [30, ["a", "b"]],
                    [40, ["a"]],
                    [60, []],
                ] as const) {
                    yield* TestClock.adjust(ms - (yield* Clock.currentTimeMillis));
                    const done = fiber.pollUnsafe();
                    if (done && Exit.isFailure(done)) yield* done;
                    expect(results.at(-1)).toEqual(expected);
                    expect(keys(yield* replica.query(document, { readFrom }))).toEqual(expected);
                }
                expect(results).toEqual([[], ["a"], ["a", "b"], ["a"], []]);
                expect([...new Set(proofs)]).toEqual([readFrom === "local" ? "local" : "complete"]);
                if (readFrom === "replica") expect(leases).toBeGreaterThan(0);
                yield* Scope.close(active, Exit.void);
                yield* Fiber.await(fiber);
                expect(leases).toBe(0);
            })
    );
}

it.effect.prop(
    "an offline temporal result agrees with fresh interval membership under arbitrary jumps",
    [
        Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 16 }))).check(
            Schema.isMaxLength(7)
        ),
    ],
    ([times], { expect }) =>
        Effect.gen(function* () {
            const { put, replica } = yield* fixture();
            const entries = [2, 5, 10, 11].map((start, i) => ({ start, end: start + 3, id: String(i) }));
            for (const { start, end, id } of entries) yield* put(id, start, end);
            yield* replica.query(compileQuery(slots).document, { readFrom: "replica" });
            let answer: string[] | undefined;
            yield* Stream.runForEach(
                querySnapshots(replica.liveQuery(document, { readFrom: "local" })),
                ({ data }) =>
                    Effect.sync(() => {
                        answer = keys(data);
                    })
            ).pipe(Effect.forkScoped);
            for (const jump of [0, 2, ...times, 17]) {
                yield* TestClock.adjust(jump);
                const at = yield* Clock.currentTimeMillis;
                expect(answer).toEqual(entries.filter((t) => t.start <= at && at < t.end).map((t) => t.id));
            }
        }),
    20000
);

it.effect(
    "the committed timer moves with an edit and stops when the last future match disappears",
    ({ expect }) =>
        Effect.gen(function* () {
            const { put, replica } = yield* fixture();
            yield* put("a", 50, 70);
            const observed: string[][] = [];
            yield* Stream.runForEach(
                querySnapshots(replica.liveQuery(document, { readFrom: "committed" })),
                ({ data }) =>
                    Effect.sync(() => {
                        observed.push(keys(data));
                    })
            ).pipe(Effect.forkScoped);
            yield* TestClock.adjust(3);
            yield* put("a", 10, 20);
            yield* TestClock.adjust(8);
            expect(observed).toEqual([[], ["a"]]);
            yield* put("a", 1, 2);
            yield* TestClock.adjust(100);
            expect(observed).toEqual([[], ["a"], []]);
        })
);

it.effect(
    "temporal demand reaches a covered result despite writes faster than a remote read",
    ({ expect }) =>
        Effect.gen(function* () {
            const { put, replica } = yield* fixture(true, 25);
            yield* put("a", 60, 900);
            const seen: { ids: string[]; at: number }[] = [];
            const stream = yield* Stream.runForEach(
                querySnapshots(replica.liveQuery(document, { readFrom: "replica", waitFor: "complete" })),
                ({ data }) =>
                    Effect.map(Clock.currentTimeMillis, (at) => {
                        seen.push({ ids: keys(data), at });
                    })
            ).pipe(Effect.forkScoped);
            let changes = 0;
            const edits = yield* Effect.forever(
                Effect.gen(function* () {
                    yield* Effect.sleep(8);
                    yield* put("b", 2000, 3000, String(changes++));
                })
            ).pipe(Effect.forkScoped);
            yield* TestClock.adjust(700);
            const done = stream.pollUnsafe();
            if (done && Exit.isFailure(done)) yield* done;
            expect(changes).toBeGreaterThan(50);
            expect(seen.some((view) => view.at >= 60 && view.at <= 700 && view.ids.includes("a"))).toBe(true);
            yield* Fiber.interrupt(edits);
            yield* Fiber.interrupt(stream);
        }),
    10000
);

it.effect("clock ticks, backpressure and visible commit gaps share one local snapshot fence", ({ expect }) =>
    Effect.gen(function* () {
        const commits = yield* PubSub.sliding<VisibleCommit>(1);
        let revision = 0;
        const slot = (id: string, from: number, until: number) => ({
            key: id,
            value: {
                id,
                from: Temporal.Instant.fromEpochMilliseconds(from),
                until: Temporal.Instant.fromEpochMilliseconds(until),
                label: "",
            },
        });
        const rows = new Map([slot("a", 0, 6), slot("b", 2, 20), slot("c", 5, 18)].map((r) => [r.key, r]));
        const write = (id: string, from: number, until: number) => {
            rows.set(id, slot(id, from, until));
            const previous = revision++;
            return PubSub.publish(commits, {
                revision,
                previous,
                reset: false,
                changes: [{ objectType: "Slot", key: id }],
            });
        };
        const view = residentQuery({
            ir,
            changes: PubSub.subscribe(commits),
            snapshot: (run) =>
                Effect.suspend(() =>
                    run(revision, {
                        ir,
                        loadSubset: (_, query) => Effect.succeed(evaluateQuery([...rows.values()], query)),
                    })
                ),
        });
        const pull = yield* Stream.toPull(view(document));
        const frame = Effect.map(pull, (batch) => batch[0]!);
        expect(yield* frame).toMatchObject({
            reset: true,
            revision: 0,
            completeness: "local",
            roots: { open: { rows: [{ key: "a" }] } },
        });
        // The subscriber is paused through three deadlines and a data edit.
        yield* TestClock.adjust(7);
        yield* write("d", 0, 11);
        expect(yield* frame).toMatchObject({
            reset: false,
            revision: 1,
            roots: { open: { removed: ["a"], rows: [{ key: "b" }, { key: "c" }, { key: "d" }] } },
        });
        yield* write("b", 0, 3);
        expect(yield* frame).toMatchObject({
            reset: false,
            revision: 2,
            roots: { open: { removed: ["b"] } },
        });
        // Overrun the single-entry history. A fresh snapshot must include
        // the lost edit even when the last change concerned another key.
        yield* write("c", 0, 6);
        yield* write("e", 1, 30);
        expect(yield* frame).toMatchObject({
            reset: true,
            revision: 4,
            roots: { open: { rows: [{ key: "d" }, { key: "e" }] } },
        });
        yield* TestClock.adjust(5);
        expect(yield* frame).toMatchObject({
            reset: false,
            revision: 4,
            roots: { open: { removed: ["d"] } },
        });
    })
);
