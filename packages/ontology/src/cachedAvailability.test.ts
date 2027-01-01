import { objectExecutor, makeOntologyBackend } from "@party-stack/ontology-backend";
import { objectDocument } from "@party-stack/ontology-backend/query";
import { compileObjectSubset, objectSubset } from "@party-stack/ontology-backend/subset";
import { makeReplica, materializeQuery } from "@party-stack/ontology-replica";
import { Type } from "@party-stack/ontology-spec";
import { evaluateQuery, eq, field } from "@party-stack/ontology-storage";
import { Runtime } from "@party-stack/runtime";
import { memoryRuntimeFixture, runtimeFixtureContext } from "@party-stack/runtime/testing";
import { Deferred, Effect, Exit, Fiber, Scope, Stream } from "effect";
import { expect, test, vi } from "vite-plus/test";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { ObjectSubset } from "@party-stack/ontology-spec/query/ir";

interface Item {
    id: string;
    title: string;
}
const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Item",
            displayName: "Item",
            pluralDisplayName: "Items",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "title", displayName: "Title", type: Type.string({}) },
            ],
        },
    ],
};
const values = (rows: readonly Item[]) => rows.map(({ id, title }) => ({ id, title }));
const all = objectSubset("Item");
const one = objectSubset("Item", { where: eq(field("id"), "one") });
const fixture = Effect.fnUntraced(function* (name: string, initial: ObjectSubset) {
    const runtime = memoryRuntimeFixture("cached-availability", name);
    yield* Effect.addFinalizer(() => Effect.promise(() => runtime.cleanup()));
    const platform = runtimeFixtureContext(runtime).service;
    const requested = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let held = false;
    let loads = 0;
    let rows = [
        { key: "one", value: { id: "one", title: "Cached" } },
        { key: "two", value: { id: "two", title: "Other" } },
    ];
    const backend = makeOntologyBackend({
        ir,
        name: "availability",
        sourceId: "availability",
        supportsIdempotency: false,
        applyAction: () => Effect.die("Unexpected action"),
        executeFunction: () => Effect.void,
        watch: () => Effect.succeed(Stream.never),
        execute: objectExecutor((request) =>
            Effect.gen(function* () {
                loads++;
                if (held) {
                    yield* Deferred.succeed(requested, undefined);
                    yield* Deferred.await(release);
                }
                const scan = yield* compileObjectSubset(ir, request);
                return { rows: evaluateQuery(rows, scan.query), complete: true };
            })
        ),
    });
    const open = (scope: Scope.Scope) =>
        Scope.provide(
            makeReplica({
                definition: { kind: "static", ir },
                backend,
                id: name,
                cache: { objects: false, attachments: false },
                demand: { idleRetentionMs: 0 },
            }).pipe(Effect.provideService(Runtime, platform)),
            scope
        );
    const firstScope = yield* Scope.fork(yield* Effect.scope);
    const first = yield* open(firstScope);
    yield* first.demand.acquire(initial, { resultType: "complete" }).pipe(Scope.provide(firstScope));
    yield* Scope.close(firstScope, Exit.void);
    // The second owner must establish fresh coverage; only the persisted
    // previously complete region may satisfy cache-first readiness meanwhile.
    rows = rows.map((row) => (row.key === "one" ? { ...row, value: { ...row.value, title: "Fresh" } } : row));
    held = true;
    const replica = yield* open(yield* Effect.scope);
    return {
        replica,
        requested,
        release,
        get loads() {
            return loads;
        },
    };
});

const liveItems = Effect.fnUntraced(function* (
    replica: Effect.Success<ReturnType<typeof fixture>>["replica"],
    local = false
) {
    const ready = yield* Deferred.make<void>();
    let items: readonly Item[] = [];
    const stream = materializeQuery(
        replica.liveQuery(objectDocument(all), local ? { readFrom: "local" } : {})
    );
    const fiber = yield* Stream.runForEach(stream, (result) => {
        items = (result.rows as { value: Item }[]).map((row) => row.value);
        return Deferred.succeed(ready, undefined);
    }).pipe(Effect.forkScoped);
    return {
        ready,
        values: () => values(items),
        await: Effect.raceFirst(Deferred.await(ready), Fiber.join(fiber)),
    };
});

test("a previously complete region readies a live query while fresh refresh remains blocked", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture("complete-region", all);
                const cachedReady = yield* Deferred.make<void>();
                const cached = yield* f.replica.demand
                    .acquire(all)
                    .pipe(Effect.andThen(Deferred.succeed(cachedReady, undefined)), Effect.forkScoped);
                yield* Deferred.await(f.requested);
                // These must finish while the real backend read is still waiting.
                yield* Deferred.await(cachedReady).pipe(Effect.timeout("1 second"));
                yield* Fiber.join(cached);
                const query = yield* liveItems(f.replica);
                yield* query.await.pipe(Effect.timeout("1 second"));
                expect(query.values()).toEqual([
                    { id: "one", title: "Cached" },
                    { id: "two", title: "Other" },
                ]);
                expect(yield* Deferred.isDone(f.release)).toBe(false);
                const completeReady = yield* Deferred.make<void>();
                const complete = yield* f.replica.demand
                    .acquire(all, { resultType: "complete" })
                    .pipe(Effect.andThen(Deferred.succeed(completeReady, undefined)), Effect.forkScoped);
                yield* Effect.yieldNow;
                expect(yield* Deferred.isDone(completeReady)).toBe(false);
                yield* Deferred.succeed(f.release, undefined);
                yield* Fiber.join(complete);
                yield* Effect.promise(() =>
                    vi.waitFor(() =>
                        expect(query.values()).toEqual([
                            { id: "one", title: "Fresh" },
                            { id: "two", title: "Other" },
                        ])
                    )
                );
                expect(f.loads).toBeGreaterThanOrEqual(2);
            })
        )
    );
});

test("a cached point does not ready a larger query without historical coverage of that region", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture("partial-region", one);
                const acquired = yield* Deferred.make<void>();
                const native = yield* f.replica.demand
                    .acquire(all)
                    .pipe(Effect.andThen(Deferred.succeed(acquired, undefined)), Effect.forkScoped);
                const local = yield* liveItems(f.replica, true);
                const query = yield* liveItems(f.replica);
                yield* local.await;
                yield* Deferred.await(f.requested);
                expect(local.values()).toEqual([{ id: "one", title: "Cached" }]);
                expect(yield* Deferred.isDone(acquired)).toBe(false);
                expect(yield* Deferred.isDone(query.ready)).toBe(false);
                yield* Deferred.succeed(f.release, undefined);
                yield* Fiber.join(native);
                yield* query.await;
                expect(query.values()).toEqual([
                    { id: "one", title: "Fresh" },
                    { id: "two", title: "Other" },
                ]);
            })
        )
    );
});
