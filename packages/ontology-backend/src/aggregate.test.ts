import { it } from "@effect/vitest";
import { Type } from "@party-stack/ontology-spec";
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
    functions: [],
    objectTypes: [
        {
            name: "Facility",
            displayName: "Facility",
            pluralDisplayName: "Facilities",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "region", displayName: "Region", type: Type.string({}) },
                { name: "beds", displayName: "Beds", type: Type.integer({}) },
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
    extra: Pick<import("./query.js").QueryAdapter, "group"> = {}
): Omit<OntologyBackendService, "query"> & import("./query.js").QueryAdapter => ({
    name: "test",
    sourceId: "test",
    supportsIdempotency: false,
    scan: () => Effect.succeed({ rows, complete: true }),
    applyAction: () => Effect.die("unused"),
    executeFunction: () => Effect.die("unused"),
    ...extra,
});

describe("provider grouped queries", () => {
    it.effect("push down grouped measures over the row binding", () =>
        Effect.gen(function* () {
            const requests: AggregateSubset[] = [];
            const backend = makeOntologyBackend({
                ir,
                ...provider({
                    group: (subset) =>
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

    it.effect("never let internal measures overwrite a user-defined group key", () =>
        Effect.gen(function* () {
            const backend = makeOntologyBackend({
                ir,
                ...provider({
                    group: ({ keys, measures }) =>
                        Effect.sync(() => {
                            expect(keys.map((key) => key.name)).toEqual(["m0"]);
                            expect(measures).toHaveLength(1);
                            const measure = measures[0]!.name;
                            expect(measure).not.toBe("m0");
                            return {
                                rows: [
                                    { m0: "north", [measure]: 40 },
                                    { m0: "south", [measure]: 5 },
                                ],
                                approximate: false,
                                truncated: false,
                            };
                        }),
                }),
            });
            const regions = q.sub("regions", {
                from: { source: { objectType: "Facility" }, binding: "f" },
                groupBy: { binding: "g", keys: [{ name: "m0", expression: q.field("f", "region") }] },
                orderBy: [{ expression: q.sum(q.field("f", "beds")), direction: "desc" }],
                select: [
                    q.selectField("region", q.field("g", "m0")),
                    q.selectField("total", q.sum(q.field("f", "beds"))),
                ],
            });
            expect(yield* backend.query({ select: [regions] })).toEqual({
                regions: [
                    { region: "north", total: 40 },
                    { region: "south", total: 5 },
                ],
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
});
