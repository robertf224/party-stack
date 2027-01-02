import { it } from "@effect/vitest";
import { objectExecutor, makeOntologyBackend } from "@party-stack/ontology-backend";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { Type, type OntologyIR } from "@party-stack/ontology-spec";
import { evaluateQuery, field } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Effect, Fiber, Queue, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import { makeReplica } from "./testing.js";
import type { BackendError, SubsetWatchEvent } from "@party-stack/ontology-backend";
import type { CompiledSubset } from "@party-stack/ontology-backend/subset";
import type { Query } from "@party-stack/ontology-storage";

// A source that answers an ordered, limited subset with only that window, and reports each
// change to a watched subset's rows. The replica then holds the window's rows, a few rows of
// headroom after them, and nothing else: a row that leaves the window is replaced from the
// headroom, the window loads again once the headroom is used up, and no load is ever larger
// than the window and its headroom.

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    functions: [],
    actionTypes: [],
    objectTypes: [
        {
            name: "Task",
            displayName: "Task",
            pluralDisplayName: "Tasks",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "Id", type: Type.string({}) },
                { name: "rank", displayName: "Rank", type: Type.integer({}) },
                { name: "title", displayName: "Title", type: Type.string({}) },
            ],
        },
    ],
};
type Task = { id: string; rank: number; title: string };
const byRank: Query = {
    orderBy: [
        { field: field("rank"), direction: "asc", nulls: "last" },
        { field: field("id"), direction: "asc", nulls: "last" },
    ],
    limit: 3,
};
const byTitle: Query = {
    orderBy: [
        { field: field("title"), direction: "asc", nulls: "last" },
        { field: field("id"), direction: "asc", nulls: "last" },
    ],
    limit: 3,
};
const top = (query: Query): CompiledSubset => ({ objectType: "Task", query });

const headroom = 2;
const fixture = Effect.fnUntraced(function* (settings?: {
    readonly latencyMs?: number;
    readonly headroom?: number;
}) {
    // Ranks ascend with the id, titles descend: the two orders pick opposite ends.
    const rows = new Map<string, Task>(
        Array.from({ length: 40 }, (_, n) => {
            const id = `t${String(n).padStart(2, "0")}`;
            return [id, { id, rank: n, title: `title ${String(99 - n)}` }] as const;
        })
    );
    const loads: { readonly subset: CompiledSubset; readonly rows: number }[] = [];
    const watches = new Set<Queue.Queue<SubsetWatchEvent, BackendError>>();
    const replica = yield* makeReplica({
        namespace: "window-coverage",
        ir,
        tables: yield* Memory.make(),
        execute: () => Effect.void,
        windowHeadroom: settings?.headroom ?? headroom,
        backend: makeOntologyBackend({
            ir,
            name: "fixture",
            sourceId: "fixture",
            supportsIdempotency: false,
            executeFunction: () => Effect.void,
            applyAction: () => Effect.die("No actions"),
            refresh: () => ({ pollIntervalMs: false }),
            execute: objectExecutor((request) =>
                Effect.gen(function* () {
                    const subset = yield* compileObjectSubset(ir, request);
                    if (settings?.latencyMs) yield* Effect.sleep(settings.latencyMs);
                    const found = evaluateQuery(
                        [...rows.values()].map((value) => ({ key: value.id, value: { ...value } })),
                        subset.query ?? {}
                    );
                    loads.push({ subset, rows: found.length });
                    return { complete: true, rows: found };
                })
            ),
            // Like Foundry: every change to a row of the watched filter, whatever the window.
            watch: () =>
                Effect.gen(function* () {
                    const events = yield* Queue.unbounded<SubsetWatchEvent, BackendError>();
                    yield* Effect.acquireRelease(
                        Effect.sync(() => watches.add(events)),
                        () => Effect.sync(() => watches.delete(events))
                    );
                    return Stream.fromQueue(events);
                }),
        }),
    });
    const shown = (query: Query) =>
        Effect.map(replica.confirmed.loadSubset("Task", query), (found) => found.map((row) => row.key));
    const expected = (query: Query) =>
        evaluateQuery(
            [...rows.values()].map((value) => ({ key: value.id, value })),
            query
        ).map((row) => row.key);
    /** Change the source and report it to every watch, then wait until the window agrees. */
    const change = Effect.fnUntraced(function* (id: string, next: Task | undefined, query: Query) {
        if (next) rows.set(id, next);
        else rows.delete(id);
        for (const events of watches)
            yield* Queue.offer(events, {
                changes: [next ? { kind: "put", key: id, value: { ...next } } : { kind: "exit", key: id }],
            });
        for (let attempt = 0; attempt < 200; attempt++) {
            yield* Effect.sleep(5);
            yield* Effect.result(replica.syncSubset(top(query)));
            if (JSON.stringify(yield* shown(query)) === JSON.stringify(expected(query))) return;
        }
    });
    const hold = Effect.fnUntraced(function* (query: Query) {
        yield* replica.demand(top(query));
        yield* replica.syncSubset(top(query));
        loads.length = 0;
    });
    /** Change the source and report it, without waiting for anything. */
    const report = Effect.fnUntraced(function* (next: Task) {
        rows.set(next.id, next);
        for (const events of watches)
            yield* Queue.offer(events, { changes: [{ kind: "put", key: next.id, value: { ...next } }] });
    });
    return { replica, rows, loads, shown, expected, change, hold, report };
});
const live = <A, E>(body: Effect.Effect<A, E, import("effect").Scope.Scope>) => Effect.scoped(body);

it.live("a window loads its own rows and its headroom, not its type", () =>
    live(
        Effect.gen(function* () {
            const f = yield* fixture();
            yield* f.replica.demand(top(byRank));
            yield* f.replica.syncSubset(top(byRank));
            expect(yield* f.shown(byRank)).toEqual(["t00", "t01", "t02"]);
            expect(f.loads.map((load) => load.rows)).toEqual([3 + headroom]);
            expect((yield* f.replica.confirmed.loadSubset("Task")).length).toBe(3 + headroom);
        })
    )
);

for (const [name, next, reads] of [
    ["changed so that it sorts after the window", { id: "t00", rank: 99, title: "moved" }, []],
    // A row the watch reports gone is read back by identity, and found gone.
    ["removed", undefined, [0]],
] as const)
    it.live(`a row ${name} is replaced at once by the next row the source returned`, () =>
        live(
            Effect.gen(function* () {
                const f = yield* fixture();
                yield* f.hold(byRank);
                yield* f.change("t00", next, byRank);
                expect(yield* f.shown(byRank)).toEqual(["t01", "t02", "t03"]);
                expect(f.loads.map((load) => load.rows)).toEqual(reads);
            })
        )
    );

it.live("a window loads again once more rows have left it than its headroom holds", () =>
    live(
        Effect.gen(function* () {
            const f = yield* fixture();
            yield* f.hold(byRank);
            for (const id of ["t00", "t01"]) yield* f.change(id, { id, rank: 99, title: "moved" }, byRank);
            expect(yield* f.shown(byRank)).toEqual(["t02", "t03", "t04"]);
            expect(f.loads).toEqual([]);
            // The row after t04 was never fetched.
            yield* f.change("t02", { id: "t02", rank: 99, title: "moved" }, byRank);
            expect(yield* f.shown(byRank)).toEqual(["t03", "t04", "t05"]);
            expect(f.loads.map((load) => load.rows)).toEqual([3 + headroom]);
        })
    )
);

it.live("a row that enters the window, or moves within it, needs no load", () =>
    live(
        Effect.gen(function* () {
            const f = yield* fixture();
            yield* f.hold(byRank);
            // A row from far outside the window moves to its front.
            yield* f.change("t30", { id: "t30", rank: -1, title: "entered" }, byRank);
            expect(yield* f.shown(byRank)).toEqual(["t30", "t00", "t01"]);
            // The window's rows trade places.
            yield* f.change("t00", { id: "t00", rank: -2, title: "first" }, byRank);
            expect(yield* f.shown(byRank)).toEqual(["t00", "t30", "t01"]);
            // The row that entered leaves again: the rows it displaced are still the next ones.
            yield* f.change("t30", { id: "t30", rank: 30, title: "left" }, byRank);
            expect(yield* f.shown(byRank)).toEqual(["t00", "t01", "t02"]);
            expect(f.loads).toEqual([]);
        })
    )
);

// Progress, with fetch latency in clock time: each reload of the window is overtaken by
// another row leaving it, for as long as the interference lasts. Every read asked for
// meanwhile must still finish within a few fetches, and the window must agree with the
// source once the changes stop.
it.effect("a window read finishes while watched changes keep moving rows out of it", () =>
    Effect.gen(function* () {
        const latencyMs = 40;
        const f = yield* fixture({ latencyMs, headroom: 0 });
        const settle = Effect.gen(function* () {
            for (let step = 0; step < 40; step++) {
                yield* TestClock.adjust(0);
                yield* Effect.yieldNow;
            }
        });
        yield* f.replica.demand(top(byRank));
        const first = yield* Effect.forkScoped(f.replica.syncSubset(top(byRank)));
        yield* TestClock.adjust(latencyMs);
        yield* settle;
        expect(first.pollUnsafe()).toBeDefined();
        const reads: { readonly at: number; readonly fiber: Fiber.Fiber<unknown, unknown> }[] = [];
        let slowest = 0;
        let highest = 100;
        const stepMs = 5;
        for (let tick = 0; tick < 240; tick++) {
            // Every 15 ms the source's first row moves to the end of its order.
            if (tick % 3 === 0) {
                const leader = f.expected(byRank)[0]!;
                yield* f.report({ ...f.rows.get(String(leader))!, rank: ++highest });
            }
            if (tick % 4 === 0)
                reads.push({
                    at: tick,
                    fiber: yield* Effect.forkScoped(Effect.result(f.replica.syncSubset(top(byRank)))),
                });
            yield* TestClock.adjust(stepMs);
            yield* settle;
            for (const read of [...reads]) {
                const waited = (tick + 1 - read.at) * stepMs;
                if (read.fiber.pollUnsafe() !== undefined) {
                    slowest = Math.max(slowest, waited);
                    reads.splice(reads.indexOf(read), 1);
                } else expect(waited).toBeLessThanOrEqual(latencyMs * 4);
            }
        }
        // Reads did wait for fetches: this is not a window that was never invalidated.
        expect(slowest).toBeGreaterThanOrEqual(latencyMs);
        expect(f.loads.filter((load) => load.rows === 3).length).toBeGreaterThan(5);
        // The interference stops: the window settles on the source's rows.
        for (let step = 0; step < 20; step++) {
            yield* TestClock.adjust(latencyMs);
            yield* settle;
        }
        yield* Effect.result(f.replica.syncSubset(top(byRank)));
        expect(yield* f.shown(byRank)).toEqual(f.expected(byRank));
    })
);

it.live("a window that loads again does not read back the cached rows after it", () =>
    live(
        Effect.gen(function* () {
            const f = yield* fixture({ headroom: 0 });
            yield* f.hold(byRank);
            // A second list of the same type holds rows from the other end of this order.
            yield* f.hold(byTitle);
            expect(yield* f.shown(byTitle)).toEqual(["t39", "t38", "t37"]);
            yield* f.change("t00", { id: "t00", rank: 99, title: "title 99" }, byRank);
            expect(yield* f.shown(byRank)).toEqual(["t01", "t02", "t03"]);
            expect(yield* f.shown(byTitle)).toEqual(f.expected(byTitle));
            // One load of the window, and no read by identity of the other list's rows or
            // of the row that moved out.
            expect(f.loads.map((load) => load.rows)).toEqual([3]);
        })
    )
);
