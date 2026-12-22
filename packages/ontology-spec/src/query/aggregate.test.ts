import { describe, expect, it } from "vitest";
import { Type } from "../ir/index.js";
import {
    avg,
    count,
    divide,
    eq,
    field,
    literal,
    max,
    percentile,
    selectField,
    sub,
    sum,
    timeBucket,
    validateQueryDocument,
} from "./ir.js";
import type { OntologyIR, Query, QueryDocument } from "../ir/generated/types.js";

const property = (name: string, type: import("../ir/generated/types.js").TypeDef) => ({
    name,
    displayName: name,
    type,
});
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
                property("id", Type.string({})),
                property("status", Type.string({})),
                property("estimate", Type.optional({ type: Type.double({}) })),
                property("tags", Type.list({ elementType: Type.string({}) })),
                property("createdAt", Type.timestamp({})),
            ],
        },
    ],
};
const grouped = (query: Partial<Query>): QueryDocument => ({
    select: [
        sub("groups", {
            from: { source: { objectType: "Task" }, binding: "t" },
            groupBy: { binding: "g", keys: [{ name: "status", expression: field("t", "status") }] },
            select: [selectField("status", field("g", "status")), selectField("count", count())],
            ...query,
        }),
    ],
});
const issues = (document: QueryDocument) => validateQueryDocument(ir, document).map((issue) => issue.message);

describe("grouped queries", () => {
    it("accept keys, aggregates, arithmetic over aggregates and time buckets", () => {
        expect(
            issues(
                grouped({
                    groupBy: {
                        binding: "g",
                        keys: [
                            { name: "status", expression: field("t", "status") },
                            {
                                name: "day",
                                expression: timeBucket(field("t", "createdAt"), {
                                    unit: "day",
                                    timeZone: literal("America/New_York"),
                                }),
                            },
                        ],
                    },
                    orderBy: [{ expression: count(), direction: "desc" }],
                    select: [
                        selectField("day", field("g", "day")),
                        selectField("tasks", count(field("t", "id"), { distinct: true })),
                        selectField("mean", avg(field("t", "estimate"))),
                        selectField("p95", percentile(field("t", "estimate"), 0.95)),
                        selectField(
                            "doneShare",
                            divide(
                                count(undefined, { where: eq(field("t", "status"), literal("done")) }),
                                count()
                            )
                        ),
                    ],
                    accuracy: "approximate",
                })
            )
        ).toEqual([]);
    });

    it("keep the row binding inside aggregate arguments", () => {
        expect(issues(grouped({ select: [selectField("status", field("t", "status"))] }))).toContain(
            'Unknown lexical binding "t".'
        );
    });

    it("reject aggregates outside a grouped query's select and orderBy", () => {
        expect(
            issues({
                select: [
                    sub("rows", {
                        from: { source: { objectType: "Task" }, binding: "t" },
                        select: [selectField("count", count())],
                    }),
                ],
            })
        ).toContain("Aggregates are allowed only in a grouped query's select and orderBy.");
        expect(issues(grouped({ where: eq(count(), literal(1)) }))).toContain(
            "Aggregates are allowed only in a grouped query's select and orderBy."
        );
        expect(issues(grouped({ select: [selectField("nested", sum(count()))] }))).toContain(
            "Aggregates are allowed only in a grouped query's select and orderBy."
        );
    });

    it("check aggregate and bucket operand types", () => {
        expect(issues(grouped({ select: [selectField("total", sum(field("t", "status")))] }))).toContain(
            "SUM, AVG and PERCENTILE require numeric values."
        );
        expect(issues(grouped({ select: [selectField("top", max(field("t", "tags")))] }))).toContain(
            "MIN and MAX require ordered scalar values."
        );
        expect(
            issues(grouped({ select: [selectField("p", percentile(field("t", "estimate"), 1.5))] }))
        ).toContain("A percentile fraction must be between 0 and 1.");
        expect(
            issues(grouped({ select: [selectField("n", count(undefined, { distinct: true }))] }))
        ).toContain("A distinct count requires an expression.");
        expect(
            issues(
                grouped({
                    groupBy: {
                        binding: "g",
                        keys: [
                            {
                                name: "hour",
                                expression: timeBucket(field("t", "createdAt"), {
                                    unit: "hour",
                                    timeZone: literal("UTC"),
                                }),
                            },
                        ],
                    },
                    select: [],
                })
            )
        ).toContain("A time zone applies only to units of a day or longer.");
    });

    it("limit accuracy to grouped queries and cursors to plain queries", () => {
        expect(
            issues({
                select: [
                    sub("rows", {
                        from: { source: { objectType: "Task" }, binding: "t" },
                        select: [],
                        accuracy: "approximate",
                    }),
                ],
            })
        ).toContain("Accuracy applies only to grouped queries.");
        expect(issues(grouped({ page: { after: { values: [], key: "x" } } }))).toContain(
            "Cursor windows are not supported on grouped queries."
        );
    });

    it("let nested queries in a grouped select define their own aggregates only when grouped", () => {
        const nested = grouped({
            select: [
                selectField("status", field("g", "status")),
                sub(
                    "same",
                    {
                        from: { source: { objectType: "Task" }, binding: "other" },
                        where: eq(field("other", "status"), field("g", "status")),
                        groupBy: { binding: "h", keys: [] },
                        select: [selectField("count", count())],
                    },
                    "one"
                ),
            ],
        });
        expect(issues(nested)).toEqual([]);
    });
});
