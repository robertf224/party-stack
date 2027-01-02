import { it } from "@effect/vitest";
import { queryData } from "@party-stack/ontology-backend";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { schema as s } from "@party-stack/ontology-spec";
import { and, eq, gt, gte, lt, lte, not, now, or, queryBuilder } from "@party-stack/ontology-spec/query";
import { Runtime } from "@party-stack/runtime";
import { Clock, Effect } from "effect";
import { TestClock } from "effect/testing";
import { Temporal } from "temporal-polyfill";
import { backendQuery } from "./backend.js";
import { fixture } from "./fixture.js";
import { ownedQuery } from "./owned.js";
import { runSubscription } from "./runner.js";

const ir = s.ontology({
    id: "agenda",
    objectTypes: {
        Window: s.objectType({
            primaryKey: "id",
            properties: {
                id: s.string(),
                enabled: s.boolean(),
                start: s.timestamp(),
                end: s.timestamp(),
            },
        }),
    },
});
const all = queryBuilder<typeof ir.Type>().from({ w: "Window" });
const active = all.where(({ w }) => and(eq(w.enabled, true), lte(w.start, now()), lt(now(), w.end)));
const setup = Effect.gen(function* () {
    const { open, slot } = yield* fixture();
    const runtime = yield* open;
    const backend = yield* makeOwnedBackend({ ir, history: { maxCommits: 0 } }).pipe(
        Effect.provideService(Runtime, runtime)
    );
    const put = (id: string, start: number, end: number, enabled = true) =>
        backend.storage.transaction((tx) =>
            tx.put("Window", {
                id,
                enabled,
                start: Temporal.Instant.fromEpochNanoseconds(BigInt(start) * 1000n),
                end: Temporal.Instant.fromEpochNanoseconds(BigInt(end) * 1000n),
            })
        );
    return { runtime, slot, put, backend };
});

it.effect("entry and exit advance an idle clock and exit cancels a pending retry", ({ expect }) =>
    Effect.gen(function* () {
        const { runtime, slot, put, backend } = yield* setup;
        yield* put("inactive", 1_000, 2_000, false);
        yield* put("first", 20_000, 30_000);
        yield* put("second", 50_001, 90_000);
        const actions: string[] = [];
        const handle = yield* runSubscription({
            name: "doors",
            query: ownedQuery(
                backend,
                active.select(({ w }) => ({ id: w.id }))
            ),
            key: "id",
            run: (row) =>
                Effect.gen(function* () {
                    actions.push(row.id);
                    if (row.id === "first") return yield* Effect.fail("retry later");
                }),
        }).pipe(Effect.provideService(Runtime, runtime));
        yield* runtime.scheduler.start;
        expect(slot.at).toBe(20);
        yield* TestClock.adjust(20);
        yield* runtime.scheduler.wake;
        expect(actions).toEqual(["first"]);
        expect((yield* handle.state("first"))?.retryAt).toBe(1020);
        expect(slot.at).toBe(30);
        yield* TestClock.adjust(10);
        yield* runtime.scheduler.wake;
        expect(yield* handle.state("first")).toBeUndefined();
        expect(slot.at).toBe(51);
        // An unrelated future edit may change the next wake even though the
        // current result is still empty.
        yield* put("second", 40_001, 90_000);
        expect(slot.at).toBe(0);
        yield* runtime.scheduler.wake;
        expect(slot.at).toBe(41);
        yield* TestClock.adjust(11);
        yield* runtime.scheduler.wake;
        expect(actions).toEqual(["first", "second"]);
        expect(slot.at).toBe(90);
        yield* TestClock.adjust(1020);
        yield* runtime.scheduler.wake;
        expect(actions).toEqual(["first", "second"]);
        expect(yield* handle.state("second")).toBeUndefined();
        expect(slot.at === null || slot.at > 1061).toBe(true);
    })
);

it.effect(
    "the result and the nearest boundary share a document, clock and ordinary user aliases",
    ({ expect }) =>
        Effect.gen(function* () {
            const { backend, put } = yield* setup;
            yield* put("task", 0, 20_000);
            const docs: number[] = [];
            const source = ownedQuery(
                {
                    ...backend,
                    execute: (requestDocument, requestSettings) => {
                        if (requestSettings?.coverage)
                            return backend.execute(requestDocument, requestSettings);
                        return (() => {
                            const document = requestDocument;
                            const settings = requestSettings;
                            docs.push(document.select.length);
                            return queryData(backend, document, settings);
                        })().pipe(Effect.map((data) => ({ data })));
                    },
                },
                {
                    nextBoundary0: active,
                    other: all.where(({ w }) => or(gt(w.start, now()), not(gte(w.end, now())))),
                },
                (value) => [value]
            );
            const initial = yield* source.read;
            expect(Object.keys(initial.rows[0]!).sort()).toEqual(["nextBoundary0", "other"]);
            expect(initial.rows[0]!.nextBoundary0.map((r) => r.id)).toEqual(["task"]);
            expect(initial.rows[0]!.other).toEqual([]);
            expect(initial.next).toBe(20);
            yield* TestClock.adjust(20);
            const at = yield* source.read;
            expect(at.rows[0]!.nextBoundary0).toEqual([]);
            expect(at.next).toBe(21);
            yield* TestClock.adjust(1);
            expect((yield* source.read).rows[0]!.other.map((r) => r.id)).toEqual(["task"]);
            expect(docs).toEqual([6, 6, 6]);
        })
);

it.effect("remote deadlines beat polling, including a change to the first row of a window", ({ expect }) =>
    Effect.gen(function* () {
        const { backend, put } = yield* setup;
        yield* put("old", 0, 15_000);
        yield* put("next", 2_000, 30_000);
        const { open, slot } = yield* fixture();
        const runtime = yield* open;
        const actions: string[] = [];
        yield* runSubscription({
            name: "ranked",
            query: backendQuery(
                { ...backend, changes: undefined, watch: undefined, liveQuery: undefined },
                ir,
                active.orderBy(({ w }) => w.start).limit(1),
                { recheckMs: 5000 }
            ),
            key: "id",
            run: (row) => Effect.sync(() => actions.push(row.id)),
        }).pipe(Effect.provideService(Runtime, runtime));
        yield* runtime.scheduler.start;
        expect(slot.at).toBe(2);
        yield* TestClock.adjust(2);
        yield* runtime.scheduler.wake;
        expect(actions).toEqual([]);
        expect(slot.at).toBe(15);
        yield* TestClock.adjust(13);
        yield* runtime.scheduler.wake;
        expect(actions).toEqual(["next"]);
        expect(slot.at).toBe(30);
        yield* TestClock.adjust(15);
        yield* runtime.scheduler.wake;
        expect(slot.at).toBe(5030);
    })
);

const boundaries = [1, 2, 3, 4, 5].flatMap((ms) =>
    [false, true].flatMap((sub) => [false, true].map((strict) => ({ ms, sub, strict })))
);
it.effect.each(boundaries)(
    "both orientations agree with recomputation at every millisecond for %j",
    ({ ms, sub, strict }, { expect }) =>
        Effect.gen(function* () {
            const { backend, put } = yield* setup;
            const start = 1000 * ms + Number(sub),
                end = start + 2000;
            yield* put("x", start, end);
            const q = all.where(({ w }) =>
                strict
                    ? and(gt(now(), w.start), gte(w.end, now()))
                    : and(gte(now(), w.start), gt(w.end, now()))
            );
            const source = ownedQuery(backend, q);
            const expected = (t: number) =>
                strict ? t * 1000 > start && end >= t * 1000 : t * 1000 >= start && end > t * 1000;
            for (let t = 0; t <= 9; t++) {
                const { rows, next } = yield* source.read;
                expect(yield* Clock.currentTimeMillis).toBe(t);
                expect(rows.map((row) => row.id)).toEqual(expected(t) ? ["x"] : []);
                const following = Array.from({ length: 10 }, (_, i) => t + i + 1).find(
                    (time) => expected(time) !== expected(t)
                );
                expect(next).toBe(following);
                yield* TestClock.adjust(1);
            }
        })
);
