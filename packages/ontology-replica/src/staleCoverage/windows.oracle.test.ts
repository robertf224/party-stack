import { isDeepStrictEqual } from "node:util";
import { it } from "@effect/vitest";
import { BackendError, makeOntologyBackend, type SubsetWatchEvent } from "@party-stack/ontology-backend";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { evaluateQuery, field, type Query } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Effect, Exit, Fiber, PubSub, Schema, Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import { makeReplica } from "../testing.js";
import { ir } from "./oracle.js";
import type { DemandPolicy } from "../demandCache.js";

// A row-by-row freshness check cannot detect a gap at a join between two
// windows. Check the ordered prefix against an independent source order.
const key = (i: number) => `i${String(i).padStart(2, "0")}`;
const orderBy = [{ field: field("value") }, { field: field("id") }];
const top = (limit: number, after?: number) => ({
    objectType: "Item",
    query: {
        orderBy,
        limit,
        ...(after === undefined
            ? {}
            : {
                  after: { values: [Math.floor(after / 3), key(after)], key: key(after) },
              }),
    },
});
const fixture = Effect.fnUntraced(function* (settings: {
    serial?: boolean;
    headroom?: number;
    latency?: number | ((load: number) => number);
    watch?: boolean;
    age?: number;
    decline?: "unsupported" | "partial";
    canLoadWindowIndependently?: DemandPolicy["canLoadWindowIndependently"];
    failWindow?: boolean;
}) {
    const source = Array.from({ length: 32 }, (_, i) => ({
        id: key(i),
        value: Math.floor(i / 3),
        version: 1,
        group: "a",
    }));
    const loads: Query[] = [];
    const events = yield* PubSub.unbounded<SubsetWatchEvent>();
    const backend = makeOntologyBackend({
        ir,
        name: "window-oracle",
        sourceId: "window-oracle",
        supportsIdempotency: false,
        executeFunction: () => Effect.void,
        applyAction: () => Effect.die("Unexpected action"),
        ...(settings.watch
            ? {
                  watchSubset: () => PubSub.subscribe(events).pipe(Effect.map(Stream.fromSubscription)),
              }
            : {}),
        loadSubset: (request) =>
            Effect.gen(function* () {
                const { query = {} } = yield* compileObjectSubset(ir, request);
                loads.push(query);
                if (query.limit && settings.failWindow)
                    return yield* new BackendError({
                        operation: "loadSubset",
                        kind: "Unavailable",
                        retryable: false,
                        message: "Window unavailable",
                    });
                if (query.after && settings.decline === "unsupported")
                    return yield* new BackendError({
                        operation: "loadSubset",
                        kind: "NotImplemented",
                        retryable: false,
                        message: "No seeks",
                    });
                const rows = evaluateQuery(
                    source.map((value) => ({ key: value.id, value })),
                    query
                );
                // Capture before the latency so a later watch event can overtake a load.
                const load = loads.length;
                const delay =
                    typeof settings.latency === "function"
                        ? settings.latency(load)
                        : load > 1
                          ? settings.latency
                          : 0;
                if (delay) yield* Effect.sleep(delay);
                return { complete: !query.after || settings.decline !== "partial", rows };
            }),
    });
    const replica = yield* makeReplica({
        namespace: "window-oracle",
        ir,
        tables: yield* Memory.make(),
        backend,
        execute: () => Effect.void,
        startSync: false,
        live: true,
        scheduling: settings.serial ? "serial" : undefined,
        windowHeadroom: settings.headroom ?? 0,
        demand: {
            refresh: { maxCoverageAgeMs: settings.age ?? 60_000 },
            canLoadWindowIndependently: settings.canLoadWindowIndependently,
        },
    });
    const read = Effect.fnUntraced(function* (limit: number, after?: number) {
        const subset = top(limit, after);
        yield* replica.demand(subset);
        yield* replica.syncSubset(subset);
        return (yield* replica.confirmed.loadSubset("Item", subset.query)).map((row) => row.value);
    });
    const expected = (limit: number, start = 0) =>
        [...source].sort((a, b) => a.value - b.value || a.id.localeCompare(b.id)).slice(start, start + limit);
    const move = Effect.fnUntraced(function* (index: number, value: number) {
        const row = source[index]!;
        const changed = { ...row, value, version: row.version + 1 };
        source[index] = changed;
        yield* PubSub.publish(events, { changes: [{ kind: "put", key: changed.id, value: changed }] });
        yield* TestClock.adjust(0);
    });
    // A row the source drops without telling anyone.
    const drop = (index: number) => void source.splice(index, 1);
    const requests = () => loads.map(({ after, limit }) => [after?.key, limit]);
    return { read, expected, loads, requests, move, drop, replica };
});

const same = (actual: unknown, expected: unknown) =>
    isDeepStrictEqual(actual, expected)
        ? Effect.void
        : Effect.fail(new Error(`Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`));

const growth = Schema.Struct({
    initial: Schema.Literals([4, 7, 10]),
    headroom: Schema.Literals([0, 1, 3]),
    extra: Schema.Literals([4, 7, 10]),
});

for (const serial of [false, true])
    it.effect.prop(
        `growing windows and covered seeks agree with the source (${serial ? "serial" : "detached"})`,
        [growth],
        ([{ initial, headroom, extra }]) =>
            Effect.scoped(
                Effect.gen(function* () {
                    const f = yield* fixture({ serial, headroom });
                    const limit = initial + extra;
                    yield* same(yield* f.read(initial), f.expected(initial));
                    yield* same(yield* f.read(initial + headroom), f.expected(initial + headroom));
                    yield* same(yield* f.read(2, 1), f.expected(2, 2));
                    yield* same(yield* f.read(limit), f.expected(limit));
                    yield* same(yield* f.read(40), f.expected(40));
                    // The short final suffix is read again as one window, which proves the whole filter.
                    yield* same(yield* f.read(50), f.expected(50));
                    yield* same(yield* f.read(5, 29), f.expected(5, 30));
                    yield* same(f.requests(), [
                        [undefined, initial + headroom],
                        [key(initial + headroom - 1), extra],
                        [key(limit + headroom - 1), 40 - limit],
                        [undefined, 40 + headroom],
                    ]);
                })
            ),
        { arbitrary: { runs: 15, seed: "window-growth-v1" } }
    );

it.effect.prop(
    "a watch edit crossing an in-flight suffix forces a bounded restart before the read returns",
    [growth],
    ([{ initial, headroom, extra }]) =>
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture({ headroom, latency: 40, watch: true });
                const limit = initial + extra;
                yield* f.read(initial);
                // An insertion before the boundary changes its row count but leaves the proof valid.
                yield* f.move(31, -2);
                const growing = yield* Effect.forkScoped(f.read(limit));
                yield* TestClock.adjust(10);
                yield* same(f.loads[1]?.after?.key, key(initial + headroom - 2));
                yield* f.move(initial + headroom + 1, -1);
                // Move enough rows out that appending the captured suffix leaves
                // a gap even with headroom. The original prefix remains covered.
                for (let i = 0; i <= headroom; i++) yield* f.move(i, 99);
                yield* TestClock.adjust(120);
                if (!growing.pollUnsafe()) return yield* Effect.fail(new Error("Window restart stalled"));
                yield* same(yield* Fiber.join(growing), f.expected(limit));
                yield* same(
                    f.loads.map(({ after, limit }) => [after?.key, limit]),
                    [
                        [undefined, initial + headroom],
                        [key(initial + headroom - 2), extra],
                        [undefined, limit + headroom],
                    ]
                );
            })
        ),
    { arbitrary: { runs: 12, seed: "window-edit-v1" } }
);

for (const { edit, index, to, restarts } of [
    { edit: "past the window", index: 31, to: 50, restarts: false },
    { edit: "to a retained row in place", index: 2, to: 0, restarts: false },
    { edit: "to a fetched row in place", index: 12, to: 4, restarts: false },
    { edit: "that enters the retained rows", index: 31, to: -1, restarts: true },
    { edit: "that leaves the retained rows", index: 1, to: 99, restarts: true },
])
    it.effect(`an edit ${edit} ${restarts ? "restarts" : "keeps"} the suffix in flight`, () =>
        Effect.gen(function* () {
            const f = yield* fixture({ headroom: 3, latency: 40, watch: true });
            yield* f.read(7);
            const growing = yield* Effect.forkScoped(f.read(14));
            yield* TestClock.adjust(10);
            yield* f.move(index, to);
            yield* TestClock.adjust(100);
            if (!growing.pollUnsafe()) return yield* Effect.fail(new Error("Growing window stalled"));
            yield* same(yield* Fiber.join(growing), f.expected(14));
            yield* same(f.requests(), [[undefined, 10], [key(9), 7], ...(restarts ? [[undefined, 17]] : [])]);
        })
    );

it.effect("edits that enter the fetched range join the suffix in flight", () =>
    Effect.gen(function* () {
        const f = yield* fixture({ headroom: 3, latency: 40, watch: true });
        yield* f.read(7);
        const growing = yield* Effect.forkScoped(f.read(14));
        yield* TestClock.adjust(10);
        // Read back by key, as a cached row the suffix did not return.
        yield* f.move(31, 4);
        yield* TestClock.adjust(50);
        // Lands during that read-back, so only its fetch stamp shows it is newer.
        yield* f.move(30, 4);
        yield* TestClock.adjust(100);
        if (!growing.pollUnsafe()) return yield* Effect.fail(new Error("Growing window stalled"));
        yield* same(yield* Fiber.join(growing), f.expected(14));
        yield* same(f.requests(), [
            [undefined, 10],
            [key(9), 7],
            [undefined, undefined],
        ]);
    })
);

it.effect("a row an older load installs inside the fetched range forces a restart", () =>
    Effect.gen(function* () {
        // The older page outlasts the suffix and its read-back, and then installs a stale row.
        const f = yield* fixture({ latency: (load) => [0, 0, 100, 40, 80][load - 1] ?? 0 });
        yield* f.read(4);
        yield* f.read(2, 9);
        const older = yield* Effect.forkScoped(f.read(2, 19));
        yield* TestClock.adjust(1);
        yield* f.move(10, 99);
        yield* f.move(20, 99);
        const growing = yield* Effect.forkScoped(f.read(30));
        yield* TestClock.adjust(200);
        if (!older.pollUnsafe() || !growing.pollUnsafe())
            return yield* Effect.fail(new Error("Overlapping windows stalled"));
        yield* same(yield* Fiber.join(growing), f.expected(30));
        yield* same(f.requests().slice(2), [
            [key(19), 2],
            [key(3), 26],
            [undefined, undefined],
            [undefined, 30],
            [undefined, undefined],
        ]);
    })
);

it.effect.prop(
    "growing reads finish while edits and invalidations overtake every fetch",
    [growth, Schema.Struct({ toEnd: Schema.Boolean, invalidate: Schema.Boolean })],
    ([{ initial, headroom, extra }, { toEnd, invalidate }]) =>
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture({ headroom, latency: 40, watch: true });
                yield* f.read(initial);
                const read = yield* Effect.forkScoped(f.read(toEnd ? 40 : initial + extra));
                yield* TestClock.adjust(10);
                yield* same(f.loads[1]?.after?.key, key(initial + headroom - 1));
                for (let tick = 0; tick < 16; tick++) {
                    yield* f.move(0, -tick - 1);
                    if (invalidate) yield* f.replica.invalidate(["Item"]);
                    yield* TestClock.adjust(10);
                }
                if (!read.pollUnsafe())
                    return yield* Effect.fail(new Error("Invalidations starved a growing window"));
                yield* Fiber.join(read);
                yield* same(f.loads.filter(({ after }) => after).length, 1);
                if (f.loads.length > 4) return yield* Effect.fail(new Error("Too many retries"));
            })
        ),
    { arbitrary: { runs: 30, seed: "window-progress-v1" } }
);

for (const serial of [false, true]) {
    const mode = serial ? "serial" : "detached";
    it.effect(`reaching the end finds a row that moved before the cursor unseen (${mode})`, () =>
        Effect.gen(function* () {
            const f = yield* fixture({ serial, headroom: 4 });
            yield* same(yield* f.read(10), f.expected(10));
            // Neither the first window nor a suffix past its end holds this row.
            yield* f.move(31, -1);
            yield* same(yield* f.read(50), f.expected(50));
            yield* same(f.requests(), [
                [undefined, 14],
                [key(13), 40],
                [undefined, 54],
            ]);
            yield* same(yield* f.read(60), f.expected(60));
            yield* same(yield* f.read(10), f.expected(10));
            yield* same(yield* f.read(6, 29), f.expected(6, 31));
            yield* same(f.loads.length, 3);
        })
    );
    it.effect(`a growing seek that reaches the end also restarts from its own cursor (${mode})`, () =>
        Effect.gen(function* () {
            const f = yield* fixture({ serial });
            yield* same(yield* f.read(4, 5), f.expected(4, 6));
            yield* f.move(31, 1);
            yield* same(yield* f.read(50, 5), f.expected(50, 6));
            yield* same(f.requests(), [
                [key(5), 4],
                [key(9), 46],
                [key(5), 50],
            ]);
        })
    );
    it.effect.prop(
        `every later read agrees once a growing window reached the end over unseen edits (${mode})`,
        [
            growth,
            Schema.Array(
                Schema.Struct({
                    index: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 27 })),
                    to: Schema.Literals(["drop", -1, 1, 4, 6, 99]),
                })
            ).check(Schema.isMaxLength(4)),
        ],
        ([{ initial, headroom, extra }, edits]) =>
            Effect.scoped(
                Effect.gen(function* () {
                    const f = yield* fixture({ serial, headroom });
                    yield* f.read(initial);
                    for (const { index, to } of edits)
                        if (to === "drop") f.drop(index);
                        else yield* f.move(index, to);
                    for (const limit of [40, 50, initial + extra, initial])
                        yield* same(yield* f.read(limit), f.expected(limit));
                    // Rows that left the window while cached are read back by key besides.
                    yield* same(f.requests().filter(([, limit]) => limit !== undefined).length, 3);
                    yield* same(f.requests()[2], [undefined, 40 + headroom]);
                })
            ),
        { arbitrary: { runs: 40, seed: "window-end-v1" } }
    );
}

it.effect("a short cursor page never repairs rows before the cursor or proves the whole filter", () =>
    Effect.gen(function* () {
        const f = yield* fixture({});
        yield* f.read(6);
        yield* same(yield* f.read(5, 29), f.expected(5, 30));
        yield* same(yield* f.read(12), f.expected(12));
        yield* same(
            f.loads.map(({ after, limit }) => [after?.key, limit]),
            [
                [undefined, 6],
                [key(29), 5],
                [key(5), 6],
            ]
        );
    })
);

it.effect("an extension inherits the oldest confirmation time", () =>
    Effect.gen(function* () {
        const f = yield* fixture({ age: 100 });
        yield* f.read(4);
        yield* TestClock.adjust(60);
        yield* f.read(8);
        yield* TestClock.adjust(60);
        yield* same(yield* f.read(12), f.expected(12));
        yield* same(
            f.loads.map(({ after, limit }) => [after?.key, limit]),
            [
                [undefined, 4],
                [key(3), 4],
                [undefined, 12],
            ]
        );
    })
);

for (const decline of ["unsupported", "partial"] as const)
    it.effect(`a suffix that is ${decline} retries the original bound`, () =>
        Effect.gen(function* () {
            const f = yield* fixture({ decline });
            yield* f.read(4);
            yield* same(yield* f.read(10), f.expected(10));
            yield* same(
                f.loads.map(({ after, limit }) => [after?.key, limit]),
                [
                    [undefined, 4],
                    [key(3), 6],
                    [undefined, 10],
                ]
            );
        })
    );

for (const serial of [false, true]) {
    const mode = serial ? "serial" : "detached";
    it.effect(`a prefix that expires mid-fetch forces a new bounded read (${mode})`, () =>
        Effect.gen(function* () {
            const f = yield* fixture({ serial, age: 100, latency: 40 });
            yield* f.read(4);
            yield* TestClock.adjust(80);
            const read = yield* Effect.forkScoped(f.read(10));
            yield* TestClock.adjust(100);
            if (!read.pollUnsafe()) return yield* Effect.fail(new Error("Expired window restart stalled"));
            yield* same(yield* Fiber.join(read), f.expected(10));
            yield* same(
                f.loads.map(({ after, limit }) => [after?.key, limit]),
                [
                    [undefined, 4],
                    [key(3), 6],
                    [undefined, 10],
                ]
            );
        })
    );
    it.effect(`a key repeated across the boundary retries the full window (${mode})`, () =>
        Effect.gen(function* () {
            const f = yield* fixture({ serial });
            yield* f.read(4);
            // With no watch, the suffix is the first indication of this move.
            yield* f.move(0, 2);
            yield* same(yield* f.read(10), f.expected(10));
            yield* same(
                f.loads.map(({ after, limit }) => [after?.key, limit]),
                [
                    [undefined, 4],
                    [key(3), 6],
                    [undefined, 10],
                ]
            );
        })
    );
}

// The unbounded download takes longer than several independent page reads.
const all = { objectType: "Item" };
const delayCatalog = (n: number) => (n === 1 ? 500 : 30);
const startCatalog = Effect.fnUntraced(function* (f: Effect.Success<ReturnType<typeof fixture>>) {
    yield* f.replica.demand(all);
    const catalog = yield* Effect.forkScoped(f.replica.syncSubset(all));
    yield* TestClock.adjust(10);
    yield* same(f.requests(), [[undefined, undefined]]);
    return catalog;
});

for (const serial of [false, true])
    it.effect.prop(
        `a cold window agrees with the catalog and stays cached (${serial ? "serial" : "detached"})`,
        [growth],
        ([{ initial, headroom, extra }]) =>
            Effect.scoped(
                Effect.gen(function* () {
                    const f = yield* fixture({
                        serial,
                        headroom,
                        latency: delayCatalog,
                        canLoadWindowIndependently: () => true,
                    });
                    const catalog = yield* startCatalog(f);
                    const read = yield* Effect.forkScoped(f.read(initial));
                    const again = yield* Effect.forkScoped(f.read(initial));
                    yield* TestClock.adjust(600);
                    yield* same(yield* Fiber.join(read), f.expected(initial));
                    yield* same(yield* Fiber.join(again), f.expected(initial));
                    yield* Fiber.join(catalog);
                    yield* same(yield* f.read(initial + extra), f.expected(initial + extra));
                    yield* same(f.requests(), [
                        [undefined, undefined],
                        ...(serial ? [] : [[undefined, initial + headroom]]),
                    ]);
                })
            ),
        { arbitrary: { runs: 8, seed: "catalog-coverage-v1" } }
    );

it.effect.prop(
    "cold windows finish while a catalog downloads and edits keep arriving",
    [growth, Schema.Boolean],
    ([{ initial, headroom, extra }, seek]) =>
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture({
                    headroom,
                    latency: delayCatalog,
                    watch: true,
                    canLoadWindowIndependently: ({ query }) => seek || !query?.after,
                });
                const catalog = yield* startCatalog(f);
                const read = yield* Effect.forkScoped(f.read(initial));
                for (let tick = 0; tick < 8; tick++) {
                    yield* f.move(0, -tick - 1);
                    yield* TestClock.adjust(10);
                }
                if (!read.pollUnsafe()) return yield* Effect.fail(new Error("Cold window stalled"));
                yield* Fiber.join(read);
                const grow = yield* Effect.forkScoped(f.read(initial + extra));
                for (let tick = 8; tick < 16; tick++) {
                    yield* f.move(0, -tick - 1);
                    yield* TestClock.adjust(10);
                }
                if (!grow.pollUnsafe()) return yield* Effect.fail(new Error("Growing window stalled"));
                yield* Fiber.join(grow);
                yield* same(catalog.pollUnsafe(), undefined);
                yield* same(f.requests(), [
                    [undefined, undefined],
                    [undefined, initial + headroom],
                    seek ? [key(initial + headroom - 1), extra] : [undefined, initial + extra + headroom],
                ]);
                yield* TestClock.adjust(500);
                yield* Fiber.join(catalog);
                yield* same(yield* f.read(initial + extra), f.expected(initial + extra));
            })
        ),
    { arbitrary: { runs: 12, seed: "catalog-progress-v1" } }
);

it.effect(
    "a foreground reader promotes its queued window, then a failed read falls back to the catalog",
    () =>
        Effect.gen(function* () {
            const f = yield* fixture({
                latency: delayCatalog,
                canLoadWindowIndependently: () => true,
                failWindow: true,
            });
            yield* f.replica.demand(top(4));
            const catalog = yield* startCatalog(f);
            const read = yield* Effect.forkScoped(f.read(4));
            yield* TestClock.adjust(50);
            yield* same(f.requests(), [
                [undefined, undefined],
                [undefined, 4],
            ]);
            yield* same(read.pollUnsafe(), undefined);
            yield* TestClock.adjust(500);
            yield* Fiber.join(catalog);
            yield* same(yield* Fiber.join(read), f.expected(4));
        })
);

it.effect("releasing the last reader cancels just the independent window", () =>
    Effect.gen(function* () {
        const f = yield* fixture({ latency: delayCatalog, canLoadWindowIndependently: () => true });
        const catalog = yield* startCatalog(f);
        const lease = yield* Scope.make();
        yield* f.replica.demand(top(4)).pipe(Scope.provide(lease));
        const read = yield* Effect.forkScoped(f.replica.syncSubset(top(4)));
        yield* TestClock.adjust(10);
        yield* same(f.requests(), [
            [undefined, undefined],
            [undefined, 4],
        ]);
        yield* Scope.close(lease, Exit.void);
        yield* TestClock.adjust(100);
        yield* Fiber.join(read);
        yield* same(yield* f.replica.confirmed.loadSubset("Item"), []);
        yield* same(catalog.pollUnsafe(), undefined);
        yield* TestClock.adjust(500);
        yield* Fiber.join(catalog);
        yield* same(yield* f.read(4), f.expected(4));
    })
);

for (const approved of [undefined, false])
    it.effect(`a window waits for the catalog without approval (${approved})`, () =>
        Effect.gen(function* () {
            const f = yield* fixture({
                latency: delayCatalog,
                headroom: 3,
                canLoadWindowIndependently:
                    approved === undefined ? undefined : ({ query }) => query!.limit! <= 5,
            });
            const catalog = yield* startCatalog(f);
            const read = yield* Effect.forkScoped(f.read(4));
            yield* TestClock.adjust(100);
            yield* same(read.pollUnsafe(), undefined);
            yield* TestClock.adjust(500);
            yield* Fiber.join(catalog);
            yield* same(yield* Fiber.join(read), f.expected(4));
            yield* same(f.requests(), [[undefined, undefined]]);
        })
    );

it.effect("a smaller window shares an in-flight page without waiting for the catalog", () =>
    Effect.gen(function* () {
        const f = yield* fixture({ latency: delayCatalog, canLoadWindowIndependently: () => true });
        const catalog = yield* startCatalog(f);
        const page = yield* Effect.forkScoped(f.read(8));
        yield* TestClock.adjust(10);
        const narrow = yield* Effect.forkScoped(f.read(4));
        yield* TestClock.adjust(80);
        if (!narrow.pollUnsafe()) return yield* Effect.fail(new Error("Smaller window stalled"));
        yield* same(yield* Fiber.join(narrow), f.expected(4));
        yield* same(yield* Fiber.join(page), f.expected(8));
        yield* same(catalog.pollUnsafe(), undefined);
        yield* same(f.requests(), [
            [undefined, undefined],
            [undefined, 8],
        ]);
    })
);
