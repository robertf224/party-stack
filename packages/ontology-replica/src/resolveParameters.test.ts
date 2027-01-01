import { it } from "@effect/vitest";
import { objectExecutor, makeOntologyBackend } from "@party-stack/ontology-backend";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { Type, Expression, type OntologyIR } from "@party-stack/ontology-spec";
import { eq, evaluateQuery, field } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { makeNetworkConnectivity } from "@party-stack/runtime";
import { Effect, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import { replicaController } from "./internal.js";
import { makeReplica } from "./service.js";
import type { CompiledSubset } from "@party-stack/ontology-backend/subset";

// An edit form: the object, then one parameter per property, each defaulting to its value.
const fields = Array.from({ length: 12 }, (_, index) => `field${index}`);
const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Task",
            displayName: "Task",
            pluralDisplayName: "Tasks",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "Id", type: Type.string({}) },
                { name: "group", displayName: "Group", type: Type.string({}) },
                ...fields.map((name) => ({ name, displayName: name, type: Type.string({}) })),
            ],
        },
    ],
    actionTypes: [
        {
            name: "editTask",
            displayName: "Edit task",

            parameters: [
                { name: "task", displayName: "Task", type: Type.objectReference({ objectType: "Task" }) },
                ...fields.map((name) => ({
                    name,
                    displayName: name,
                    type: Type.string({}),
                    defaultValue: Expression.getAt({
                        source: Expression.lookup({
                            reference: Expression.inputReference({ name: "task" }),
                        }),
                        path: [name],
                    }),
                })),
            ],
        },
    ],
};
const task = (id: string, group: string, revision = 0) => ({
    id,
    group,
    ...Object.fromEntries(fields.map((name) => [name, `${id} ${name} v${revision}`])),
});
const tasks = { from: { source: { objectType: "Task" }, binding: "task" } };
const maxCoverageAgeMs = 60_000;

const fixture = Effect.fnUntraced(function* (settings: {
    readonly watch: boolean;
    readonly maxStaleAgeMs?: number;
}) {
    const rows = new Map(["one", "two", "three"].map((id) => [id, task(id, id === "three" ? "b" : "a")]));
    const loads: CompiledSubset[] = [];
    let watches = 0;
    const replica = yield* makeReplica({
        ir,
        namespace: "resolve",
        tables: yield* Memory.make(),
        network: yield* makeNetworkConnectivity(true),
        demand: {
            refresh: { maxCoverageAgeMs, pollIntervalMs: false, maxStaleAgeMs: settings.maxStaleAgeMs },
        },
        backend: makeOntologyBackend({
            ir,
            name: "fixture",
            sourceId: "fixture",
            supportsIdempotency: false,
            executeFunction: () => Effect.die("No function"),
            applyAction: () => Effect.die("Resolving defaults cannot submit"),
            execute: objectExecutor((request) =>
                Effect.map(compileObjectSubset(ir, request), (subset) => {
                    loads.push(subset);
                    return {
                        complete: true,
                        rows: evaluateQuery(
                            [...rows.values()].map((value) => ({ key: value.id, value })),
                            subset.query ?? {}
                        ),
                    };
                })
            ),
            ...(settings.watch
                ? {
                      watch: () =>
                          Effect.sync(() => {
                              watches++;
                              return Stream.never;
                          }),
                  }
                : {}),
        }),
    });
    const resolve = (id: string) => replica.actions.resolveParameters("editTask", { task: id });
    const demands = Effect.map(replica.status.get, (status) => status.demands.length);
    return { replica, rows, loads, resolve, demands, watches: () => watches };
});
const resolved = (id: string, group: string, revision = 0) => {
    const { id: _id, group: _group, ...defaults } = task(id, group, revision);
    return { task: id, ...defaults };
};

it.effect("an edit form over an object a workspace already holds reads it once and acquires nothing", () =>
    Effect.gen(function* () {
        const f = yield* fixture({ watch: true });
        // The workspace: every task, kept current by its watch.
        yield* f.replica.demand.acquire(tasks);
        expect(f.loads).toHaveLength(1);
        const reads = yield* Effect.sync(() => {
            const engine = replicaController(f.replica);
            let count = 0;
            const readCovered = engine.readCovered;
            (engine as { readCovered: typeof readCovered }).readCovered = (subset) => {
                count++;
                return readCovered(subset);
            };
            return () => count;
        });
        expect(yield* f.resolve("two")).toEqual(resolved("two", "a"));
        // Twelve defaults over one object: one read, no load, no subscription, no demand.
        expect(reads()).toBe(1);
        expect(f.loads).toHaveLength(1);
        expect(f.watches()).toBe(1);
        expect(yield* f.demands).toBe(1);
        // Long after any age bound, the watch still proves the rows.
        yield* TestClock.adjust(maxCoverageAgeMs * 3);
        expect(yield* f.resolve("three")).toEqual(resolved("three", "b"));
        expect(f.loads).toHaveLength(1);
    })
);

it.effect("an object held through a filtered workspace is proven by the rows that workspace loaded", () =>
    Effect.gen(function* () {
        const f = yield* fixture({ watch: true });
        yield* f.replica.demand.acquire({
            ...tasks,
            where: {
                kind: "eq",
                value: {
                    left: {
                        kind: "getAt",
                        value: {
                            source: { kind: "localReference", value: { name: "task" } },
                            path: ["group"],
                        },
                    },
                    right: { kind: "literal", value: { value: "a" } },
                },
            },
        });
        expect(f.loads).toHaveLength(1);
        expect(yield* f.resolve("one")).toEqual(resolved("one", "a"));
        expect(f.loads).toHaveLength(1);
        // An object outside the filter is not covered: it loads, once.
        expect(yield* f.resolve("three")).toEqual(resolved("three", "b"));
        expect(f.loads).toHaveLength(2);
        expect(f.loads[1]?.query).toMatchObject({ where: eq(field("id"), "three"), limit: 1 });
    })
);

it.effect("an object the replica does not hold loads once, however many defaults read it", () =>
    Effect.gen(function* () {
        const f = yield* fixture({ watch: false });
        expect(yield* f.resolve("one")).toEqual(resolved("one", "a"));
        expect(f.loads).toHaveLength(1);
        expect(f.loads[0]?.query).toMatchObject({ where: eq(field("id"), "one"), limit: 1 });
        // The demand that loaded it ends with the resolution.
        yield* TestClock.adjust("10 seconds");
        expect(yield* f.demands).toBe(0);
        // An object that does not exist resolves no defaults, from one load.
        expect(yield* Effect.flip(f.resolve("missing"))).toMatchObject({ kind: "NotFound" });
        expect(f.loads).toHaveLength(2);
    })
);

it.effect("coverage past its age bound is not read as covered: the object takes a demand again", () =>
    Effect.gen(function* () {
        // Without a watch, coverage is proven by its age alone; without stale serving, a demand
        // past that age loads before it answers.
        const f = yield* fixture({ watch: false, maxStaleAgeMs: 0 });
        yield* Effect.scoped(f.replica.demand.acquire(tasks));
        expect(f.loads).toHaveLength(1);
        f.rows.set("one", task("one", "a", 1));
        yield* TestClock.adjust(maxCoverageAgeMs - 1_000);
        expect(yield* f.resolve("one")).toEqual(resolved("one", "a"));
        expect(f.loads).toHaveLength(1);
        yield* TestClock.adjust(2_000);
        expect(yield* f.resolve("one")).toEqual(resolved("one", "a", 1));
        expect(f.loads).toHaveLength(2);
        expect(f.loads[1]?.query).toMatchObject({ where: eq(field("id"), "one"), limit: 1 });
    })
);

it.effect("stale coverage is left to a demand, which serves it while it revalidates", () =>
    Effect.gen(function* () {
        const f = yield* fixture({ watch: false, maxStaleAgeMs: 10 * maxCoverageAgeMs });
        yield* Effect.scoped(f.replica.demand.acquire(tasks));
        f.rows.set("one", task("one", "a", 1));
        yield* TestClock.adjust(maxCoverageAgeMs + 1_000);
        // The covered read declines a stale proof; the demand serves the retained row at once
        // and reloads it behind the answer.
        expect(yield* replicaController(f.replica).readCovered({ objectType: "Task" })).toBeUndefined();
        expect(yield* f.resolve("one")).toEqual(resolved("one", "a"));
        yield* TestClock.adjust(0);
        yield* Effect.yieldNow;
        expect(f.loads.length).toBeGreaterThan(1);
        expect(yield* f.replica.confirmed.get("Task", "one")).toEqual(task("one", "a", 1));
    })
);
