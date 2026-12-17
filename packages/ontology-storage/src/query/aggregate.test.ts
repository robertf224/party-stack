import { it } from "@effect/vitest";
import { o } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import { Effect, Schema } from "effect";
import { Temporal } from "temporal-polyfill";
import { describe, expect, test } from "vite-plus/test";
import { reduceAggregate, timeBucketValue } from "./aggregate.js";
import { applyQuery } from "./evaluate.js";
import { executeQuery, type QueryExecutionOptions } from "./execute.js";
import type { AggregateQuery, AggregateResult, Query, Row } from "../model.js";
import type { OntologyIR, QueryDocument, Query as SpecQuery, TypeDef } from "@party-stack/ontology-spec";

const property = (name: string, type: TypeDef) => ({ name, displayName: name, type });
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
                property("id", o.string({})),
                property("status", o.string({})),
                property("owner", o.optional({ type: o.string({}) })),
                property("estimate", o.optional({ type: o.double({}) })),
                property("createdAt", o.timestamp({})),
            ],
        },
    ],
};
const at = (iso: string) => Temporal.Instant.from(iso);
const task = (
    id: string,
    status: string,
    estimate: number | undefined,
    createdAt: string,
    owner?: string
) => ({
    key: id,
    value: { id, status, estimate, createdAt: at(createdAt), ...(owner ? { owner } : {}) },
});
const tasks: Row<Record<string, unknown>>[] = [
    task("a", "open", 1, "2026-03-07T12:00:00Z", "ann"),
    task("b", "open", 3, "2026-03-08T03:30:00Z", "ann"),
    task("c", "open", undefined, "2026-03-08T16:00:00Z", "bo"),
    task("d", "done", 2, "2026-03-09T04:59:00Z"),
    task("e", "done", 10, "2026-03-09T05:00:00Z", "bo"),
];
const reader = (
    rows = tasks,
    extra: Partial<{
        aggregateSubset: (type: string, query: AggregateQuery) => Effect.Effect<AggregateResult, Error>;
    }> = {}
) => ({
    ir,
    loadSubset: (_type: string, scan: Query = {}) => Effect.succeed(applyQuery(rows, scan)),
    ...extra,
});
const run = (document: QueryDocument, options: Partial<QueryExecutionOptions<Error>> = {}) =>
    executeQuery(document, {
        reader: reader(),
        error: (failure) => new Error(failure.message),
        ...options,
    }).pipe(Effect.map((result) => result.value));
const groups = (query: Partial<SpecQuery>, cardinality: "one" | "many" = "many"): QueryDocument => ({
    select: [
        q.sub(
            "groups",
            {
                from: { source: { objectType: "Task" }, binding: "t" },
                groupBy: { binding: "g", keys: [{ name: "status", expression: q.field("t", "status") }] },
                select: [],
                ...query,
            },
            cardinality
        ),
    ],
});

describe("grouped query evaluation", () => {
    it.effect("groups rows by key and reduces each group, ignoring missing values", () =>
        Effect.gen(function* () {
            const value = yield* run(
                groups({
                    orderBy: [{ expression: q.count(), direction: "desc" }],
                    select: [
                        q.selectField("status", q.field("g", "status")),
                        q.selectField("count", q.count()),
                        q.selectField("estimated", q.count(q.field("t", "estimate"))),
                        q.selectField("owners", q.count(q.field("t", "owner"), { distinct: true })),
                        q.selectField("total", q.sum(q.field("t", "estimate"))),
                        q.selectField("mean", q.avg(q.field("t", "estimate"))),
                        q.selectField("least", q.min(q.field("t", "estimate"))),
                        q.selectField("latest", q.max(q.field("t", "createdAt"))),
                        q.selectField("median", q.percentile(q.field("t", "estimate"), 0.5)),
                    ],
                })
            );
            expect(value.groups).toEqual([
                {
                    status: "open",
                    count: 3,
                    estimated: 2,
                    owners: 2,
                    total: 4,
                    mean: 2,
                    least: 1,
                    latest: at("2026-03-08T16:00:00Z"),
                    median: 2,
                },
                {
                    status: "done",
                    count: 2,
                    estimated: 2,
                    owners: 1,
                    total: 12,
                    mean: 6,
                    least: 2,
                    latest: at("2026-03-09T05:00:00Z"),
                    median: 6,
                },
            ]);
        })
    );

    it.effect("aggregates without keys return one group, even over no rows", () =>
        Effect.gen(function* () {
            const query = {
                where: q.eq(q.field("t", "status"), q.input("status")),
                groupBy: { binding: "g", keys: [] },
                select: [
                    q.selectField("count", q.count()),
                    q.selectField("total", q.sum(q.field("t", "estimate"))),
                ],
            };
            const document: QueryDocument = {
                inputs: [{ name: "status", displayName: "status", type: o.string({}) }],
                ...groups(query, "one"),
            };
            expect((yield* run(document, { inputs: { status: "missing" } })).groups).toEqual({
                count: 0,
                total: undefined,
            });
            expect((yield* run(document, { inputs: { status: "done" } })).groups).toEqual({
                count: 2,
                total: 12,
            });
        })
    );

    it.effect("filters each aggregate's rows and computes over aggregates", () =>
        Effect.gen(function* () {
            const value = yield* run(
                groups(
                    {
                        groupBy: { binding: "g", keys: [] },
                        select: [
                            q.selectField(
                                "doneShare",
                                q.divide(
                                    q.count(undefined, {
                                        where: q.eq(q.field("t", "status"), q.literal("done")),
                                    }),
                                    q.count()
                                )
                            ),
                            q.selectField(
                                "openOwners",
                                q.count(q.field("t", "owner"), {
                                    distinct: true,
                                    where: q.eq(q.field("t", "status"), q.literal("open")),
                                })
                            ),
                        ],
                    },
                    "one"
                )
            );
            expect(value.groups).toEqual({ doneShare: 0.4, openOwners: 2 });
        })
    );

    it.effect("buckets by calendar days in a time zone and windows ordered groups", () =>
        Effect.gen(function* () {
            const value = yield* run(
                groups({
                    groupBy: {
                        binding: "g",
                        keys: [
                            {
                                name: "day",
                                expression: q.timeBucket(q.field("t", "createdAt"), {
                                    unit: "day",
                                    timeZone: q.literal("America/New_York"),
                                }),
                            },
                        ],
                    },
                    orderBy: [{ expression: q.field("g", "day") }],
                    page: { offset: 1, limit: 2 },
                    select: [q.selectField("day", q.field("g", "day")), q.selectField("count", q.count())],
                })
            );
            // New York switches to daylight time on 2026-03-08: that day starts at 05:00Z, the next at 04:00Z.
            expect(value.groups).toEqual([
                { day: at("2026-03-08T05:00:00Z"), count: 1 },
                { day: at("2026-03-09T04:00:00Z"), count: 2 },
            ]);
        })
    );

    it.effect("wraps approximate queries with their accuracy, and exact ones as plain rows", () =>
        Effect.gen(function* () {
            const value = yield* run(
                groups({ accuracy: "approximate", select: [q.selectField("count", q.count())] })
            );
            expect(value.groups).toEqual({
                rows: [{ count: 2 }, { count: 3 }],
                approximate: false,
                truncated: false,
            });
        })
    );

    it.effect("guards a pushed comparison only on the side a missing value would satisfy", () =>
        Effect.gen(function* () {
            const wheres: unknown[] = [];
            const native = reader(tasks, {
                aggregateSubset: (_type, query) =>
                    Effect.sync(() => {
                        wheres.push(query.where);
                        return { rows: [], approximate: false, truncated: false };
                    }),
            });
            const estimate = q.field("t", "estimate");
            for (const where of [
                q.gte(estimate, q.literal(2)),
                q.gt(estimate, q.literal(2)),
                q.lte(q.literal(2), estimate),
                q.lt(estimate, q.literal(2)),
                q.lte(estimate, q.literal(2)),
                q.gte(q.literal(2), estimate),
            ])
                yield* run(groups({ where, select: [q.selectField("count", q.count())] }), {
                    reader: native,
                });
            // Storage orders a missing value below every other, so it can satisfy only "less than".
            const guarded = (where: unknown) => JSON.stringify(where).includes('"kind":"ne"');
            expect(wheres.map(guarded)).toEqual([false, false, false, true, true, true]);
        })
    );

    it.effect("marks estimates and truncation on exact reads with a stable issue code", () =>
        Effect.gen(function* () {
            for (const approximate of [true, false]) {
                const result = yield* run(groups({ accuracy: "exact" }), {
                    reader: reader(tasks, {
                        aggregateSubset: () =>
                            Effect.succeed({ rows: [], approximate, truncated: !approximate }),
                    }),
                    error: (failure) => Object.assign(new Error(failure.message), failure),
                }).pipe(Effect.flip);
                expect(result).toMatchObject({
                    kind: "InvalidResponse",
                    issues: [{ code: "query.inexactAggregate" }],
                });
            }
        })
    );

    it.effect("pushes an exactly lowered query to the reader and maps its measures back", () =>
        Effect.gen(function* () {
            const requests: AggregateQuery[] = [];
            const native = reader(tasks, {
                aggregateSubset: (_type, query) =>
                    Effect.sync(() => {
                        requests.push(query);
                        return {
                            rows: [
                                { status: "open", m0: 3, m1: 2 },
                                { status: "done", m0: 2, m1: 1 },
                            ],
                            approximate: true,
                            truncated: false,
                        };
                    }),
            });
            const value = yield* run(
                groups({
                    where: q.ne(q.field("t", "status"), q.input("excluded")),
                    accuracy: "approximate",
                    orderBy: [{ expression: q.field("g", "status") }],
                    select: [
                        q.selectField("status", q.field("g", "status")),
                        q.selectField("count", q.count()),
                        q.selectField("owners", q.count(q.field("t", "owner"), { distinct: true })),
                    ],
                }),
                {
                    reader: native,
                    inputs: { excluded: "archived" },
                    inputDefinitions: [{ name: "excluded", displayName: "excluded", type: o.string({}) }],
                }
            );
            expect(value.groups).toEqual({
                rows: [
                    { status: "done", count: 2, owners: 1 },
                    { status: "open", count: 3, owners: 2 },
                ],
                approximate: true,
                truncated: false,
            });
            expect(requests).toHaveLength(1);
            expect(requests[0]!.keys).toEqual([{ name: "status", expression: q.field("row", "status") }]);
            expect(requests[0]!.measures.map((m) => m.expression.kind)).toEqual(["count", "count"]);
            expect(JSON.stringify(requests[0]!.where)).toContain("archived");
        })
    );

    it.effect("sends an aggregate repeated in select and orderBy as one measure", () =>
        Effect.gen(function* () {
            const requests: AggregateQuery[] = [];
            const native = reader(tasks, {
                aggregateSubset: (_type, query) =>
                    Effect.sync(() => {
                        requests.push(query);
                        return {
                            rows: [
                                { status: "open", m0: 3 },
                                { status: "done", m0: 2 },
                            ],
                            approximate: false,
                            truncated: false,
                        };
                    }),
            });
            const value = yield* run(
                groups({
                    orderBy: [{ expression: q.count(), direction: "asc" }],
                    select: [
                        q.selectField("status", q.field("g", "status")),
                        q.selectField("count", q.count()),
                    ],
                }),
                { reader: native }
            );
            expect(requests[0]!.measures).toEqual([{ name: "m0", expression: q.count() }]);
            expect(value.groups).toEqual([
                { status: "done", count: 2 },
                { status: "open", count: 3 },
            ]);
        })
    );

    it.effect("requires native aggregation in pushdown mode instead of reading every row", () =>
        Effect.gen(function* () {
            const error = yield* run(groups({ select: [q.selectField("count", q.count())] }), {
                aggregation: "pushdown",
            }).pipe(Effect.flip);
            expect(error.message).toBe("This source cannot aggregate this query.");
        })
    );
});

describe("aggregate reducers", () => {
    test("time buckets follow fixed origins and calendar boundaries", () => {
        expect(timeBucketValue(at("2026-03-08T06:47:12Z"), { unit: "minute", step: 15 })).toEqual(
            at("2026-03-08T06:45:00Z")
        );
        expect(
            timeBucketValue(at("2026-03-08T06:47:12Z"), {
                unit: "hour",
                step: 2,
                origin: at("2026-01-01T01:00:00Z"),
            })
        ).toEqual(at("2026-03-08T05:00:00Z"));
        expect(timeBucketValue(at("2026-03-11T12:00:00Z"), { unit: "week" })).toEqual(
            at("2026-03-09T00:00:00Z")
        );
        expect(timeBucketValue(at("2026-03-11T12:00:00Z"), { unit: "month", step: 3 })).toEqual(
            at("2026-01-01T00:00:00Z")
        );
        expect(timeBucketValue(Temporal.PlainDate.from("2026-03-11"), { unit: "year" })).toEqual(
            Temporal.PlainDate.from("2026-01-01")
        );
        expect(timeBucketValue(undefined, { unit: "day" })).toBeUndefined();
    });

    test("percentiles interpolate between the nearest ranks", () => {
        expect(reduceAggregate("percentile", [4, 1, 3, 2], { fraction: 0.5 })).toBe(2.5);
        expect(reduceAggregate("percentile", [4, 1, 3, 2], { fraction: 0.95 })).toBeCloseTo(3.85);
        expect(reduceAggregate("percentile", [7], { fraction: 0.95 })).toBe(7);
        expect(reduceAggregate("percentile", [null, undefined], { fraction: 0.5 })).toBeUndefined();
    });
});

const row = Schema.Struct({
    status: Schema.Literals(["open", "done", "blocked"]),
    estimate: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: -50, maximum: 50 }))),
});
it.effect.prop(
    "groups partition the rows: group totals add up to the ungrouped totals",
    [Schema.Array(row)],
    ([generated]) =>
        Effect.gen(function* () {
            const rows = generated.map((value, i) => ({
                key: String(i),
                value: { id: String(i), createdAt: at("2026-01-01T00:00:00Z"), ...value },
            }));
            const measures = [
                q.selectField("count", q.count()),
                q.selectField("total", q.sum(q.field("t", "estimate"))),
                q.selectField("least", q.min(q.field("t", "estimate"))),
                q.selectField("most", q.max(q.field("t", "estimate"))),
            ];
            const options = {
                reader: reader(rows),
                error: (failure: { message: string }) => new Error(failure.message),
            };
            const split = (yield* executeQuery(groups({ select: measures }), options)).value.groups as {
                count: number;
                total?: number;
                least?: number;
                most?: number;
            }[];
            const whole = (yield* executeQuery(
                groups({ groupBy: { binding: "g", keys: [] }, select: measures }, "one"),
                options
            )).value.groups as { count: number; total?: number; least?: number; most?: number };
            expect(split.reduce((n, g) => n + g.count, 0)).toBe(whole.count);
            const totals = split.flatMap((g) => (g.total === undefined ? [] : [g.total]));
            expect(totals.length ? totals.reduce((a, b) => a + b, 0) : undefined).toBe(whole.total);
            const leasts = split.flatMap((g) => (g.least === undefined ? [] : [g.least]));
            expect(leasts.length ? Math.min(...leasts) : undefined).toBe(whole.least);
            const mosts = split.flatMap((g) => (g.most === undefined ? [] : [g.most]));
            expect(mosts.length ? Math.max(...mosts) : undefined).toBe(whole.most);
        }),
    { arbitrary: { runs: 200 } }
);
