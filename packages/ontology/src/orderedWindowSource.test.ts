import { objectExecutor, makeOntologyBackend } from "@party-stack/ontology-backend";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { makeReplicaHost } from "@party-stack/ontology-host";
import { replicaResolver, makeOntologyServer } from "@party-stack/ontology-server";
import { Type } from "@party-stack/ontology-spec";
import { queryBuilder } from "@party-stack/ontology-spec/query";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect, Layer, Queue, Stream } from "effect";
import { expect, test } from "vite-plus/test";
import { createOntologyServerClient } from "./client.js";
import { observe } from "./live/observe.test-support.js";
import { createOntologyReplica } from "./live/OntologyReplica.js";
import { localClient } from "./local.js";
import type { BackendError, SubsetWatchEvent } from "@party-stack/ontology-backend";
import type { OntologyIR } from "@party-stack/ontology-spec";

// End to end, from a live query to the source: a list of a few rows over a large type must
// ask its source for about that many rows, at first and after every change, and still show
// what the source holds. The source counts the rows it returns; nothing else here is faked.

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Task",
            displayName: "Task",
            pluralDisplayName: "Tasks",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "rank", displayName: "Rank", type: Type.optional({ type: Type.integer({}) }) },
                { name: "title", displayName: "Title", type: Type.string({}) },
            ],
        },
    ],
};
type Task = { id: string; rank?: number; title: string };
const size = 2_000;
const limit = 10;

const open = async () => {
    const rows = new Map<string, Task>(
        Array.from({ length: size }, (_, index) => {
            const id = `t${String(index).padStart(4, "0")}`;
            // Every ninth row has no rank; a list that puts those last never shows them.
            return [id, { id, title: `Task ${index}`, ...(index % 9 === 4 ? {} : { rank: index }) }] as const;
        })
    );
    const loads: number[] = [];
    const watches = new Set<Queue.Queue<SubsetWatchEvent, BackendError>>();
    const backend = makeOntologyBackend({
        ir,
        name: "counting",
        sourceId: "counting",
        supportsIdempotency: true,
        executeFunction: () => Effect.void,
        applyAction: (request) => Effect.succeed({ operationId: request.id, outcome: "committed" as const }),
        // Answers a window with only that window, as an adapter that pushes order and limit down.
        execute: objectExecutor((request) =>
            Effect.gen(function* () {
                const subset = yield* compileObjectSubset(ir, request);
                const found = evaluateQuery(
                    [...rows.values()].map((value) => ({ key: value.id, value: { ...value } })),
                    subset.query ?? {}
                );
                loads.push(found.length);
                return { complete: true, rows: found };
            })
        ),
        // Reports every change to a watched subset's rows, whatever its window.
        watch: () =>
            Effect.gen(function* () {
                const events = yield* Queue.unbounded<SubsetWatchEvent, BackendError>();
                yield* Effect.acquireRelease(
                    Effect.sync(() => watches.add(events)),
                    () => Effect.sync(() => watches.delete(events))
                );
                return Stream.fromQueue(events);
            }),
    });
    const server = Effect.gen(function* () {
        const platform = yield* Layer.build(Platform.layer(MemoryRuntime.layer));
        const localReplicas = yield* makeReplicaHost({
            resolve: {
                tasks: {
                    definition: { kind: "static", ir },
                    backend,
                },
            },
        }).pipe(Effect.provideContext(platform));
        return yield* makeOntologyServer({
            enableRealtime: true,
            resolve: replicaResolver(localReplicas, { dangerouslyAllowInternalAccess: true }),
        });
    });
    const client = await createOntologyServerClient(localClient(server));
    const live = await createOntologyReplica({ client, ontology: "tasks" });
    const tasks = queryBuilder<{
        objectTypes: { Task: { primaryKey: "id"; properties: Task } };
        actionTypes: {};
        functions: {};
    }>()
        .from({ task: "Task" })
        .orderBy(({ task }) => task.rank, "asc", "last")
        .orderBy(({ task }) => task.id)
        .limit(limit);
    const list = await observe(live.liveQuery(tasks));
    const expected = () =>
        evaluateQuery(
            [...rows.values()].map((value) => ({ key: value.id, value })),
            {
                orderBy: [
                    { field: { _tag: "Field", path: ["rank"] }, direction: "asc", nulls: "last" },
                    { field: { _tag: "Field", path: ["id"] }, direction: "asc" },
                ],
                limit,
            }
        ).map((row) => String(row.key));
    return {
        loads,
        expected,
        shown: () => list().map((row) => String(row.id)),
        /** Change the source, report it to the watches, and wait for the list to follow. */
        change: async (id: string, next: Task | undefined) => {
            if (next) rows.set(id, next);
            else rows.delete(id);
            for (const events of watches)
                Queue.offerUnsafe(events, {
                    changes: [
                        next ? { kind: "put", key: id, value: { ...next } } : { kind: "exit", key: id },
                    ],
                });
            await expect
                .poll(() => list().map((row) => String(row.id)), { timeout: 5_000 })
                .toEqual(expected());
        },
        close: async () => {
            list.stop();
            await live.cleanup();
            await client.cleanup();
        },
    };
};
// A window, its headroom and a reader's own slack: far fewer rows than the type holds.
const bound = limit * 4;

test("a limited list over a large type asks its source for about a list's worth of rows", async () => {
    const f = await open();
    try {
        expect(f.shown()).toEqual(f.expected());
        expect(f.loads.length).toBeGreaterThan(0);
        expect(Math.max(...f.loads)).toBeLessThanOrEqual(bound);
        expect(f.loads.reduce((sum, rows) => sum + rows, 0)).toBeLessThanOrEqual(bound);
    } finally {
        await f.close();
    }
});

test("a list follows rows entering, leaving and being removed, without ever loading the type", async () => {
    const f = await open();
    try {
        f.loads.length = 0;
        // A row from the far end of the type moves to the front of the list.
        await f.change("t1999", { id: "t1999", rank: -5, title: "Now first" });
        expect(f.shown()[0]).toBe("t1999");
        // The first rows leave one after another, more of them than any headroom holds: some
        // by sorting later, some by losing their rank, some by being removed.
        for (let index = 0; index < 24; index++) {
            const id = f.expected()[0]!;
            if (index % 3 === 0) await f.change(id, undefined);
            else if (index % 3 === 1) await f.change(id, { id, rank: 100_000 + index, title: "Later" });
            else await f.change(id, { id, title: "Unranked" });
        }
        expect(f.shown()).toEqual(f.expected());
        // Rows read back by identity and windows loaded again, but never the type.
        expect(Math.max(...f.loads)).toBeLessThanOrEqual(bound);
        expect(f.loads.reduce((sum, rows) => sum + rows, 0)).toBeLessThan(size / 4);
    } finally {
        await f.close();
    }
});
