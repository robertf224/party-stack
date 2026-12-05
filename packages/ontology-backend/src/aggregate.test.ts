import { it } from "@effect/vitest";
import { o } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import { Effect } from "effect";
import { describe, expect } from "vite-plus/test";
import { makeOntologyBackend } from "./query.js";
import type { OntologyBackendService } from "./index.js";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";
import type { AggregateSubset } from "@party-stack/ontology-spec/query/ir";

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    queryFunctionTypes: [],
    objectTypes: [
        {
            name: "Facility",
            displayName: "Facility",
            pluralDisplayName: "Facilities",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: o.string({}) },
                { name: "region", displayName: "Region", type: o.string({}) },
                { name: "beds", displayName: "Beds", type: o.integer({}) },
            ],
        },
    ],
};
const rows = [
    { key: "a", value: { id: "a", region: "north", beds: 10 } },
    { key: "b", value: { id: "b", region: "north", beds: 30 } },
    { key: "c", value: { id: "c", region: "south", beds: 5 } },
];
const document: QueryDocument = {
    select: [
        q.sub("regions", {
            from: { source: { objectType: "Facility" }, binding: "f" },
            where: q.gt(q.field("f", "beds"), q.literal(1)),
            groupBy: { binding: "g", keys: [{ name: "region", expression: q.field("f", "region") }] },
            orderBy: [{ expression: q.field("g", "region") }],
            select: [
                q.selectField("region", q.field("g", "region")),
                q.selectField("beds", q.sum(q.field("f", "beds"))),
            ],
        }),
    ],
};
const provider = (
    extra: Partial<Pick<OntologyBackendService, "aggregateSubset">> = {}
): Omit<OntologyBackendService, "query"> => ({
    name: "test",
    sourceId: "test",
    supportsIdempotency: false,
    loadSubset: () => Effect.succeed({ rows, complete: true }),
    applyAction: () => Effect.die("unused"),
    queryFunction: () => Effect.die("unused"),
    ...extra,
});

describe("provider grouped queries", () => {
    it.effect("push down to aggregateSubset over the row binding", () =>
        Effect.gen(function* () {
            const requests: AggregateSubset[] = [];
            const backend = makeOntologyBackend({
                ir,
                ...provider({
                    aggregateSubset: (subset) =>
                        Effect.sync(() => {
                            requests.push(subset);
                            return {
                                rows: [
                                    { region: "south", m0: 5 },
                                    { region: "north", m0: 40 },
                                ],
                                approximate: false,
                                truncated: false,
                            };
                        }),
                }),
            });
            expect(yield* backend.query(document)).toEqual({
                regions: [
                    { region: "north", beds: 40 },
                    { region: "south", beds: 5 },
                ],
            });
            expect(requests).toHaveLength(1);
            expect(requests[0]).toMatchObject({
                from: { source: { objectType: "Facility" }, binding: "row" },
                keys: [{ name: "region", expression: q.field("row", "region") }],
                measures: [{ name: "m0", expression: q.sum(q.field("row", "beds")) }],
                accuracy: "exact",
            });
        })
    );

    it.effect("fail rather than read every row when the provider cannot aggregate", () =>
        Effect.gen(function* () {
            const error = yield* makeOntologyBackend({ ir, ...provider() })
                .query(document)
                .pipe(Effect.flip);
            expect(error.kind).toBe("NotImplemented");
        })
    );

    it.effect("group in memory when the provider opts into evaluation", () =>
        Effect.gen(function* () {
            const backend = makeOntologyBackend({
                ir,
                aggregation: "evaluate",
                ...provider(),
            });
            expect(yield* backend.query(document)).toEqual({
                regions: [
                    { region: "north", beds: 40 },
                    { region: "south", beds: 5 },
                ],
            });
        })
    );
});
