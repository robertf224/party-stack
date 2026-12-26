import { Type } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import { Temporal } from "temporal-polyfill";
import { beforeEach, expect, test, vi } from "vite-plus/test";
import { aggregateFoundryObjects, FoundryAggregateUnsupported } from "./foundryAggregate.js";
import { createFoundryCodec } from "./foundryCodec.js";
import { structFields } from "./structFields.js";
import type { OntologyClient } from "@party-stack/foundry-client";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { AggregateSubset } from "@party-stack/ontology-spec/query/ir";

const mocks = vi.hoisted(() => ({ aggregate: vi.fn() }));
vi.mock("@osdk/foundry.ontologies", () => ({ OntologyObjectSets: { aggregate: mocks.aggregate } }));
const client = { baseUrl: "https://foundry.example/", ontologyRid: "ontology" } as OntologyClient;
const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Visit",
            displayName: "Visit",
            pluralDisplayName: "Visits",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "outcome", displayName: "Outcome", type: Type.optional({ type: Type.string({}) }) },
                { name: "sessionId", displayName: "Session", type: Type.string({}) },
                {
                    name: "durationMs",
                    displayName: "Duration",
                    type: Type.optional({ type: Type.double({}) }),
                },
                { name: "endTime", displayName: "End", type: Type.timestamp({}) },
                {
                    name: "details",
                    displayName: "Details",
                    type: Type.optional({
                        type: Type.struct({
                            fields: [
                                {
                                    name: "step",
                                    displayName: "Step",
                                    type: Type.optional({ type: Type.string({}) }),
                                },
                                {
                                    name: "lastSeen",
                                    displayName: "Last seen",
                                    type: Type.optional({ type: Type.timestamp({}) }),
                                },
                                {
                                    name: "activeMs",
                                    displayName: "Active",
                                    type: Type.optional({ type: Type.integer({}) }),
                                },
                            ],
                        }),
                    }),
                },
            ],
        },
    ],
};
const codec = createFoundryCodec(ir);
const options = {
    client,
    ir,
    definition: ir.objectTypes[0]!,
    decodeValue: codec.decodeValue,
};
const row = (...path: string[]) => q.field("row", ...path);
const subset = (parts: Partial<AggregateSubset>): AggregateSubset => ({
    from: { source: { objectType: "Visit" }, binding: "row" },
    keys: [],
    measures: [],
    accuracy: "exact",
    ...parts,
});
beforeEach(() => {
    mocks.aggregate.mockReset();
});

test("groups by exact values and UTC days, fanning filtered measures into their own request", async () => {
    mocks.aggregate.mockImplementation(async (_client, _ontology, body: { objectSet: { type: string } }) => ({
        accuracy: "ACCURATE",
        data:
            body.objectSet.type === "filter"
                ? [
                      {
                          group: { outcome: "committed", endTime: "2026-03-08T00:00:00Z" },
                          metrics: [{ name: "m1", value: 3 }],
                      },
                  ]
                : [
                      {
                          group: { outcome: "committed", endTime: "2026-03-08T00:00:00Z" },
                          metrics: [
                              { name: "m0", value: 4 },
                              { name: "m2", value: 120.5 },
                              { name: "m3", value: 1772928000000 },
                          ],
                      },
                      {
                          group: { outcome: null, endTime: "2026-03-08T00:00:00Z" },
                          metrics: [
                              { name: "m0", value: 1 },
                              { name: "m3", value: "2026-03-08T01:00:00Z" },
                          ],
                      },
                  ],
    }));
    const result = await aggregateFoundryObjects(
        options,
        subset({
            keys: [
                { name: "outcome", expression: row("outcome") },
                { name: "day", expression: q.timeBucket(row("endTime"), { unit: "day" }) },
            ],
            measures: [
                { name: "m0", expression: q.count() },
                {
                    name: "m1",
                    expression: q.count(undefined, { where: q.gt(row("durationMs"), q.literal(100)) }),
                },
                { name: "m2", expression: q.avg(row("durationMs")) },
                { name: "m3", expression: q.max(row("endTime")) },
            ],
        })
    );
    expect(mocks.aggregate).toHaveBeenCalledTimes(2);
    const [base, filtered] = mocks.aggregate.mock.calls.map((call) => call[2]);
    expect(base).toMatchObject({
        groupBy: [
            { type: "exact", field: "outcome", includeNullValues: true },
            { type: "duration", field: "endTime", unit: "DAYS", value: 1 },
        ],
        accuracy: "REQUIRE_ACCURATE",
    });
    // Each request aggregates an object set: the base type, filtered for a filtered measure.
    expect(base.objectSet).toEqual({ type: "base", objectType: base.objectSet.objectType });
    expect(filtered.aggregation).toEqual([{ type: "count", name: "m1" }]);
    expect(filtered.objectSet).toMatchObject({
        type: "filter",
        objectSet: { type: "base" },
        where: { type: "gt", field: "durationMs", value: 100 },
    });
    const day = Temporal.Instant.from("2026-03-08T00:00:00Z");
    expect(result).toEqual({
        rows: [
            {
                outcome: "committed",
                day,
                m0: 4,
                m1: 3,
                m2: 120.5,
                m3: Temporal.Instant.fromEpochMilliseconds(1772928000000),
            },
            {
                outcome: undefined,
                day,
                m0: 1,
                m1: 0,
                m2: undefined,
                m3: Temporal.Instant.from("2026-03-08T01:00:00Z"),
            },
        ],
        approximate: false,
        truncated: false,
    });
});

test("buckets local days as ranges over the filter's bounds and maps them back", async () => {
    mocks.aggregate.mockResolvedValue({
        accuracy: "ACCURATE",
        data: [
            {
                group: { endTime: { startValue: "2026-03-08T05:00:00Z", endValue: "2026-03-09T04:00:00Z" } },
                metrics: [{ name: "m0", value: 2 }],
            },
        ],
    });
    const result = await aggregateFoundryObjects(
        options,
        subset({
            where: q.and(
                q.gte(row("endTime"), q.literal(Temporal.Instant.from("2026-03-07T12:00:00Z"))),
                q.lt(row("endTime"), q.literal(Temporal.Instant.from("2026-03-09T12:00:00Z")))
            ),
            keys: [
                {
                    name: "day",
                    expression: q.timeBucket(row("endTime"), {
                        unit: "day",
                        timeZone: q.literal("America/New_York"),
                    }),
                },
            ],
            measures: [{ name: "m0", expression: q.count() }],
        })
    );
    const body = mocks.aggregate.mock.calls[0]![2];
    // New York's daylight time starts on 2026-03-08, so that day is 23 hours long.
    expect(body.groupBy[0].ranges).toEqual([
        { startValue: "2026-03-07T05:00:00Z", endValue: "2026-03-08T05:00:00Z" },
        { startValue: "2026-03-08T05:00:00Z", endValue: "2026-03-09T04:00:00Z" },
        { startValue: "2026-03-09T04:00:00Z", endValue: "2026-03-10T04:00:00Z" },
    ]);
    expect(result.rows).toEqual([{ day: Temporal.Instant.from("2026-03-08T05:00:00Z"), m0: 2 }]);
});

test("reports estimates and excluded groups, and estimates distinct counts when Foundry rejects exact ones", async () => {
    mocks.aggregate
        .mockRejectedValueOnce(Object.assign(new Error("rejected"), { errorName: "InvalidAggregationRange" }))
        .mockResolvedValueOnce({
            accuracy: "APPROXIMATE",
            excludedItems: 3,
            data: [
                {
                    group: {},
                    metrics: [
                        { name: "m0", value: 7 },
                        { name: "m1", value: 812 },
                    ],
                },
            ],
        });
    const result = await aggregateFoundryObjects(
        options,
        subset({
            accuracy: "approximate",
            measures: [
                { name: "m0", expression: q.count(row("sessionId"), { distinct: true }) },
                { name: "m1", expression: q.percentile(row("durationMs"), 0.95) },
            ],
        })
    );
    expect(mocks.aggregate.mock.calls[1]![2].aggregation).toEqual([
        { type: "approximateDistinct", field: "sessionId", name: "m0" },
        { type: "approximatePercentile", field: "durationMs", name: "m1", approximatePercentile: 95 },
        { type: "count", name: "__groups" },
    ]);
    expect(result).toEqual({ rows: [{ m0: 7, m1: 812 }], approximate: true, truncated: true });
});

test("refuses what it cannot answer exactly instead of approximating", async () => {
    await expect(
        aggregateFoundryObjects(
            options,
            subset({ measures: [{ name: "p", expression: q.percentile(row("durationMs"), 0.5) }] })
        )
    ).rejects.toBeInstanceOf(FoundryAggregateUnsupported);
    await expect(
        aggregateFoundryObjects(
            options,
            subset({
                keys: [
                    {
                        name: "day",
                        expression: q.timeBucket(row("endTime"), {
                            unit: "day",
                            timeZone: q.literal("Asia/Tokyo"),
                        }),
                    },
                ],
            })
        )
    ).rejects.toThrow("Local calendar buckets need the query to bound their property on both sides.");
    await expect(
        aggregateFoundryObjects(options, subset({ where: q.like(row("outcome"), q.literal("%mit%")) }))
    ).rejects.toThrow("Foundry cannot filter these rows exactly for an aggregate.");
    expect(mocks.aggregate).not.toHaveBeenCalled();
});

test("leaves out the empty buckets Foundry's interval groupings return", async () => {
    const week = { name: "week", expression: q.timeBucket(row("endTime"), { unit: "week" }) };
    // The query's own row count tells real groups from empty buckets: no extra metric.
    mocks.aggregate.mockResolvedValue({
        accuracy: "ACCURATE",
        data: [
            { group: { endTime: "2026-11-09T00:00:00Z" }, metrics: [{ name: "m0", value: 3 }] },
            { group: { endTime: "2026-11-02T00:00:00Z" }, metrics: [{ name: "m0", value: 0 }] },
        ],
    });
    const counted = await aggregateFoundryObjects(
        options,
        subset({ keys: [week], measures: [{ name: "m0", expression: q.count() }] })
    );
    expect(counted.rows).toEqual([{ week: Temporal.Instant.from("2026-11-09T00:00:00Z"), m0: 3 }]);
    expect(mocks.aggregate.mock.calls[0]![2].aggregation).toEqual([{ type: "count", name: "m0" }]);
    // Without one, the request adds a row count of its own.
    mocks.aggregate.mockReset().mockResolvedValue({
        accuracy: "ACCURATE",
        data: [
            {
                group: { endTime: "2026-11-09T00:00:00Z" },
                metrics: [
                    { name: "m0", value: 12 },
                    { name: "__groups", value: 3 },
                ],
            },
            {
                group: { endTime: "2026-11-02T00:00:00Z" },
                metrics: [
                    { name: "m0", value: null },
                    { name: "__groups", value: 0 },
                ],
            },
        ],
    });
    const summed = await aggregateFoundryObjects(
        options,
        subset({ keys: [week], measures: [{ name: "m0", expression: q.sum(row("durationMs")) }] })
    );
    expect(summed.rows).toEqual([{ week: Temporal.Instant.from("2026-11-09T00:00:00Z"), m0: 12 }]);
    expect(mocks.aggregate.mock.calls[0]![2].aggregation).toEqual([
        { type: "sum", field: "durationMs", name: "m0" },
        { type: "count", name: "__groups" },
    ]);
});

test("groups by, filters on and measures struct fields with Foundry's struct-field identifier", async () => {
    const field = (name: string) => ({
        propertyIdentifier: { type: "structField", propertyApiName: "details", structFieldApiName: name },
    });
    mocks.aggregate.mockResolvedValue({
        accuracy: "ACCURATE",
        data: [
            {
                // Foundry names a struct field's group by its path.
                group: { "details.step": "intro", "details.lastSeen": "2026-03-08T00:00:00Z" },
                metrics: [
                    { name: "count", value: 2 },
                    { name: "sessions", value: 2 },
                    { name: "active", value: 1500 },
                    // A timestamp metric on a struct field comes back as epoch milliseconds.
                    { name: "latest", value: 1772935200000 },
                ],
            },
        ],
    });
    // `step` is a string Foundry indexes Selectable.
    const structs = structFields(ir, ir.objectTypes[0]!, new Set(["details.step"]));
    const result = await aggregateFoundryObjects(
        { ...options, structFields: structs },
        subset({
            where: q.and(
                q.eq(row("details", "step"), q.literal("intro")),
                q.gte(row("details", "activeMs"), q.literal(1000))
            ),
            keys: [
                { name: "step", expression: row("details", "step") },
                { name: "day", expression: q.timeBucket(row("details", "lastSeen"), { unit: "day" }) },
            ],
            measures: [
                { name: "count", expression: q.count() },
                { name: "sessions", expression: q.count(row("sessionId"), { distinct: true }) },
                { name: "active", expression: q.avg(row("details", "activeMs")) },
                { name: "latest", expression: q.max(row("details", "lastSeen")) },
            ],
        })
    );
    expect(mocks.aggregate).toHaveBeenCalledTimes(1);
    const body = mocks.aggregate.mock.calls[0]![2];
    expect(body).toMatchObject({
        groupBy: [
            { type: "exact", ...field("step"), includeNullValues: true },
            { type: "duration", ...field("lastSeen"), unit: "DAYS", value: 1 },
        ],
        aggregation: expect.arrayContaining([
            { type: "avg", ...field("activeMs"), name: "active" },
            { type: "max", ...field("lastSeen"), name: "latest" },
        ]),
    });
    expect(JSON.stringify(body.objectSet)).toContain(
        JSON.stringify({ type: "eq", ...field("step"), value: "intro" })
    );
    expect(result.rows).toEqual([
        {
            step: "intro",
            day: Temporal.Instant.from("2026-03-08T00:00:00Z"),
            count: 2,
            sessions: 2,
            active: 1500,
            latest: Temporal.Instant.from("2026-03-08T02:00:00Z"),
        },
    ]);
    await expect(
        aggregateFoundryObjects(
            { ...options, structFields: structs },
            subset({ keys: [{ name: "x", expression: row("details", "step", "more") }] })
        )
    ).rejects.toThrow("Foundry aggregates groups by a property or a struct field only.");
});

test("refuses undeclared paths, and comparisons Foundry can't make exactly, before sending anything", async () => {
    const structs = structFields(ir, ir.objectTypes[0]!);
    // A struct field the IR doesn't declare, a path into a non-struct, and a missing property.
    for (const expression of [row("details", "missing"), row("sessionId", "length"), row("missing")])
        await expect(
            aggregateFoundryObjects(
                { ...options, structFields: structs },
                subset({ measures: [{ name: "m", expression: q.count(expression, { distinct: true }) }] })
            )
        ).rejects.toThrow("by a property or a struct field only");
    // Without the Selectable hint Foundry's eq on a string struct field matches nothing.
    await expect(
        aggregateFoundryObjects(
            { ...options, structFields: structs },
            subset({ where: q.eq(row("details", "step"), q.literal("intro")) })
        )
    ).rejects.toThrow("Foundry cannot filter these rows exactly for an aggregate.");
    // Without declared struct fields, every struct path is refused.
    await expect(
        aggregateFoundryObjects(
            options,
            subset({ keys: [{ name: "step", expression: row("details", "step") }] })
        )
    ).rejects.toThrow("by a property or a struct field only");
    expect(mocks.aggregate).not.toHaveBeenCalled();
});

test("groups by a string struct field without the Selectable hint, which Foundry groups by whole values", async () => {
    mocks.aggregate.mockResolvedValue({
        accuracy: "ACCURATE",
        data: [{ group: { "details.step": "intro-page" }, metrics: [{ name: "count", value: 3 }] }],
    });
    const result = await aggregateFoundryObjects(
        { ...options, structFields: structFields(ir, ir.objectTypes[0]!) },
        subset({
            keys: [{ name: "step", expression: row("details", "step") }],
            measures: [{ name: "count", expression: q.count() }],
        })
    );
    expect(result.rows).toEqual([{ step: "intro-page", count: 3 }]);
});
