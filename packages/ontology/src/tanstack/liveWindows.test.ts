import { makeOntologyBackend } from "@party-stack/ontology-backend";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { o, type OntologyIR } from "@party-stack/ontology-spec";
import { evaluateQuery, type Query } from "@party-stack/ontology-storage";
import { createLiveQueryCollection, gt, queryOnce, Query as QueryBuilder } from "@tanstack/db";
import { Effect } from "effect";
import { Temporal } from "temporal-polyfill";
import { expect, it } from "vite-plus/test";
import { createLiveOntology } from "../live/LiveOntology.js";

const ir: OntologyIR = {
    types: [],
    functions: [],
    actionTypes: [],
    linkTypes: [],
    objectTypes: [
        {
            name: "Task",
            displayName: "Task",
            pluralDisplayName: "Tasks",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: o.integer({}) },
                { name: "rank", displayName: "Rank", type: o.integer({}) },
                { name: "dueAt", displayName: "Due at", type: o.optional({ type: o.timestamp({}) }) },
                { name: "day", displayName: "Day", type: o.optional({ type: o.date({}) }) },
            ],
        },
    ],
};

const ascending = { direction: "asc", nulls: "last", stringSort: "lexical" } as const;
type Task = { id: number; rank: number; dueAt?: Temporal.Instant; day?: Temporal.PlainDate };
const tasks = Array.from({ length: 174 }, (_, index) => ({
    key: index + 1,
    value: { id: index + 1, rank: Math.floor(index / 3) } as Task,
}));

async function fixture(maxCoverageAgeMs = 60_000, rows = tasks) {
    const reads: Query[] = [];
    const backend = makeOntologyBackend({
        ir,
        name: "tasks",
        sourceId: "tasks",
        supportsIdempotency: false,
        refresh: () => ({ maxCoverageAgeMs }),
        loadSubset: (request) =>
            Effect.gen(function* () {
                const { query = {} } = yield* compileObjectSubset(ir, request);
                reads.push(query);
                return { complete: true, rows: evaluateQuery(rows, query) };
            }),
        applyAction: () => Effect.die("Unexpected action"),
        executeFunction: () => Effect.die("Unexpected function"),
    });
    const host = await createLiveOntology({ ir, backend });
    const all = () => new QueryBuilder().from({ task: host.objects.Task! });
    const byRank = () => all().orderBy(({ task }) => task.rank, ascending);
    const ordered = () => byRank().orderBy(({ task }) => task.id, ascending);
    /** Re-rank a task at the source, which tells nobody. */
    const move = (id: number, rank: number) => {
        rows = rows.map((row) => (row.key === id ? { key: id, value: { id, rank } } : row));
    };
    return { host, reads, all, byRank, ordered, move };
}

it("grows a live window by fetching only the missing rows until it reaches the end", async () => {
    const { host, reads, ordered } = await fixture();
    const list = createLiveQueryCollection({ query: ordered().limit(50) });
    try {
        await list.preload();
        for (const limit of [51, 100, 150, 200, 250]) {
            await list.utils.setWindow({ offset: 0, limit });
            expect(list.toArray.map((row) => row.id)).toEqual(tasks.slice(0, limit).map((row) => row.key));
        }
        // 51 fits the initial headroom. The short suffix is read again as one window, which
        // proves the end of the list for every later limit.
        expect(reads.map(({ after, limit }) => [after?.key, limit])).toEqual([
            [undefined, 57],
            [57, 56],
            [113, 56],
            [169, 56],
            [undefined, 225],
        ]);
    } finally {
        await list.cleanup();
        await host.cleanup();
    }
});

it("shows a row that moved from past the window to before its end while neither read held it", async () => {
    const { host, reads, ordered, move } = await fixture();
    const list = createLiveQueryCollection({ query: ordered().limit(150) });
    const ids = () => list.toArray.map((row) => row.id);
    try {
        await list.preload();
        move(174, -1);
        await list.utils.setWindow({ offset: 0, limit: 200 });
        expect(ids()).toEqual([174, ...tasks.slice(0, 173).map((row) => row.key)]);
        const count = reads.length;
        // Later reads rely on the same proof.
        const page = await queryOnce(() => ordered().after([-1, 174]).limit(200));
        expect(page.map((row) => row.id)).toEqual(tasks.slice(0, 173).map((row) => row.key));
        await list.utils.setWindow({ offset: 0, limit: 10 });
        expect(ids()).toEqual([174, ...tasks.slice(0, 9).map((row) => row.key)]);
        expect(reads).toHaveLength(count);
    } finally {
        await list.cleanup();
        await host.cleanup();
    }
});

it("rejects a cursor that does not name one row of its object type", async () => {
    const { host, reads, all, byRank, ordered } = await fixture();
    const byTime = () =>
        all()
            .orderBy(({ task }) => task.dueAt, ascending)
            .orderBy(({ task }) => task.id, ascending);
    const byDay = () =>
        all()
            .orderBy(({ task }) => task.day, ascending)
            .orderBy(({ task }) => task.id, ascending);
    try {
        for (const [query, message] of [
            // Task 5 and 6 share rank 1 with task 4, so this would skip them.
            [byRank().after([1]), "end the order with Task.id"],
            [byTime().after(["2026-01-01T00:00:00Z", 4]), "Task.dueAt, a timestamp"],
            [byTime().after([1_767_225_600_000, 4]), "Task.dueAt, a timestamp"],
            [byDay().after(["2026-01-01", 4]), "Task.day, a date"],
            [ordered().after(["1", 4]), "a number for Task.rank"],
        ] as const) {
            expect(() => createLiveQueryCollection({ query: query.limit(5) })).toThrow(message);
            await expect(queryOnce(() => query.limit(5))).rejects.toThrow(message);
            // Without a limit the query has no window to admit, and its load rejects.
            await expect(queryOnce(() => query)).rejects.toThrow(message);
        }
        expect(reads).toEqual([]);
        // Nothing above disturbs the collection, and an order without a cursor needs no key.
        const ids = async (query: ReturnType<typeof ordered>) =>
            (await queryOnce(() => query.limit(5))).map((row) => row.id);
        expect(await ids(byRank())).toEqual([1, 2, 3, 4, 5]);
        expect(await ids(ordered().after([1, 4]))).toEqual([5, 6, 7, 8, 9]);
        // A key before the last term already names one row.
        const keyFirst = all()
            .orderBy(({ task }) => task.id, ascending)
            .orderBy(({ task }) => task.rank, ascending);
        expect(await ids(keyFirst.after([4, 1]))).toEqual([5, 6, 7, 8, 9]);
        for (const missing of [undefined, null]) {
            await expect(ids(keyFirst.after([missing, 1]))).rejects.toThrow("a value for Task.id");
        }
        // A missing time is a position, and every task here lacks one.
        expect(await ids(byTime().after([undefined, 4]))).toEqual([5, 6, 7, 8, 9]);
        expect(reads.at(-1)).toMatchObject({ after: { values: [undefined, 4], key: 4 } });
    } finally {
        await host.cleanup();
    }
});

it.each(["dueAt", "day"] as const)("grows a list ordered by %s in bounded reads", async (property) => {
    const start = Temporal.Instant.from("2026-01-01T00:00:00Z");
    const day = Temporal.PlainDate.from("2026-01-01");
    // Three tasks share each time, and the last ones have none.
    const timed = tasks.map(({ key, value }) => ({
        key,
        value:
            value.rank < 50
                ? { ...value, dueAt: start.add({ hours: value.rank }), day: day.add({ days: value.rank }) }
                : value,
    }));
    const { host, reads, all } = await fixture(undefined, timed);
    const list = createLiveQueryCollection({
        query: all()
            .orderBy(({ task }) => task[property], ascending)
            .orderBy(({ task }) => task.id, ascending)
            .limit(50),
    });
    try {
        await list.preload();
        for (const limit of [100, 160]) {
            await list.utils.setWindow({ offset: 0, limit });
            expect(list.toArray.map((row) => row.id)).toEqual(timed.slice(0, limit).map((row) => row.key));
        }
        expect(reads.map(({ after, limit }) => [after?.key, limit])).toEqual([
            [undefined, 57],
            [57, 56],
            [113, 67],
            [undefined, 180],
        ]);
    } finally {
        await list.cleanup();
        await host.cleanup();
    }
});

it("reuses a covered seek, then sends the exact tuple and filter on a miss", async () => {
    const { host, reads, ordered } = await fixture();
    try {
        await queryOnce(() => ordered().limit(50));
        const covered = await queryOnce(() => ordered().after([6, 20]).limit(12));
        expect(covered.map((row) => row.id)).toEqual(tasks.slice(20, 32).map((row) => row.key));
        expect(reads).toHaveLength(1);
        const page = await queryOnce(() =>
            ordered()
                .where(({ task }) => gt(task.rank, 1))
                .after([55, 167])
                .limit(50)
        );
        expect(page.map((row) => row.id)).toEqual(tasks.slice(167).map((row) => row.key));
        // A short cursor page must not make the prefix eligible for identity repair.
        expect(reads).toHaveLength(2);
        expect(reads[1]).toMatchObject({
            after: { values: [55, 167], key: 167 },
            limit: 57,
            where: expect.anything(),
        });
        const other = await queryOnce(() =>
            ordered()
                .where(({ task }) => gt(task.rank, 1))
                .limit(100)
        );
        expect(other.map((row) => row.id)).toEqual(tasks.slice(6, 106).map((row) => row.key));
        expect(reads[2]?.after).toBeUndefined();
        expect(reads[2]?.limit).toBe(113);
    } finally {
        await host.cleanup();
    }
});

it("never splices an expired prefix into a fresh page", async () => {
    const { host, reads, ordered } = await fixture(0);
    try {
        await queryOnce(() => ordered().limit(50));
        const page = await queryOnce(() => ordered().limit(100));
        expect(page).toHaveLength(100);
        // The earlier demand may also refresh while it is being released.
        expect(reads.map(({ limit }) => limit)).toContain(113);
        expect(reads.every(({ after }) => !after)).toBe(true);
    } finally {
        await host.cleanup();
    }
});
