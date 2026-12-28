import { it } from "@effect/vitest";
import { schema as s } from "@party-stack/ontology-spec";
import {
    and,
    compileQuery,
    count,
    sum,
    eq,
    gt,
    gte,
    lt,
    lte,
    now,
    queryBuilder,
} from "@party-stack/ontology-spec/query";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { Temporal } from "temporal-polyfill";
import { durableOracle } from "./durableOracle.js";
import { clockOracle } from "./queryOracle.js";
import { forgetQueryState } from "./state.js";

const ir = s.ontology({
    id: "tasks",
    objectTypes: {
        Task: s.objectType({
            primaryKey: "id",
            properties: {
                id: s.string(),
                owner: s.string(),
                starts: s.timestamp(),
                ends: s.timestamp(),
                active: s.boolean(),
                priority: s.integer(),
            },
        }),
    },
});
const tasks = queryBuilder<typeof ir.Type>().from({ t: "Task" });
const item = (id: string, priority: number, starts = 0, ends = 100_000) => ({
    key: id,
    value: {
        id,
        owner: "group-" + id,
        priority,
        active: true,
        starts: Temporal.Instant.fromEpochNanoseconds(BigInt(starts) * 1000n),
        ends: Temporal.Instant.fromEpochNanoseconds(BigInt(ends) * 1000n),
    },
});
const fixture = (n: number) => Array.from({ length: n }, (_, i) => item(String(i), i));

it.effect(
    "a cold flat query touches only changed rows, detects key swaps and rehydrates pending deliveries",
    ({ expect }) =>
        Effect.gen(function* () {
            const value = fixture(300);
            const { document } = compileQuery(
                tasks
                    .where(({ t }) => eq(t.active, true))
                    .select(({ t }) => ({ id: t.owner, task: t.id, priority: t.priority }))
            );
            const { advance, read, dirty, tables, scope } = yield* durableOracle(
                ir,
                document,
                (r) => String(r.id),
                () => value
            );
            expect((yield* advance(null)).rows).toHaveLength(value.length);
            value[10]!.value.owner = "group-20";
            value[20]!.value.owner = "group-10";
            const swap = yield* advance(dirty("Task", "10", "20"), { crash: true });
            expect([...swap.keys!].sort()).toEqual(["group-10", "group-20"]);
            expect(swap.work.map((w) => w.count)).toEqual([2]);
            const due = yield* advance([], { due: ["group-20"] });
            expect(due.rows[0]?.task).toBe("10");
            expect(due.work.map((w) => w.count)).toEqual([1]);
            const late = yield* read([]);
            value[4]!.value.active = false;
            yield* advance(dirty("Task", "4"));
            expect(yield* Effect.isFailure(late.commit)).toBe(true);
            value[65]!.value.owner = "group-20";
            expect(yield* Effect.isFailure(read(dirty("Task", "65")))).toBe(true);
            value.splice(65, 1);
            expect((yield* advance(dirty("Task", "65"))).keys).toEqual(["group-65"]);
            expect((yield* advance([], { contract: "other" })).keys).toBeUndefined();
            yield* tables.withTransaction(forgetQueryState(tables, scope));
            expect((yield* advance([])).keys).toBeUndefined();
        })
);

it.effect(
    "ranked cursors survive offsets, refills, deletes, simultaneous edits and interrupted commits",
    () =>
        Effect.gen(function* () {
            const value = fixture(40);
            const { document } = compileQuery(
                tasks
                    .where(({ t }) => eq(t.active, true))
                    .orderBy(({ t }) => t.priority)
                    .offset(2)
                    .limit(5)
                    .select(({ t }) => ({ id: t.id, priority: t.priority }))
            );
            const { advance, dirty } = yield* durableOracle(
                ir,
                document,
                (r) => String(r.id),
                () => value
            );
            yield* advance(null);
            for (let i = 0; i < 35; i++) {
                const a = value[i]!;
                const b = value[(i * 7 + 1) % value.length]!;
                a.value.priority = 17;
                b.value.priority = -i;
                if (i % 4 === 0) a.value.active = false;
                yield* advance(dirty("Task", a.key, b.key), { crash: i % 8 === 4 });
            }
            while (value.length) {
                const row = value.pop()!;
                yield* advance(dirty("Task", row.key));
            }
        })
);

// Each predicate gets an independent clock, cold store and replay. The read
// counts below bound maintenance work independently of the reference scans.
const active = tasks.where(({ t }) => and(lte(t.starts, now()), gt(t.ends, now())));
const filters = {
    "starts <= now < ends": active,
    "starts < now <= ends": tasks.where(({ t }) => and(lt(t.starts, now()), gte(t.ends, now()))),
    "now >= starts and now < ends": tasks.where(({ t }) => and(gte(now(), t.starts), lt(now(), t.ends))),
    "now > starts and now <= ends": tasks.where(({ t }) => and(gt(now(), t.starts), lte(now(), t.ends))),
};
for (const [bounds, filter] of Object.entries(filters))
    it.effect(
        "only crossed keys and the next heads are read at fractional boundaries with " + bounds,
        ({ expect }) =>
            Effect.gen(function* () {
                yield* TestClock.setTime(10);
                const rows = fixture(150);
                rows.push(item("first", 1, 11_000, 14_000), item("second", 2, 11_001, 14_999));
                const { document } = compileQuery(filter.select(({ t }) => ({ id: t.id })));
                const { advance, dirty } = yield* durableOracle(
                    ir,
                    document,
                    (r) => String(r.id),
                    () => rows
                );
                const running = clockOracle(ir, document, () => rows);
                yield* advance(null);
                yield* running(null);
                for (const time of [11, 12, 14, 15, 23]) {
                    yield* TestClock.setTime(time);
                    const change = yield* advance([], { crash: time === 12 });
                    expect(yield* running([])).toBeLessThan(8);
                    expect(change.work.reduce((n, w) => n + w.count, 0)).toBeLessThan(8);
                }
                rows[1] = item("1", 17, 50_000);
                yield* advance(dirty("Task", "1"));
                yield* running(dirty("Task", "1"));
                yield* TestClock.setTime(8);
                yield* running([]);
                expect((yield* advance([])).keys).toBeUndefined();
                yield* TestClock.setTime(150);
                yield* advance([]);
                yield* running([]);
            }),
        { timeout: 30_000 }
    );

const results = compileQuery({
    buckets: active
        .groupBy(({ t }) => ({ state: t.active }))
        .select(({ state, t }) => ({ state, n: count(), total: sum(t.priority) })),
    future: tasks.where(({ t }) => gt(t.starts, now())).aggregate(() => ({ n: count() })),
    started: tasks.where(({ t }) => lte(t.starts, now())).aggregate(() => ({ n: count() })),
});
const page = compileQuery(
    active
        .orderBy(({ t }) => t.priority)
        .offset(2)
        .limit(8)
        .select(({ t }) => ({ id: t.id }))
);
for (const [shape, { document }] of Object.entries({
    "offset and bounded refill": page,
    "independent aggregate roots": results,
}))
    it.effect(
        "clock movement maintains " + shape,
        ({ expect }) =>
            Effect.gen(function* () {
                const rows = fixture(230);
                rows[0] = item("0", 0, 0, 4_000);
                rows[4] = item("4", 4, 0, 3_000);
                rows.push(item("new", 1, 2_000, 5_000), item("late", 7, 4_400, 7_000));
                const step = clockOracle(ir, document, () => rows);
                yield* TestClock.setTime(0);
                yield* step(null);
                for (const at of [2, 3, 4, 5, 6, 7, 9]) {
                    yield* TestClock.setTime(at);
                    if (at === 4) rows[5] = item("5", -1, 6_000);
                    const work = yield* step(at === 4 ? [{ objectType: "Task", key: "5" }] : []);
                    expect(work).toBeLessThan(20);
                }
                yield* step(null);
            }),
        { timeout: 30_000 }
    );
