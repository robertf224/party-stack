import { it } from "@effect/vitest";
import { objectExecutor, makeOntologyBackend } from "@party-stack/ontology-backend";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { Type, type OntologyIR } from "@party-stack/ontology-spec";
import { eq, evaluateQuery, field } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Clock, Deferred, Effect, Exit, Fiber, Schema, Scope } from "effect";
import { expect } from "vitest";
import { makeReplica, replicaStateSource } from "./testing.js";
import type { CompiledSubset } from "@party-stack/ontology-backend/subset";

// Idle retention keeps a released subset's demand for a while so a consumer that comes back
// reuses its load and watch. A subset whose first load has not finished has nothing to reuse
// yet: keeping it only keeps a fetch running for rows nobody wants, such as a search the next
// keystroke replaced, and that fetch holds one of the replica's load slots.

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
                { name: "name", displayName: "Name", type: Type.string({}) },
            ],
        },
    ],
};
const rows = ["a", "ab", "abc", "b", "ba", "c"].map((name, index) => ({
    key: `item-${index}`,
    value: { id: `item-${index}`, name },
}));
const named = (name: string): CompiledSubset => ({
    objectType: "Item",
    query: { where: eq(field("name"), name) },
});

/** A live replica with a few load slots and a long idle window, over a backend whose fetches
 * take `latencyMs` of clock time and report when they start, finish or are cancelled. */
const fixture = Effect.fnUntraced(function* (latencyMs: number) {
    const fetches: Array<{
        readonly name: string;
        readonly startedAt: number;
        outcome?: "finished" | "cancelled";
    }> = [];
    const started = new Map<string, Deferred.Deferred<void>>();
    const startedFor = (name: string) => {
        let deferred = started.get(name);
        if (!deferred) started.set(name, (deferred = Deferred.makeUnsafe<void>()));
        return deferred;
    };
    const replica = yield* makeReplica({
        namespace: "idle-release",
        ir,
        tables: yield* Memory.make(),
        objectCacheGc: false,
        execute: () => Effect.void,
        demand: { idleRetentionMs: 60_000, maxConcurrentLoads: 2 },
        backend: makeOntologyBackend({
            ir,
            name: "fixture",
            sourceId: "fixture",
            supportsIdempotency: false,
            refresh: () => ({ pollIntervalMs: false }),
            applyAction: () => Effect.die("No writes expected"),
            executeFunction: () => Effect.void,
            execute: objectExecutor((request) =>
                Effect.flatMap(compileObjectSubset(ir, request), (subset) =>
                    Effect.gen(function* () {
                        // The searched term is the filter's only string literal of this shape.
                        const name = /"(term-\d+|[ab])"/.exec(JSON.stringify(subset.query?.where))?.[1] ?? "";
                        const fetch: (typeof fetches)[number] = {
                            name,
                            startedAt: yield* Clock.currentTimeMillis,
                        };
                        fetches.push(fetch);
                        yield* Deferred.succeed(startedFor(name), undefined);
                        yield* Effect.sleep(latencyMs).pipe(
                            Effect.onInterrupt(() =>
                                Effect.sync(() => {
                                    fetch.outcome = "cancelled";
                                })
                            )
                        );
                        fetch.outcome = "finished";
                        return { rows: evaluateQuery(rows, subset.query), complete: true };
                    })
                )
            ),
        }),
    });
    return { replica, fetches, startedFor };
});

it.live("a released subset whose first load has not finished cancels that load at once", () =>
    Effect.scoped(
        Effect.gen(function* () {
            const { replica, fetches, startedFor } = yield* fixture(10_000);
            const consumer = yield* Scope.make();
            yield* replica.demand(named("a")).pipe(Scope.provide(consumer));
            yield* Deferred.await(startedFor("a")).pipe(Effect.timeout("2 seconds"));
            yield* Scope.close(consumer, Exit.void);
            // Well inside the 60 second idle window.
            yield* Effect.sleep("100 millis");
            expect(fetches.map((fetch) => fetch.outcome)).toEqual(["cancelled"]);
            expect((yield* replica.status).demands).toEqual([]);
        })
    )
);

it.live("a released subset that has loaded stays live for the idle window and is reused", () =>
    Effect.scoped(
        Effect.gen(function* () {
            const { replica, fetches } = yield* fixture(10);
            const first = yield* Scope.make();
            yield* replica.demand(named("b")).pipe(Scope.provide(first));
            yield* replica.syncSubset(named("b")).pipe(Effect.timeout("2 seconds"));
            yield* Scope.close(first, Exit.void);
            yield* Effect.sleep("50 millis");
            const [kept] = (yield* replica.status).demands;
            expect(kept?.references).toBe(0);
            expect(kept?.idleUntil).toBeDefined();
            const again = yield* Scope.make();
            yield* replica.demand(named("b")).pipe(Scope.provide(again));
            yield* replica.syncSubset(named("b")).pipe(Effect.timeout("2 seconds"));
            expect(fetches.map((fetch) => fetch.name)).toEqual(["b"]);
            yield* Scope.close(again, Exit.void);
        })
    )
);

it.live("a child that drops a search it never received cancels its owner's fetch too", () =>
    Effect.scoped(
        Effect.gen(function* () {
            // An app's view replica fed by a device or worker replica, which does the fetching.
            const { replica: owner, fetches, startedFor } = yield* fixture(10_000);
            const child = yield* makeReplica({
                namespace: "idle-release-child",
                ir,
                tables: yield* Memory.make(),
                source: replicaStateSource(owner),
                execute: () => Effect.void,
            });
            const consumer = yield* Scope.make();
            yield* child.demand(named("a")).pipe(Scope.provide(consumer));
            yield* Deferred.await(startedFor("a")).pipe(Effect.timeout("2 seconds"));
            yield* Scope.close(consumer, Exit.void);
            yield* Effect.sleep("300 millis");
            expect(fetches.map((fetch) => fetch.outcome)).toEqual(["cancelled"]);
        })
    )
);

// `syncSubset` waits for a demanded subset. When the subset is no longer demanded it returns,
// whether the replica loads for itself or is fed by an owner's delivery, rather than wait
// for rows nothing will load.
it.live("a reader waiting for a released subset returns, and its fetch is cancelled", () =>
    Effect.scoped(
        Effect.gen(function* () {
            const { replica, fetches, startedFor } = yield* fixture(10_000);
            const consumer = yield* Scope.make();
            yield* replica.demand(named("a")).pipe(Scope.provide(consumer));
            const read = yield* Effect.forkScoped(replica.syncSubset(named("a")));
            yield* Deferred.await(startedFor("a")).pipe(Effect.timeout("2 seconds"));
            yield* Scope.close(consumer, Exit.void);
            yield* Fiber.join(read).pipe(Effect.timeout("2 seconds"));
            yield* Effect.sleep("50 millis");
            expect(fetches.map((fetch) => fetch.outcome)).toEqual(["cancelled"]);
        })
    )
);

it.live("a child's reader waiting for a subset it dropped returns", () =>
    Effect.scoped(
        Effect.gen(function* () {
            const { replica: owner, startedFor } = yield* fixture(10_000);
            const child = yield* makeReplica({
                namespace: "idle-release-reader-child",
                ir,
                tables: yield* Memory.make(),
                source: replicaStateSource(owner),
                execute: () => Effect.void,
            });
            const consumer = yield* Scope.make();
            yield* child.demand(named("a")).pipe(Scope.provide(consumer));
            const read = yield* Effect.forkScoped(child.syncSubset(named("a")));
            yield* Deferred.await(startedFor("a")).pipe(Effect.timeout("2 seconds"));
            yield* Scope.close(consumer, Exit.void);
            yield* Fiber.join(read).pipe(Effect.timeout("2 seconds"));
        })
    )
);

const Scenario = Schema.Struct({
    // Each keystroke searches a new term; the last one is the search the user waits for.
    keystrokes: Schema.Int.check(Schema.isBetween({ minimum: 3, maximum: 9 })),
    intervalMs: Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 40 })),
    latencyMs: Schema.Int.check(Schema.isBetween({ minimum: 400, maximum: 800 })),
});
/** How long a keystroke's fetch may wait to start. Below the fetch latency: a slot freed only
 * when a superseded fetch finishes cannot meet it. */
const START_BOUND_MS = 150;

// Safety: every superseded search's fetch is cancelled before it finishes, and the last search
// reads exactly the backend's rows. Progress: while keystrokes keep arriving, each one's fetch
// starts promptly, though there are fewer load slots than keystrokes and every fetch outlasts
// the gap between keystrokes. Checked during the typing, not after it stops.
it.live.prop(
    "searches replaced while typing release their fetches, and each new search starts promptly",
    [Scenario],
    ([scenario]) =>
        Effect.scoped(
            Effect.gen(function* () {
                const { replica, fetches, startedFor } = yield* fixture(scenario.latencyMs);
                const failures: string[] = [];
                const terms = Array.from({ length: scenario.keystrokes }, (_, index) => `term-${index}`);
                let consumer: Scope.Closeable | undefined;
                for (const term of terms) {
                    const next = yield* Scope.make();
                    const demandedAt = yield* Clock.currentTimeMillis;
                    yield* replica.demand(named(term)).pipe(Scope.provide(next));
                    // The previous search is replaced once the new one holds its demand.
                    if (consumer) yield* Scope.close(consumer, Exit.void);
                    consumer = next;
                    const start = yield* Deferred.await(startedFor(term)).pipe(
                        Effect.timeoutOption(START_BOUND_MS)
                    );
                    if (start._tag === "None")
                        failures.push(
                            `${term}'s fetch did not start within ${START_BOUND_MS} ms of its demand`
                        );
                    else {
                        const fetch = fetches.find((candidate) => candidate.name === term)!;
                        if (fetch.startedAt - demandedAt > START_BOUND_MS)
                            failures.push(`${term}'s fetch started ${fetch.startedAt - demandedAt} ms late`);
                    }
                    yield* Effect.sleep(scenario.intervalMs);
                }
                const last = named(terms.at(-1)!);
                yield* replica.syncSubset(last).pipe(Effect.timeout(scenario.latencyMs + 2_000));
                const read = yield* replica.readCovered(last);
                if (JSON.stringify(read) !== JSON.stringify(evaluateQuery(rows, last.query)))
                    failures.push("the last search differs from the backend");
                for (const fetch of fetches.slice(0, -1))
                    if (fetch.outcome !== "cancelled")
                        failures.push(
                            `${fetch.name}'s replaced fetch was ${fetch.outcome ?? "still running"}`
                        );
                if (consumer) yield* Scope.close(consumer, Exit.void);
                if (failures.length) return yield* Effect.fail(new Error(failures.join("; ")));
                return true;
            })
        ),
    { arbitrary: { runs: 12, seed: "idle-release-v1" }, timeout: 120_000 }
);
