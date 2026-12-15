import { makeOntologyBackend } from "@party-stack/ontology-backend";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { o, type OntologyIR } from "@party-stack/ontology-spec";
import { evaluateQuery, type Query } from "@party-stack/ontology-storage";
import { createLiveQueryCollection, gt, queryOnce, Query as QueryBuilder } from "@tanstack/db";
import { Effect } from "effect";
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
            ],
        },
    ],
};

const ascending = { direction: "asc", nulls: "last", stringSort: "lexical" } as const;
const tasks = Array.from({ length: 174 }, (_, index) => ({
    key: index + 1,
    value: { id: index + 1, rank: Math.floor(index / 3) },
}));

async function fixture(maxCoverageAgeMs = 60_000) {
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
                return { complete: true, rows: evaluateQuery(tasks, query) };
            }),
        applyAction: () => Effect.die("Unexpected action"),
        executeFunction: () => Effect.die("Unexpected function"),
    });
    const host = await createLiveOntology({ ir, backend });
    const ordered = () =>
        new QueryBuilder()
            .from({ task: host.objects.Task! })
            .orderBy(({ task }) => task.rank, ascending)
            .orderBy(({ task }) => task.id, ascending);
    return { host, reads, ordered };
}

it("grows a live window by fetching only the missing rows and recognizes a short final range", async () => {
    const { host, reads, ordered } = await fixture();
    const list = createLiveQueryCollection({ query: ordered().limit(50) });
    try {
        await list.preload();
        for (const limit of [51, 100, 150, 200, 250]) {
            await list.utils.setWindow({ offset: 0, limit });
            expect(list.toArray.map((row) => row.id)).toEqual(tasks.slice(0, limit).map((row) => row.key));
        }
        // 51 fits the initial headroom. The first short suffix proves the end of the list.
        expect(reads.map(({ after, limit }) => [after?.key, limit])).toEqual([
            [undefined, 57],
            [57, 56],
            [113, 56],
            [169, 56],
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
