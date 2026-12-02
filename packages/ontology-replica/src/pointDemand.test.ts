import { it } from "@effect/vitest";
import { BackendError, makeOntologyBackend } from "@party-stack/ontology-backend";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { o, type OntologyIR } from "@party-stack/ontology-spec";
import { eq, evaluateQuery, field } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Deferred, Effect, Fiber, Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import { makeReplica } from "./testing.js";
import type { CompiledSubset } from "@party-stack/ontology-backend/subset";

// A point demand asks for one object by its primary key: an object screen, an action's
// parameter defaults, a link. These tests hold it to answering as fast as its own row can be
// fetched, whatever a list of the same type is doing.

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    queryFunctionTypes: [],
    actionTypes: [],
    objectTypes: [
        {
            name: "Task",
            displayName: "Task",
            pluralDisplayName: "Tasks",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "Id", type: o.string({}) },
                { name: "title", displayName: "Title", type: o.string({}) },
            ],
        },
    ],
};
const whole: CompiledSubset = { objectType: "Task" };
const point = (id: string): CompiledSubset => ({
    objectType: "Task",
    query: { where: eq(field("id"), id), limit: 1 },
});

const fixture = Effect.fnUntraced(function* (settings: { readonly watch: boolean }) {
    const rows = new Map(
        Array.from({ length: 5 }, (_, n) => [`t${n}`, { id: `t${n}`, title: `Task ${n}` }] as const)
    );
    const loads: CompiledSubset[] = [];
    // While set, a load of the whole type waits here, as a long list does.
    let heldList: Deferred.Deferred<void> | undefined;
    let failPoints = false;
    const replica = yield* makeReplica({
        namespace: "point-demand",
        ir,
        tables: yield* Memory.make(),
        execute: () => Effect.void,
        backend: makeOntologyBackend({
            ir,
            name: "fixture",
            sourceId: "fixture",
            supportsIdempotency: false,
            queryFunction: () => Effect.void,
            applyAction: () => Effect.die("No actions"),
            refresh: () => ({ pollIntervalMs: false }),
            loadSubset: (request) =>
                Effect.gen(function* () {
                    const subset = yield* compileObjectSubset(ir, request);
                    loads.push(subset);
                    if (!subset.query?.where && heldList) yield* Deferred.await(heldList);
                    if (subset.query?.where && failPoints)
                        return yield* new BackendError({
                            operation: "loadSubset",
                            kind: "Unavailable",
                            message: "Fetch failed.",
                            retryable: true,
                        });
                    return {
                        complete: true,
                        rows: evaluateQuery(
                            [...rows.values()].map((value) => ({ key: value.id, value: { ...value } })),
                            subset.query ?? {}
                        ),
                    };
                }),
            ...(settings.watch ? { watchSubset: () => Effect.succeed(Stream.never) } : {}),
        }),
    });
    /** Let forked work run without moving the clock. */
    const settle = Effect.gen(function* () {
        for (let step = 0; step < 60; step++) {
            yield* TestClock.adjust(0);
            yield* Effect.yieldNow;
        }
    });
    /** A consumer of one subset: holds its demand and waits for it to be ready. */
    const read = Effect.fnUntraced(function* (subset: CompiledSubset) {
        const scope = yield* Scope.make();
        yield* replica.demand(subset).pipe(Scope.provide(scope));
        const ready = yield* Effect.forkScoped(replica.syncSubset(subset));
        return { scope, ready, done: () => ready.pollUnsafe() !== undefined };
    });
    return {
        replica,
        rows,
        loads,
        settle,
        read,
        holdList: Effect.gen(function* () {
            heldList = yield* Deferred.make<void>();
        }),
        releaseList: Effect.suspend(() => {
            const held = heldList;
            heldList = undefined;
            return held ? Deferred.succeed(held, undefined) : Effect.void;
        }),
        pointLoads: () => loads.filter((subset) => subset.query?.where !== undefined).length,
        failPointLoads: (fail: boolean) => {
            failPoints = fail;
        },
    };
});

for (const watch of [false, true])
    it.effect(`a point demand answers while a list of its type is still loading (watch: ${watch})`, () =>
        Effect.gen(function* () {
            const f = yield* fixture({ watch });
            yield* f.holdList;
            const list = yield* f.read(whole);
            yield* f.settle;
            expect(list.done()).toBe(false);
            // An object opened while the list loads waits for it briefly, in case it lands...
            const object = yield* f.read(point("t3"));
            yield* f.settle;
            expect([object.done(), f.pointLoads()]).toEqual([false, 0]);
            yield* TestClock.adjust("299 millis");
            yield* f.settle;
            expect([object.done(), f.pointLoads()]).toEqual([false, 0]);
            // ...then fetches its one row alongside, and answers while the list is still loading.
            yield* TestClock.adjust("1 millis");
            yield* f.settle;
            expect(list.done()).toBe(false);
            expect(object.done()).toBe(true);
            yield* Fiber.join(object.ready);
            expect(yield* f.replica.confirmed.get("Task", "t3")).toEqual({ id: "t3", title: "Task 3" });
            expect(f.pointLoads()).toBe(1);
            // The list then lands and both stand; the row is not fetched again.
            yield* f.releaseList;
            yield* f.settle;
            expect(list.done()).toBe(true);
            yield* Fiber.join(list.ready);
            expect(yield* f.replica.confirmed.loadSubset("Task")).toHaveLength(5);
            expect(f.pointLoads()).toBe(1);
        })
    );

it.effect("a point demand uses a list that lands within its wait, without fetching its row", () =>
    Effect.gen(function* () {
        const f = yield* fixture({ watch: true });
        yield* f.holdList;
        const list = yield* f.read(whole);
        const object = yield* f.read(point("t1"));
        yield* TestClock.adjust("200 millis");
        yield* f.settle;
        expect([list.done(), object.done()]).toEqual([false, false]);
        yield* f.releaseList;
        yield* f.settle;
        expect([list.done(), object.done()]).toEqual([true, true]);
        // Long after, its row was still never fetched on its own.
        yield* TestClock.adjust("10 seconds");
        yield* f.settle;
        expect(f.pointLoads()).toBe(0);
        // Nor is an object asked for once the list is in.
        const later = yield* f.read(point("t2"));
        yield* f.settle;
        expect(later.done()).toBe(true);
        expect(f.pointLoads()).toBe(0);
    })
);

it.effect("a point fetch that fails is still answered by the list it ran alongside", () =>
    Effect.gen(function* () {
        const f = yield* fixture({ watch: true });
        yield* f.holdList;
        f.failPointLoads(true);
        const list = yield* f.read(whole);
        const object = yield* f.read(point("t1"));
        yield* TestClock.adjust("300 millis");
        yield* f.settle;
        // Its own fetch failed; the list can still prove it.
        expect(f.pointLoads()).toBe(1);
        expect(object.done()).toBe(false);
        yield* f.releaseList;
        yield* f.settle;
        expect(list.done()).toBe(true);
        expect(object.done()).toBe(true);
        yield* Fiber.join(object.ready);
        expect(yield* f.replica.confirmed.get("Task", "t1")).toEqual({ id: "t1", title: "Task 1" });
    })
);

for (const watch of [false, true])
    it.effect(
        `point demands made one after another each answer without waiting for time to pass (watch: ${watch})`,
        () =>
            Effect.gen(function* () {
                const f = yield* fixture({ watch });
                const list = yield* f.read(whole);
                yield* f.settle;
                expect(list.done()).toBe(true);
                for (const [index, id] of ["t0", "t1", "t2", "t3"].entries()) {
                    const object = yield* f.read(point(id));
                    yield* f.settle;
                    expect([id, object.done()]).toEqual([id, true]);
                    yield* Scope.close(object.scope, yield* Effect.exit(Effect.void));
                    // Sometimes right away, sometimes after its demand's idle retention has passed.
                    yield* TestClock.adjust(index % 2 === 0 ? "1 seconds" : "7 seconds");
                    yield* f.settle;
                }
                // And with the list's consumer gone, a new object still answers at once.
                yield* Scope.close(list.scope, yield* Effect.exit(Effect.void));
                yield* TestClock.adjust("7 seconds");
                yield* f.settle;
                const later = yield* f.read(point("t4"));
                yield* f.settle;
                expect(later.done()).toBe(true);
            })
    );
