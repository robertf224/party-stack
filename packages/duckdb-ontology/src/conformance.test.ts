import { DuckDBInstance } from "@duckdb/node-api";
import { it } from "@effect/vitest";
import { queryData, BackendError } from "@party-stack/ontology-backend";
import { Type } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { executeQuery } from "@party-stack/ontology-storage/query";
import { Effect, Schema } from "effect";
import { Temporal } from "temporal-polyfill";
import { expect } from "vite-plus/test";
import { nodeExecutor } from "./node.js";
import { makeDuckDbBackend } from "./index.js";
import type { OntologyIR, Query, QueryDocument } from "@party-stack/ontology-spec";

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Event",
            displayName: "Event",
            pluralDisplayName: "Events",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "kind", displayName: "Kind", type: Type.optional({ type: Type.string({}) }) },
                { name: "service", displayName: "Service", type: Type.string({}) },
                { name: "duration", displayName: "Duration", type: Type.optional({ type: Type.double({}) }) },
                { name: "at", displayName: "At", type: Type.timestamp({}) },
                { name: "day", displayName: "Day", type: Type.date({}) },
            ],
        },
    ],
};

const grouped = (name: string, query: Partial<Query>): QueryDocument => ({
    select: [
        q.sub(name, {
            from: { source: { objectType: "Event" }, binding: "e" },
            groupBy: { binding: "g", keys: [] },
            select: [],
            ...query,
        }),
    ],
});
const key = (name: string, expression: Parameters<typeof q.selectField>[1]) => ({ name, expression });
const e = (property: string) => q.field("e", property);
const g = (name: string) => q.selectField(name, q.field("g", name));
/** Each query exercises keys, buckets, filters or measures DuckDB must answer like the reference. */
const documents: QueryDocument[] = [
    // A backslash makes `_` literal: only "s_1", neither "s1" nor "s\\1".
    grouped("escapedLike", {
        where: q.like(e("service"), q.literal("s\\_%")),
        groupBy: { binding: "g", keys: [key("service", e("service"))] },
        select: [g("service"), q.selectField("count", q.count())],
    }),
    grouped("byKind", {
        groupBy: { binding: "g", keys: [key("kind", e("kind"))] },
        select: [
            g("kind"),
            q.selectField("count", q.count()),
            q.selectField("durations", q.count(e("duration"))),
            q.selectField("services", q.count(e("service"), { distinct: true })),
            q.selectField("total", q.sum(e("duration"))),
            q.selectField("mean", q.avg(e("duration"))),
            q.selectField("p90", q.percentile(e("duration"), 0.9)),
            q.selectField("first", q.min(e("at"))),
            q.selectField("last", q.max(e("at"))),
        ],
    }),
    grouped("byLocalDay", {
        where: q.and(q.gte(e("duration"), q.literal(0)), q.like(e("service"), q.literal("s%"))),
        groupBy: {
            binding: "g",
            keys: [
                key("service", e("service")),
                key("day", q.timeBucket(e("at"), { unit: "day", timeZone: q.literal("America/New_York") })),
            ],
        },
        orderBy: [{ expression: q.count(), direction: "desc" }],
        page: { limit: 3 },
        select: [g("service"), g("day"), q.selectField("count", q.count())],
    }),
    grouped("byHours", {
        groupBy: {
            binding: "g",
            keys: [
                key(
                    "window",
                    q.timeBucket(e("at"), {
                        unit: "hour",
                        step: 5,
                        origin: q.literal(Temporal.Instant.from("2026-01-01T03:00:00Z")),
                    })
                ),
            ],
        },
        select: [
            g("window"),
            q.selectField(
                "slowShare",
                q.divide(q.count(undefined, { where: q.gt(e("duration"), q.literal(500)) }), q.count())
            ),
        ],
    }),
    grouped("byWeekAndQuarter", {
        groupBy: {
            binding: "g",
            keys: [
                key("week", q.timeBucket(e("at"), { unit: "week", timeZone: q.literal("Europe/Berlin") })),
                key("quarter", q.timeBucket(e("day"), { unit: "month", step: 3 })),
                key("days", q.timeBucket(e("day"), { unit: "day", step: 3 })),
            ],
        },
        select: [g("week"), g("quarter"), g("days"), q.selectField("count", q.count())],
    }),
    grouped("overall", {
        where: q.inArray(e("kind"), q.literal(["a", "c"])),
        select: [
            q.selectField("count", q.count()),
            q.selectField("total", q.sum(e("duration"))),
            q.selectField(
                "median",
                q.percentile(e("duration"), 0.5, { where: q.ne(e("service"), q.literal("s1")) })
            ),
        ],
    }),
    {
        select: [
            q.sub("slowest", {
                from: { source: { objectType: "Event" }, binding: "e" },
                where: q.or(q.eq(e("kind"), q.literal(undefined)), q.lt(e("duration"), q.literal(200))),
                orderBy: [{ expression: e("duration"), direction: "desc" }],
                page: { limit: 4, offset: 1 },
                select: [q.selectField("id", e("id")), q.selectField("duration", e("duration"))],
            }),
        ],
    },
];

const start = Date.parse("2026-03-06T00:00:00Z");
const Row = Schema.Struct({
    kind: Schema.optional(Schema.Literals(["a", "b", "c"])),
    service: Schema.Literals(["s1", "s2", "t1", "s_1", "s\\1"]),
    duration: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: -50, maximum: 1000 }))),
    minutes: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 60 * 24 * 40 })),
});
/** Numbers compare to 9 significant digits: engines sum floating values in different orders. */
const normalize = (value: unknown): unknown => {
    if (typeof value === "number") return Number(value.toPrecision(9));
    if (Array.isArray(value)) return value.map(normalize);
    const prototype = value && typeof value === "object" ? Object.getPrototypeOf(value) : undefined;
    return prototype === null || prototype === Object.prototype
        ? Object.fromEntries(Object.entries(value as object).map(([k, v]) => [k, normalize(v)]))
        : value;
};

it.effect.prop(
    "DuckDB answers subsets and aggregates exactly as the reference evaluator",
    [Schema.Array(Row)],
    ([generated]) =>
        Effect.gen(function* () {
            const rows = generated.map((row, index) => {
                const at = Temporal.Instant.fromEpochMilliseconds(start + row.minutes * 60_000);
                return {
                    key: `e${index}`,
                    value: {
                        id: `e${index}`,
                        ...(row.kind ? { kind: row.kind } : {}),
                        service: row.service,
                        ...(row.duration === undefined ? {} : { duration: row.duration }),
                        at,
                        day: at.toZonedDateTimeISO("UTC").toPlainDate(),
                    },
                };
            });
            const connection = yield* Effect.promise(async () =>
                (await DuckDBInstance.create(":memory:")).connect()
            );
            yield* Effect.promise(async () => {
                await connection.run(
                    'CREATE TABLE events (id VARCHAR, kind VARCHAR, service VARCHAR, duration DOUBLE, "at" TIMESTAMPTZ, day DATE)'
                );
                for (const { value } of rows)
                    await connection.run(
                        "INSERT INTO events VALUES ($1, $2, $3, $4, CAST($5 AS TIMESTAMPTZ), CAST($6 AS DATE))",
                        [
                            value.id,
                            value.kind ?? null,
                            value.service,
                            value.duration ?? null,
                            value.at.toString(),
                            value.day.toString(),
                        ]
                    );
            });
            const duck = makeDuckDbBackend({
                ir,
                executor: nodeExecutor(connection),
                tables: { Event: { relation: "events" } },
            });
            const reference = {
                ir,
                loadSubset: (_type: string, scan = {}) => Effect.succeed(evaluateQuery(rows, scan)),
            };
            for (const document of documents) {
                const expected = (yield* executeQuery(document, {
                    reader: reference,
                    error: (f) => new BackendError({ operation: "query", retryable: false, ...f }),
                })).value;
                const actual = yield* queryData(duck, document);
                expect(normalize(actual)).toEqual(normalize(expected));
            }
            connection.closeSync();
        }),
    { arbitrary: { runs: 60 }, timeout: 60_000 }
);
