import { describe, expect, expectTypeOf, it } from "vitest";
import { o } from "../ir/index.js";
import * as raw from "./ir.js";
import {
    compileQuery,
    concat,
    count,
    eq,
    gt,
    gte,
    input,
    isTypedQuery,
    map,
    max,
    ne,
    percentile,
    query,
    related,
    sum,
    timeBucket,
    type Expr,
    type QueryInputs,
    type QueryResult,
} from "./index.js";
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
    context: {
        type: o.struct({
            fields: [
                property("userId", o.string({})),
                property("team", o.optional({ type: o.struct({ fields: [property("id", o.string({}))] }) })),
            ],
        }),
    },
    linkTypes: [
        {
            source: { objectType: "Task", name: "tasks", displayName: "Tasks" },
            target: { objectType: "Project", name: "project", displayName: "Project" },
            foreignKey: "projectId",
            cardinality: "many",
        },
    ],
    actionTypes: [],
    queryFunctionTypes: [],
    objectTypes: [
        objectType("Task", [
            property("id", o.string({})),
            property("status", o.optional({ type: o.string({}) })),
            property("estimate", o.optional({ type: o.double({}) })),
            property("projectId", o.optional({ type: o.string({}) })),
            property("labels", o.optional({ type: o.list({ elementType: o.string({}) }) })),
            property("createdAt", o.timestamp({})),
        ]),
        objectType("Project", [
            property("id", o.string({})),
            property("title", o.optional({ type: o.string({}) })),
            property(
                "site",
                o.optional({
                    type: o.struct({
                        fields: [
                            property("city", o.string({})),
                            property("zip", o.optional({ type: o.string({}) })),
                        ],
                    }),
                })
            ),
        ]),
    ],
};
type TrackerOntology = {
    context: { userId: string; team?: { id: string } } & Record<string, unknown>;
    objectTypes: {
        Task: {
            id: string;
            status?: string;
            estimate?: number;
            projectId?: string;
            labels?: string[];
            createdAt: timestamp;
        };
        Project: { id: string; title?: string; site?: { city: string; zip?: string } };
    };
    links: {
        Task: { project: { objectType: "Project"; cardinality: "one" } };
        Project: { tasks: { objectType: "Task"; cardinality: "many" } };
    };
    actionTypes: {};
    queryFunctionTypes: {};
};
const { from, context } = query<TrackerOntology>();
const valid = (document: raw.QueryDocument) =>
    expect(raw.validateQueryDocument(ir, document).map((issue) => issue.message)).toEqual([]);

describe("typed queries", () => {
    it("compile to the same IR as the low-level builders, with bindings named by their aliases", () => {
        const byStatus = from({ task: "Task" })
            .where(({ task }) => ne(task.status, "Archived"))
            .groupBy(({ task }) => ({ status: task.status }))
            .orderBy(({ task }) => sum(task.estimate), "desc")
            .limit(5)
            .select(({ group, task }) => ({
                status: group.status,
                count: count(),
                done: count({ where: eq(task.status, "Done") }),
                projects: count(task.projectId, { distinct: true }),
            }));
        expect(byStatus.ir).toEqual({
            from: { source: { objectType: "Task" }, binding: "task" },
            where: raw.ne(raw.field("task", "status"), raw.literal("Archived")),
            groupBy: {
                binding: "group",
                keys: [{ name: "status", expression: raw.field("task", "status") }],
            },
            orderBy: [{ expression: raw.sum(raw.field("task", "estimate")), direction: "desc" }],
            page: { limit: 5 },
            select: [
                raw.selectField("status", raw.field("group", "status")),
                raw.selectField("count", raw.count()),
                raw.selectField(
                    "done",
                    raw.count(undefined, { where: raw.eq(raw.field("task", "status"), raw.literal("Done")) })
                ),
                raw.selectField("projects", raw.count(raw.field("task", "projectId"), { distinct: true })),
            ],
        });
        const { document, unwrap } = compileQuery(byStatus);
        expect(document).toEqual({ select: [raw.sub("result", byStatus.ir)] });
        expect(unwrap({ result: [1] })).toEqual([1]);
        valid(document);
        expect(isTypedQuery(byStatus)).toBe(true);
        expect(isTypedQuery({ byStatus })).toBe(true);
        expect(isTypedQuery(document)).toBe(false);
        expectTypeOf<QueryResult<typeof byStatus>>().toEqualTypeOf<
            { status: string | undefined; count: number; done: number; projects: number }[]
        >();
    });

    it("type aggregates without keys as exactly one row, and approximate results as wrapped", () => {
        const queries = {
            totals: from({ task: "Task" }).aggregate(({ task }) => ({
                count: count(),
                estimate: sum(task.estimate),
                p95: percentile(task.estimate, 0.95),
                latest: max(task.createdAt),
            })),
            weeks: from({ task: "Task" })
                .groupBy(({ task }) => ({ week: timeBucket(task.createdAt, { unit: "week" }) }), {
                    as: "bucket",
                })
                .approximate()
                .select(({ bucket }) => ({ week: bucket.week, count: count() })),
        };
        const { document } = compileQuery(queries);
        expect(document.select[0]).toMatchObject({
            kind: "sub",
            value: { cardinality: "one", query: { groupBy: { binding: "taskGroup", keys: [] } } },
        });
        expect(document.select[1]).toMatchObject({
            value: { query: { groupBy: { binding: "bucket" }, accuracy: "approximate" } },
        });
        valid(document);
        expectTypeOf<QueryResult<typeof queries>>().toEqualTypeOf<{
            totals: {
                count: number;
                estimate: number | undefined;
                p95: number | undefined;
                latest: timestamp | undefined;
            };
            weeks: { rows: { week: timestamp; count: number }[]; approximate: boolean; truncated: boolean };
        }>();
    });

    it("follow links by name, and let nested queries read their ancestors' rows", () => {
        const projects = from({ project: "Project" })
            .orderBy(({ project }) => project.title)
            .select(({ project }) => ({
                title: project.title,
                tasks: from({ task: related(project, "tasks") }).aggregate(() => ({ count: count() })),
                latest: from({ task: "Task" })
                    .where(({ task }) => eq(task.projectId, project.id))
                    .orderBy(({ task }) => task.createdAt, "desc")
                    .select(({ task }) => ({ id: task.id }))
                    .first(),
            }));
        const tasks = from({ task: "Task" }).select(({ task }) => ({
            project: from({ project: related(task, "project") })
                .select(({ project }) => ({ title: project.title }))
                .first(),
        }));
        expect(projects.ir.select[1]).toMatchObject({
            value: {
                query: {
                    from: {
                        source: { related: { source: raw.local("project"), link: "tasks" } },
                        binding: "task",
                    },
                },
            },
        });
        expect(JSON.stringify(projects.ir)).toContain(
            JSON.stringify(raw.eq(raw.field("task", "projectId"), raw.field("project", "id")))
        );
        expect(projects.ir.select[2]).toMatchObject({
            value: { cardinality: "one", query: { page: { limit: 1 } } },
        });
        valid(compileQuery({ projects, tasks }).document);
        expectTypeOf<QueryResult<typeof projects>>().toEqualTypeOf<
            { title: string | undefined; tasks: { count: number }; latest: { id: string } | undefined }[]
        >();
        expectTypeOf<QueryResult<typeof tasks>>().toEqualTypeOf<
            { project: { title: string | undefined } | undefined }[]
        >();
    });

    it("read struct fields through references, map lists, and build structs from objects", () => {
        const sites = from({ project: "Project" }).select(({ project }) => ({
            city: project.site.city,
            place: { city: project.site.city, zip: project.site.zip },
        }));
        const tags = from({ task: "Task" }).select(({ task }) => ({
            tags: map({ label: task.labels }, ({ label }) => concat("#", label)),
        }));
        expect(sites.ir.select).toEqual([
            raw.selectField("city", raw.field("project", "site", "city")),
            raw.selectField(
                "place",
                o.Expression.struct({
                    fields: [
                        { name: "city", value: raw.field("project", "site", "city") },
                        { name: "zip", value: raw.field("project", "site", "zip") },
                    ],
                })
            ),
        ]);
        expect(tags.ir.select).toEqual([
            raw.selectField(
                "tags",
                o.Expression.map({
                    source: raw.field("task", "labels"),
                    binding: "label",
                    body: raw.concat(raw.literal("#"), raw.local("label")),
                })
            ),
        ]);
        valid(compileQuery({ sites, tags }).document);
        expectTypeOf<QueryResult<typeof sites>>().toEqualTypeOf<
            { city: string | undefined; place: { city: string | undefined; zip: string | undefined } }[]
        >();
        expectTypeOf<QueryResult<typeof tags>>().toEqualTypeOf<{ tags: string[] | undefined }[]>();
    });

    it("declare the inputs they use in their document", () => {
        const status = input("status", o.string({}));
        expectTypeOf(status).toEqualTypeOf<Expr<string, never, { readonly status: string }>>();
        const open = from({ task: "Task" })
            .where(({ task }) => eq(task.status, status))
            .select(({ task }) => ({
                id: task.id,
                big: from({ other: "Task" }).aggregate(({ other }) => ({
                    count: count({ where: gt(other.estimate, input("minimum", o.double({}))) }),
                })),
            }));
        const site = from({ project: "Project" }).select(({ project }) => ({
            near: eq(project.site.city, input("city", o.optional({ type: o.string({}) }))),
        }));
        // Inputs are tracked through filters, aggregates, nested queries and selections.
        expectTypeOf<QueryInputs<typeof open>>().toEqualTypeOf<{ status: string; minimum: number }>();
        expectTypeOf<QueryInputs<{ open: typeof open; site: typeof site }>>().toEqualTypeOf<{
            status: string;
            minimum: number;
            city: string | undefined;
        }>();
        expectTypeOf<QueryInputs<typeof site.first>>().toEqualTypeOf<{ city: string | undefined }>();
        // Declared up front, as the document declares them: any query reads them, nested ones
        // included, and every query from that `from` requires them all.
        const withInputs = query<TrackerOntology>().inputs({ since: o.timestamp({}), limit: o.double({}) });
        expectTypeOf(withInputs.inputs.since).toEqualTypeOf<
            Expr<timestamp, never, { readonly since: timestamp }>
        >();
        const declared = withInputs
            .from({ task: "Task" })
            .where(({ task }) => gte(task.createdAt, withInputs.inputs.since))
            .select(({ task }) => ({
                id: task.id,
                later: from({ other: "Task" }).aggregate(({ other }) => ({
                    count: count({ where: gt(other.createdAt, withInputs.inputs.since) }),
                })),
            }));
        expectTypeOf<QueryInputs<typeof declared>>().toEqualTypeOf<{ since: timestamp; limit: number }>();
        // @ts-expect-error The start without inputs has none to read.
        void query<TrackerOntology>().inputs.since;
        expect(compileQuery(declared).document.inputs).toEqual([
            { name: "since", displayName: "since", type: o.timestamp({}) },
            { name: "limit", displayName: "limit", type: o.double({}) },
        ]);
        expect(JSON.stringify(declared.ir.where)).toContain(JSON.stringify(raw.input("since")));
        valid(compileQuery(declared).document);
        const plain = from({ task: "Task" }).select(({ task }) => ({ id: task.id }));
        expectTypeOf<QueryInputs<typeof plain>>().toBeNever();
        const { document } = compileQuery({ open });
        expect(document.inputs).toEqual([
            { name: "status", displayName: "status", type: o.string({}) },
            { name: "minimum", displayName: "minimum", type: o.double({}) },
        ]);
        expect(JSON.stringify(document)).toContain(JSON.stringify(raw.input("status")));
        valid(document);
        const clash = from({ task: "Task" })
            .where(({ task }) => eq(task.estimate, input("status", o.double({}))))
            .select(() => ({}));
        expect(() => compileQuery({ open, clash })).toThrow(
            'Input "status" is declared with two different types.'
        );
    });

    it("read the session's context as typed references, without requiring it as an input", () => {
        const mine = from({ task: "Task" })
            .where(({ task }) => eq(task.projectId, context.team.id))
            .select(({ task }) => ({ id: task.id, me: context.userId }));
        expect(mine.ir.where).toEqual(raw.eq(raw.field("task", "projectId"), raw.context("team", "id")));
        expect(mine.ir.select[1]).toEqual(raw.selectField("me", raw.context("userId")));
        valid(compileQuery(mine).document);
        expectTypeOf<QueryResult<typeof mine>>().toEqualTypeOf<{ id: string; me: string }[]>();
        expectTypeOf<QueryInputs<typeof mine>>().toBeNever();
        // @ts-expect-error A context field the ontology doesn't declare.
        void context.tenant;
        // @ts-expect-error The context's userId is a string.
        from({ task: "Task" }).where(() => eq(context.userId, 1));
    });

    it("reject names an enclosing query already uses", () => {
        const nested = from({ task: "Task" }).select(({ task }) => ({
            again: from({ task: "Task" }).select(() => ({ outer: task.id })),
        }));
        expect(() => nested.ir).toThrow('The name "task" is already used by an enclosing query.');
        const group = from({ group: "Task" })
            .groupBy(({ group }) => ({ status: group.status }))
            .select(() => ({ count: count() }));
        expect(() => group.ir).toThrow('The group and its rows are both named "group".');
        expect(() => from({ a: "Task", b: "Task" })).toThrow("from takes one named source");
    });

    it("reject, at compile time, reads outside their scope and names the ontology lacks", () => {
        from({ task: "Task" })
            .groupBy(({ task }) => ({ status: task.status }))
            // @ts-expect-error A row's property outside an aggregate.
            .select(({ task }) => ({ estimate: task.estimate }));
        from({ task: "Task" })
            // @ts-expect-error An aggregate in a row filter.
            .where(() => gt(count(), 1));
        // @ts-expect-error An aggregate's argument reads a group.
        from({ task: "Task" }).aggregate(() => ({ total: sum(count()) }));
        // @ts-expect-error A property the type does not have.
        from({ task: "Task" }).select(({ task }) => ({ title: task.title }));
        // @ts-expect-error A struct field the type does not have.
        from({ project: "Project" }).select(({ project }) => ({ street: project.site.street }));
        // @ts-expect-error An object type the ontology does not have.
        from({ nope: "Nope" });
        from({ project: "Project" }).select(({ project }) => ({
            // @ts-expect-error A link the type does not have.
            other: from({ other: related(project, "project") }).select(() => ({})),
        }));
        // @ts-expect-error Comparing a string property with a number.
        from({ task: "Task" }).where(({ task }) => eq(task.status, 1));
    });
});
