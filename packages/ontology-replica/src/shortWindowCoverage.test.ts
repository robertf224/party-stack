import { it } from "@effect/vitest";
import { objectExecutor, makeOntologyBackend, type SubsetWatchEvent } from "@party-stack/ontology-backend";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { Type, type OntologyIR } from "@party-stack/ontology-spec";
import { and, eq, evaluateQuery, field } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Deferred, Effect, Exit, Fiber, PubSub, Schema, Scope, Stream } from "effect";
import { expect } from "vitest";
import { makeReplica } from "./testing.js";
import type { CompiledSubset } from "@party-stack/ontology-backend/subset";
import type { Query } from "@party-stack/ontology-storage";

// Ordered, limited live queries (TanStack DB's) follow a window with reads of the rows
// tied with its last row and of the rows after it. A complete window that came back
// short already holds every match, so those reads must be answered locally.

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
                { name: "group", displayName: "Group", type: Type.string({}) },
                { name: "rank", displayName: "Rank", type: Type.integer({}) },
            ],
        },
    ],
};
type Item = { id: string; group: string; rank: number };
const byRank = [{ field: field("rank"), direction: "asc" as const }];

const fixture = (
    initial: readonly Item[],
    options?: {
        readonly delay?: Effect.Effect<void>;
        readonly watch?: boolean;
        readonly idleRetentionMs?: number;
    }
) =>
    Effect.gen(function* () {
        const truth = new Map(initial.map((item) => [item.id, item]));
        const fetches: Query[] = [];
        // Broadcast hints or exact changes to every open watch.
        const hints = yield* PubSub.unbounded<SubsetWatchEvent>();
        const backend = makeOntologyBackend({
            ir,
            name: "short-window",
            sourceId: "short-window",
            supportsIdempotency: false,
            applyAction: () => Effect.die("Unexpected action"),
            executeFunction: () => Effect.void,
            ...(options?.watch
                ? {
                      watch: () => PubSub.subscribe(hints).pipe(Effect.map(Stream.fromSubscription)),
                  }
                : {}),
            execute: objectExecutor((request) =>
                Effect.gen(function* () {
                    const subset = yield* compileObjectSubset(ir, request);
                    fetches.push(subset.query ?? {});
                    // Read before the latency, as a backend would.
                    const rows = evaluateQuery(
                        [...truth.values()].map((value) => ({ key: value.id, value })),
                        subset.query ?? {}
                    );
                    if (options?.delay) yield* options.delay;
                    return { complete: true, rows };
                })
            ),
        });
        const tables = yield* Memory.make();
        const replica = yield* makeReplica({
            namespace: "short-window",
            ir,
            tables,
            backend,
            execute: () => Effect.void,
            // Windows are loaded exactly, so each test decides whether one is full or short.
            windowHeadroom: 0,
            demand: { idleRetentionMs: options?.idleRetentionMs },
        });
        const read = (subset: CompiledSubset) =>
            Effect.gen(function* () {
                yield* replica.demand(subset);
                yield* replica.syncSubset(subset);
                return (yield* replica.loadSubset(subset.objectType, subset.query)).map((row) => row.value);
            });
        const expected = (query: Query) =>
            evaluateQuery(
                [...truth.values()].map((value) => ({ key: value.id, value })),
                query
            ).map((row) => row.value);
        const insert = (id: string, rank: number) =>
            Effect.gen(function* () {
                const value = { id, rank, group: "a" };
                truth.set(id, value);
                yield* PubSub.publish(hints, { changes: [{ kind: "put", key: id, value }] });
                yield* replica.statuses.pipe(
                    Stream.mapEffect(() => replica.get("Item", id)),
                    Stream.filter(Boolean),
                    Stream.runHead
                );
            });
        return {
            insert,
            truth,
            fetches,
            hints,
            replica,
            read,
            expected,
            covered: (s: CompiledSubset) => tables.read((tx) => replica.hasCoverage(tx, s)),
        };
    });

const items = (groups: string): Item[] =>
    [...groups].map((group, index) => ({ id: `i${index}`, group, rank: index % 3 }));
const window = (group: string, limit: number): CompiledSubset => ({
    objectType: "Item",
    query: { where: eq(field("group"), group), orderBy: byRank, limit },
});
const ties = (group: string, rank: number): CompiledSubset => ({
    objectType: "Item",
    query: { where: and(eq(field("group"), group), eq(field("rank"), rank)), orderBy: byRank },
});
const after = (group: string, item: Item, limit: number): CompiledSubset => ({
    objectType: "Item",
    query: {
        where: eq(field("group"), group),
        orderBy: byRank,
        limit,
        after: { values: [item.rank], key: item.id },
    },
});

it.effect("a short window answers its boundary and continuation reads without fetching", () =>
    Effect.scoped(
        Effect.gen(function* () {
            const { fetches, read, expected } = yield* fixture(items("aabab"));
            const first = yield* read(window("a", 10));
            expect(first).toEqual(expected(window("a", 10).query!));
            expect(fetches).toHaveLength(1);
            const last = first.at(-1) as Item;
            expect(yield* read(ties("a", last.rank))).toEqual(expected(ties("a", last.rank).query!));
            expect(yield* read(after("a", first[0] as Item, 10))).toEqual(
                expected(after("a", first[0] as Item, 10).query!)
            );
            expect(fetches).toHaveLength(1);
        })
    )
);

it.effect("a wider window over a watched short window is answered without fetching", () =>
    Effect.scoped(
        Effect.gen(function* () {
            // A live query widens its window when the first comes back short. The short window's
            // watch maintains its whole filter, so the wider one's own watch opening must not
            // invalidate that proof and fetch again.
            const { fetches, read, expected } = yield* fixture(items("aabab"), { watch: true });
            expect(yield* read(window("a", 5))).toEqual(expected(window("a", 5).query!));
            expect(fetches).toHaveLength(1);
            expect(yield* read(window("a", 10))).toEqual(expected(window("a", 10).query!));
            expect(fetches).toHaveLength(1);
        })
    )
);

it.effect("a match the short window's watch reports reaches the wider window", () =>
    Effect.scoped(
        Effect.gen(function* () {
            const { truth, fetches, hints, read, expected } = yield* fixture(items("aabab"), { watch: true });
            yield* read(window("a", 5));
            yield* read(window("a", 10));
            expect(fetches).toHaveLength(1);
            // A new row joins the filter: it enters the short window, whose watch reports it.
            truth.set("new", { id: "new", group: "a", rank: 0 });
            yield* PubSub.publish(hints, undefined);
            const wider = yield* read(window("a", 10));
            expect(wider).toEqual(expected(window("a", 10).query!));
            expect(wider).toContainEqual({ id: "new", group: "a", rank: 0 });
        })
    )
);

it.effect("a wider window over a watched full window fetches", () =>
    Effect.scoped(
        Effect.gen(function* () {
            const { fetches, read, expected } = yield* fixture(items("aaaaa"), { watch: true });
            yield* read(window("a", 3));
            expect(yield* read(window("a", 10))).toEqual(expected(window("a", 10).query!));
            // The rows past the full window came back short. The watch may not have reported yet a row
            // that moved out of them, so the wider window is read once more, whole.
            expect(fetches.map(({ after, limit }) => [after?.key, limit])).toEqual([
                [undefined, 3],
                ["i1", 7],
                [undefined, 10],
            ]);
            yield* read(window("a", 20));
            expect(fetches).toHaveLength(3);
        })
    )
);

it.effect("a full window still fetches the rows beyond it", () =>
    Effect.scoped(
        Effect.gen(function* () {
            const { fetches, read, expected } = yield* fixture(items("aaaaa"));
            const first = yield* read(window("a", 3));
            expect(fetches).toHaveLength(1);
            const continuation = after("a", first.at(-1) as Item, 3);
            expect(yield* read(continuation)).toEqual(expected(continuation.query!));
            expect(fetches.length).toBeGreaterThan(1);
        })
    )
);

it.effect("a short window after a cursor proves only the rows after it", () =>
    Effect.scoped(
        Effect.gen(function* () {
            const all = items("aaaa");
            const { read, expected } = yield* fixture(all);
            const pivot = expected(window("a", 10).query!)[1] as Item;
            yield* read(after("a", pivot, 10));
            expect(yield* read(window("a", 10))).toEqual(expected(window("a", 10).query!));
        })
    )
);

it.effect("a short window over the whole collection drops cached rows it no longer returns", () =>
    Effect.scoped(
        Effect.gen(function* () {
            const { truth, read, expected } = yield* fixture(items("ab"));
            yield* read({ objectType: "Item", query: { where: eq(field("id"), "i1") } });
            truth.delete("i1");
            const whole: CompiledSubset = { objectType: "Item", query: { orderBy: byRank, limit: 10 } };
            yield* read(whole);
            expect(yield* read({ objectType: "Item" })).toEqual(expected({}));
        })
    )
);

const Scenario = Schema.Struct({
    groups: Schema.String.check(Schema.isPattern(/^[abc]{0,12}$/)),
    group: Schema.Literals(["a", "b", "c"]),
    limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 })),
    /** Open the window after this row instead of at the start. */
    startAfter: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 11 }))),
    followUps: Schema.Array(
        Schema.Struct({
            kind: Schema.Literals(["ties", "after", "narrower", "window"]),
            at: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 11 })),
            limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 })),
        })
    ).check(Schema.isMaxLength(6)),
});
const followUp = (
    scenario: typeof Scenario.Type,
    shown: readonly Item[],
    step: (typeof Scenario.Type)["followUps"][number]
): CompiledSubset => {
    const pivot = shown[step.at % Math.max(1, shown.length)];
    if (step.kind === "ties" || !pivot) return ties(scenario.group, pivot?.rank ?? step.at % 3);
    if (step.kind === "window") return window(scenario.group, step.limit);
    if (step.kind === "after") return after(scenario.group, pivot, step.limit);
    return {
        objectType: "Item",
        query: { where: and(eq(field("group"), scenario.group), eq(field("id"), pivot.id)) },
    };
};

it.effect.prop(
    "follow-up reads of a window agree with the backend and fetch only beyond a full window",
    [Scenario],
    ([scenario]) =>
        Effect.scoped(
            Effect.gen(function* () {
                const all = items(scenario.groups);
                const { fetches, read, expected } = yield* fixture(all);
                const start = scenario.startAfter === undefined ? undefined : all[scenario.startAfter];
                const first = start
                    ? after(scenario.group, start, scenario.limit)
                    : window(scenario.group, scenario.limit);
                const shown = (yield* read(first)) as Item[];
                const failures: string[] = [];
                if (JSON.stringify(shown) !== JSON.stringify(expected(first.query!)))
                    failures.push("window differs from the backend");
                const matches = expected({ where: first.query!.where }).length;
                for (const step of scenario.followUps) {
                    const subset = followUp(scenario, shown, step);
                    const before = fetches.length;
                    const rows = yield* read(subset);
                    if (JSON.stringify(rows) !== JSON.stringify(expected(subset.query!)))
                        failures.push(`${step.kind} read differs from the backend`);
                    if (!start && matches < scenario.limit && fetches.length !== before)
                        failures.push(`${step.kind} read fetched although the window held every match`);
                }
                // A typed failure keeps the violated invariant in the shrunk report.
                if (failures.length) return yield* Effect.fail(new Error(failures.join("; ")));
                return true;
            })
        ),
    { arbitrary: { runs: 200, seed: "short-window-coverage-v1" }, timeout: 120_000 }
);

// Progress: follow-up reads complete while the backend keeps changing and every proof
// keeps being marked due for revalidation, with fetches that take real time.
it.live.prop(
    "follow-up reads complete while edits and revalidations keep arriving",
    [Scenario],
    ([scenario]) =>
        Effect.scoped(
            Effect.gen(function* () {
                const { truth, replica, read } = yield* fixture(items(scenario.groups), {
                    delay: Effect.sleep("3 millis"),
                });
                const first = window(scenario.group, scenario.limit);
                const shown = (yield* read(first)) as Item[];
                const stop = yield* Deferred.make<void>();
                let edit = 0;
                const interference = yield* Effect.forkScoped(
                    Effect.gen(function* () {
                        while (!(yield* Deferred.isDone(stop))) {
                            const id = `i${edit++ % Math.max(1, truth.size)}`;
                            const item = truth.get(id);
                            if (item) truth.set(id, { ...item, group: item.group === "a" ? "b" : "a" });
                            yield* replica.markDemandedStale;
                            yield* Effect.sleep("2 millis");
                        }
                    })
                );
                for (const step of scenario.followUps) {
                    const done = yield* read(followUp(scenario, shown, step)).pipe(
                        Effect.timeoutOption("3 seconds")
                    );
                    if (done._tag === "None")
                        return yield* Effect.fail(new Error(`${step.kind} read never completed`));
                }
                yield* Deferred.succeed(stop, undefined);
                yield* Fiber.join(interference);
                return true;
            })
        ),
    { arbitrary: { runs: 25, seed: "short-window-progress-v1" }, timeout: 120_000 }
);

it.effect("closing a watched short page retires its whole-filter proof before a new fetch", () =>
    Effect.gen(function* () {
        const { truth, fetches, read, expected, covered } = yield* fixture(items("ab"), {
            watch: true,
            idleRetentionMs: 0,
        });
        const page = window("a", 5);
        expect(yield* Effect.scoped(read(page))).toEqual(expected(page.query!));
        expect(yield* covered(page)).toBe(false);
        expect(yield* covered({ objectType: "Item", query: { where: page.query!.where } })).toBe(false);
        truth.set("new", { id: "new", rank: 1, group: "a" });
        expect(yield* read(page)).toEqual(expected(page.query!));
        expect(fetches).toHaveLength(2);
    })
);

for (const keep of [window("a", 10), { objectType: "Item", query: { where: eq(field("group"), "a") } }]) {
    it.effect(
        "a surviving " +
            (keep.query?.limit ? "window" : "filter") +
            " maintains the shared proof until its own release",
        () =>
            Effect.gen(function* () {
                const { truth, fetches, read, expected, replica, covered } = yield* fixture(items("ab"), {
                    watch: true,
                    idleRetentionMs: 0,
                });
                const page = window("a", 5);
                const a = yield* Scope.fork(yield* Effect.scope);
                const b = yield* Scope.fork(yield* Effect.scope);
                yield* Scope.provide(read(page), a);
                yield* Scope.provide(read(keep), b);
                yield* replica.statuses.pipe(
                    Stream.filter((status) => status.demands.filter((d) => d.watchers > 0).length === 2),
                    Stream.runHead
                );
                const filter = { objectType: "Item", query: { where: page.query!.where } };
                yield* Scope.close(a, Exit.void);
                expect(yield* covered(filter)).toBe(true);
                const next = window("a", 20);
                expect(yield* Scope.provide(read(next), b)).toEqual(expected(next.query!));
                expect(fetches).toHaveLength(1);
                yield* Scope.close(b, Exit.void);
                expect(yield* covered(filter)).toBe(false);
                truth.set("new", { id: "new", rank: 1, group: "a" });
                expect(yield* read(page)).toEqual(expected(page.query!));
                expect(fetches).toHaveLength(2);
            })
    );
}

it.effect("a full page cannot keep a larger reader's proof of the whole filter alive", () =>
    Effect.gen(function* () {
        const { truth, read, expected, replica, covered } = yield* fixture(items("aa"), {
            watch: true,
            idleRetentionMs: 0,
        });
        const larger = yield* Scope.fork(yield* Effect.scope);
        const page = window("a", 5);
        yield* Scope.provide(read(page), larger);
        yield* read(window("a", 1));
        yield* replica.statuses.pipe(
            Stream.filter((status) => status.demands.filter((d) => d.watchers > 0).length === 2),
            Stream.runHead
        );
        yield* Scope.close(larger, Exit.void);
        expect(yield* covered({ objectType: "Item", query: { where: page.query!.where } })).toBe(false);
        // Outside the remaining watch. There is no push notification.
        truth.set("new", { id: "new", group: "a", rank: 99 });
        expect(yield* read(page)).toEqual(expected(page.query!));
    })
);

it.effect("an exact insert that fills a short page ends its proof of the unseen tail", () =>
    Effect.gen(function* () {
        const { truth, fetches, read, expected, insert } = yield* fixture(items("a"), {
            watch: true,
        });
        const page = window("a", 2);
        expect(yield* read(page)).toEqual(expected(page.query!));
        yield* insert("second", 1);
        expect(fetches).toHaveLength(1);
        // A new key after the last watched row need never send a delta.
        truth.set("third", { id: "third", group: "a", rank: 2 });
        const wide = window("a", 5);
        expect(yield* read(wide)).toEqual(expected(wide.query!));
    })
);

// Signaling the same insert to every reader models overlapping physical watches.
for (const close of ["narrow", "wide"] as const) {
    it.effect("the last covering window can fill after the " + close + " one leaves", () =>
        Effect.gen(function* () {
            const { truth, fetches, read, expected, replica, insert, covered } = yield* fixture(items("a"), {
                watch: true,
                idleRetentionMs: 0,
            });
            const narrow = window("a", 2);
            const wide = window("a", 3);
            const filter = { objectType: "Item", query: { where: narrow.query!.where } };
            const a = yield* Scope.fork(yield* Effect.scope);
            const b = yield* Scope.fork(yield* Effect.scope);
            yield* Scope.provide(read(narrow), a);
            yield* Scope.provide(read(wide), b);
            yield* replica.statuses.pipe(
                Stream.filter((s) => s.demands.filter((d) => d.watchers > 0).length === 2),
                Stream.runHead
            );
            yield* insert("second", 1);
            expect(yield* covered(filter)).toBe(true);
            yield* Scope.close(close === "narrow" ? a : b, Exit.void);
            if (close === "narrow") {
                expect(yield* covered(filter)).toBe(true);
                yield* insert("third", 2);
            }
            expect(yield* covered(filter)).toBe(false);
            expect(yield* covered(close === "narrow" ? wide : narrow)).toBe(true);
            expect(fetches).toHaveLength(1);
            truth.set("fourth", { id: "fourth", group: "a", rank: 3 });
            const all = window("a", 5);
            expect(yield* read(all)).toEqual(expected(all.query!));
        })
    );
}

it.effect("a page opened after exact additions to a larger subscription cannot extend its scope", () =>
    Effect.gen(function* () {
        const { truth, fetches, read, expected, insert, replica, covered } = yield* fixture(items("a"), {
            watch: true,
            idleRetentionMs: 0,
        });
        const larger = yield* Scope.fork(yield* Effect.scope);
        const narrow = window("a", 2);
        const filter = { objectType: "Item", query: { where: narrow.query!.where } };
        yield* Scope.provide(read(filter), larger);
        yield* insert("second", 1);
        expect(yield* read(narrow)).toEqual(expected(narrow.query!));
        yield* replica.statuses.pipe(
            Stream.filter((s) => s.demands.filter((d) => d.watchers > 0).length === 2),
            Stream.runHead
        );
        yield* Scope.close(larger, Exit.void);
        expect(yield* covered(filter)).toBe(false);
        expect(fetches).toHaveLength(1);
        truth.set("third", { id: "third", group: "a", rank: 2 });
        const wide = window("a", 5);
        expect(yield* read(wide)).toEqual(expected(wide.query!));
    })
);
