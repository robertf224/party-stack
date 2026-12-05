import { describe, expect, expectTypeOf, it } from "vitest";
import { o } from "../ir/index.js";
import * as raw from "./index.js";
import { isTypedQueryDocument, queryBuilder, validateQueryDocument } from "./index.js";
import type { OntologyIR, TypeDef } from "../ir/generated/types.js";
import type { timestamp } from "../utils/values.js";

const property = (name: string, type: TypeDef) => ({ name, displayName: name, type });
const objectType = (name: string, properties: ReturnType<typeof property>[]) => ({
    name,
    displayName: name,
    pluralDisplayName: `${name}s`,
    primaryKey: "id",
    properties,
});
const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    queryFunctionTypes: [],
    objectTypes: [
        objectType("Task", [
            property("id", o.string({})),
            property("status", o.optional({ type: o.string({}) })),
            property("estimate", o.optional({ type: o.double({}) })),
            property("projectId", o.optional({ type: o.string({}) })),
            property("createdAt", o.timestamp({})),
        ]),
        objectType("Project", [
            property("id", o.string({})),
            property("title", o.optional({ type: o.string({}) })),
        ]),
    ],
};
type TrackerOntology = {
    objectTypes: {
        Task: { id: string; status?: string; estimate?: number; projectId?: string; createdAt: timestamp };
        Project: { id: string; title?: string };
    };
    actionTypes: {};
    queryFunctionTypes: {};
};
const q = queryBuilder<TrackerOntology>();
const valid = (document: { ir: raw.QueryDocument }) =>
    expect(validateQueryDocument(ir, document.ir).map((issue) => issue.message)).toEqual([]);

describe("queryBuilder", () => {
    it("compiles a grouped query to the same IR as the low-level builders", () => {
        const document = q.document({
            byStatus: q
                .from("Task")
                .where((task) => q.ne(task.status, "Archived"))
                .groupBy((task) => ({ status: task.status }))
                .orderBy((_group, task) => q.sum(task.estimate), "desc")
                .limit(5)
                .select((group, task) => ({
                    status: group.status,
                    count: q.count(),
                    done: q.count({ where: q.eq(task.status, "Done") }),
                    projects: q.count(task.projectId, { distinct: true }),
                })),
        });
        expect(document.ir).toEqual({
            select: [
                raw.sub("byStatus", {
                    from: { source: { objectType: "Task" }, binding: "r0" },
                    where: raw.ne(raw.field("r0", "status"), raw.literal("Archived")),
                    groupBy: {
                        binding: "g0",
                        keys: [{ name: "status", expression: raw.field("r0", "status") }],
                    },
                    orderBy: [{ expression: raw.sum(raw.field("r0", "estimate")), direction: "desc" }],
                    page: { limit: 5 },
                    select: [
                        raw.selectField("status", raw.field("g0", "status")),
                        raw.selectField("count", raw.count()),
                        raw.selectField(
                            "done",
                            raw.count(undefined, {
                                where: raw.eq(raw.field("r0", "status"), raw.literal("Done")),
                            })
                        ),
                        raw.selectField(
                            "projects",
                            raw.count(raw.field("r0", "projectId"), { distinct: true })
                        ),
                    ],
                }),
            ],
        });
        valid(document);
        expect(isTypedQueryDocument(document)).toBe(true);
        expectTypeOf(document["~result"]).toEqualTypeOf<{
            byStatus: { status: string | undefined; count: number; done: number; projects: number }[];
        }>();
    });

    it("types aggregates without keys as exactly one row, and approximate results as wrapped", () => {
        const document = q.document({
            totals: q.from("Task").aggregate((task) => ({
                count: q.count(),
                estimate: q.sum(task.estimate),
                p95: q.percentile(task.estimate, 0.95),
                latest: q.max(task.createdAt),
            })),
            weeks: q
                .from("Task")
                .groupBy((task) => ({ week: q.timeBucket(task.createdAt, { unit: "week" }) }))
                .approximate()
                .select((group) => ({ week: group.week, count: q.count() })),
        });
        expect(document.ir.select[0]).toMatchObject({
            kind: "sub",
            value: { cardinality: "one", query: { groupBy: { binding: "g0", keys: [] } } },
        });
        expect(document.ir.select[1]).toMatchObject({ value: { query: { accuracy: "approximate" } } });
        valid(document);
        expectTypeOf(document["~result"]).toEqualTypeOf<{
            totals: {
                count: number;
                estimate: number | undefined;
                p95: number | undefined;
                latest: timestamp | undefined;
            };
            weeks: { rows: { week: timestamp; count: number }[]; approximate: boolean; truncated: boolean };
        }>();
    });

    it("names nested bindings by depth, so correlated subqueries read their ancestors' rows", () => {
        const document = q.document({
            projects: q
                .from("Project")
                .orderBy((project) => project.title)
                .select((project) => ({
                    title: project.title,
                    tasks: q
                        .from("Task")
                        .where((task) => q.eq(task.projectId, project.id))
                        .aggregate(() => ({ count: q.count() })),
                    latest: q
                        .from("Task")
                        .where((task) => q.eq(task.projectId, project.id))
                        .orderBy((task) => task.createdAt, "desc")
                        .select((task) => ({ id: task.id }))
                        .first(),
                })),
        });
        const projects = document.ir.select[0]!;
        expect(projects).toMatchObject({ value: { query: { from: { binding: "r0" } } } });
        expect(JSON.stringify(projects)).toContain(
            JSON.stringify(raw.eq(raw.field("r1", "projectId"), raw.field("r0", "id")))
        );
        expect(projects).toMatchObject({
            value: {
                query: { select: [{}, {}, { value: { cardinality: "one", query: { page: { limit: 1 } } } }] },
            },
        });
        valid(document);
        expectTypeOf(document["~result"]).toEqualTypeOf<{
            projects: {
                title: string | undefined;
                tasks: { count: number };
                latest: { id: string } | undefined;
            }[];
        }>();
    });

    it("rejects, at compile time, reads outside their scope", () => {
        q.from("Task")
            .groupBy((task) => ({ status: task.status }))
            // @ts-expect-error A row's property outside an aggregate.
            .select((_group, task) => ({ estimate: task.estimate }));
        q.from("Task")
            // @ts-expect-error An aggregate in a row filter.
            .where(() => q.gt(q.count(), 1));
        // @ts-expect-error An aggregate's argument reads a group.
        q.from("Task").aggregate(() => ({ total: q.sum(q.count()) }));
        // @ts-expect-error A property the type does not have.
        q.from("Task").select((task) => ({ title: task.title }));
        // @ts-expect-error An object type the ontology does not have.
        q.from("Nope");
        // @ts-expect-error Comparing a string property with a number.
        q.from("Task").where((task) => q.eq(task.status, 1));
    });
});
