import { Temporal } from "temporal-polyfill";
import { describe, expect, expectTypeOf, it } from "vitest";
import { o } from "../ir/index.js";
import * as raw from "./ir.js";
import {
    caseWhen,
    compileQuery,
    concat,
    count,
    eq,
    gt,
    isTypedQuery,
    lt,
    map,
    max,
    ne,
    percentile,
    queryBuilder,
    related,
    selectCase,
    sum,
    timeBucket,
    type Expr,
    type QueryInputs,
    type QueryResult,
    type TypedQuery,
} from "./index.js";
import type { OntologyIR, TypeDef } from "../ir/generated/types.js";
import type { OntologyDefinition } from "../model.js";
import type { date, timestamp } from "../utils/values.js";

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
    functions: [],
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
    functions: {};
};
const query = queryBuilder<TrackerOntology>();
const { from } = query;
const valid = (document: raw.QueryDocument) =>
    expect(raw.validateQueryDocument(ir, document).map((issue) => issue.message)).toEqual([]);

describe("typed queries", () => {
    it("lowers distinct values to an exact grouped read with its filter, inputs, order and limit", () => {
        const tasks = query({ inputs: { projectId: o.string({}) } })
            .from({ task: "Task" })
            .where(({ task, $inputs }) => eq(task.projectId, $inputs.projectId));
        const statuses = tasks
            .distinct(({ task }) => task.status, { direction: "desc", nulls: "first" })
            .limit(2);
        expectTypeOf<QueryInputs<typeof statuses>>().toEqualTypeOf<{ projectId: string }>();
        expectTypeOf<QueryResult<typeof statuses>>().toEqualTypeOf<(string | undefined)[]>();
        const { document } = compileQuery(statuses);
        valid(document);
        expect(document).toEqual(
            compileQuery(
                tasks
                    .groupBy(({ task }) => ({ value: task.status }))
                    .orderBy(({ value }) => value, "desc", "first")
                    // Absent and null are two groups but one value, so two values can take three groups.
                    .limit(3)
                    .select(({ value }) => ({ value }))
            ).document
        );
        // A row named `value` keeps its name; the key takes another.
        const unbounded = from({ value: "Task" }).distinct(({ value }) => value.estimate);
        valid(compileQuery(unbounded).document);
        expect(unbounded.ir).not.toHaveProperty("page");
        expect(compileQuery(unbounded).unwrap({ result: [{ value: 0 }, {}] })).toEqual([0, undefined]);
        expect(
            tasks
                .distinct(({ task }) => task.status)
                .limit(9)
                .limit(4).ir.page
        ).toEqual({ limit: 5 });
        for (const limit of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER])
            expect(() => tasks.distinct(({ task }) => task.status).limit(limit)).toThrow(RangeError);
    });

    it("types distinct values as their key's own type, with a single missing value", () => {
        const tasks = from({ task: "Task" });
        // A required key has no missing value.
        const ids = tasks.distinct(({ task }) => task.id);
        expectTypeOf<QueryResult<typeof ids>>().toEqualTypeOf<string[]>();
        const estimates = tasks.distinct(({ task }) => task.estimate);
        expectTypeOf<QueryResult<typeof estimates>>().toEqualTypeOf<(number | undefined)[]>();
        // A computed key keeps its type too, and null becomes the missing value.
        const sizes = tasks.distinct(({ task }) =>
            caseWhen({ when: gt(task.estimate, 3), then: "large" as const }, { else: null })
        );
        expectTypeOf<QueryResult<typeof sizes>>().toEqualTypeOf<("large" | undefined)[]>();
        valid(compileQuery(sizes).document);
        // An ontology typed only at runtime can name any property; the result holds scalars.
        const dynamic = queryBuilder<OntologyDefinition>()
            .from({ row: "Task" })
            .distinct(({ row }) => row["status"]!);
        expectTypeOf<QueryResult<typeof dynamic>>().toEqualTypeOf<
            (string | number | boolean | undefined)[]
        >();
        valid(compileQuery(dynamic).document);
        // @ts-expect-error Lists are not scalar values.
        tasks.distinct(({ task }) => task.labels);
        // @ts-expect-error Neither are timestamps.
        tasks.distinct(({ task }) => task.createdAt);
    });

    it("limits distinct values after distinct, never before, and only filters before it", () => {
        const tasks = from({ task: "Task" }).where(({ task }) => ne(task.status, "Archived"));
        const statuses = tasks.distinct(({ task }) => task.status);
        expectTypeOf(statuses.limit(5)).toEqualTypeOf<typeof statuses>();
        expectTypeOf(statuses).not.toHaveProperty("where");
        expectTypeOf(statuses).not.toHaveProperty("orderBy");
        expectTypeOf(statuses).not.toHaveProperty("offset");
        expectTypeOf(statuses).not.toHaveProperty("select");
        expectTypeOf(statuses).not.toHaveProperty("first");
        expectTypeOf(statuses).not.toHaveProperty("distinct");
        // SQL and Zero apply a limit before an aggregate to rows. Distinct values have no row order to
        // apply one to, so the limit goes after `distinct`. An order or offset has no place either.
        const limited = tasks.limit(5);
        const offset = tasks.offset(1);
        const sorted = tasks.orderBy(({ task }) => task.id).where(({ task }) => eq(task.status, "open"));
        for (const builder of [limited, offset, sorted]) {
            expectTypeOf(builder).not.toHaveProperty("distinct");
            expect(() => (builder as typeof tasks).distinct(({ task }) => task.status)).toThrow(
                ".distinct(key, { direction, nulls }).limit(n)"
            );
        }
        expectTypeOf(tasks.where(({ task }) => eq(task.status, "open"))).toHaveProperty("distinct");
    });

    it("counts absent and null as one value, so a limit of one more tells whether there are more", () => {
        const choices = (limit: number) =>
            from({ task: "Task" })
                .distinct(({ task }) => task.status)
                .limit(limit);
        const [a, b, c, absent, nothing] = [
            { value: "A" },
            { value: "B" },
            { value: "C" },
            {},
            { value: null },
        ];
        // To show two values, ask for three. The source sends at most four groups.
        for (const [groups, values] of [
            [
                [a, absent, nothing],
                ["A", undefined],
            ],
            [
                [a, nothing],
                ["A", undefined],
            ],
            [
                [a, b],
                ["A", "B"],
            ],
            [
                [a, b, absent, nothing],
                ["A", "B", undefined],
            ],
            [
                [a, b, c, absent],
                ["A", "B", "C"],
            ],
            [[absent, nothing], [undefined]],
        ] as const) {
            const { document, unwrap } = compileQuery(choices(3));
            expect(document.select[0]).toMatchObject({ value: { query: { page: { limit: 4 } } } });
            const more = values.length > 2;
            expect(more).toBe(
                new Set(groups.map((group) => ("value" in group ? group.value : null))).size > 2
            );
            expect(unwrap({ result: groups })).toEqual(values);
            expect(compileQuery({ choices: choices(3) }).unwrap({ choices: groups })).toEqual({
                choices: values,
            });
            const projects = from({ project: "Project" }).select(() => ({ choices: choices(3) }));
            expect(compileQuery(projects).unwrap({ result: [{ choices: groups }] })).toEqual([
                { choices: values },
            ]);
        }
        // The extra group never shows: the limit counts values.
        expect(compileQuery(choices(1)).unwrap({ result: [nothing, absent] })).toEqual([undefined]);
        expect(compileQuery(choices(1)).unwrap({ result: [a, b] })).toEqual(["A"]);
    });

    it("rejects malformed groups instead of reading them as a missing value", () => {
        const { unwrap } = compileQuery({
            statuses: from({ task: "Task" }).distinct(({ task }) => task.status),
        });
        const instant = Temporal.Instant.fromEpochMilliseconds(0);
        for (const groups of [
            null,
            {},
            [null],
            ["A"],
            [[]],
            [instant],
            [{ value: "A", count: 1 }],
            [{ other: "A" }],
            [{ value: {} }],
            [{ value: [] }],
            [{ value: instant }],
            [{ value: Number.NaN }],
            [{ value: Number.POSITIVE_INFINITY }],
            [{ value: "A" }, { value: "A" }],
        ])
            expect(() => unwrap({ statuses: groups })).toThrow(TypeError);
        // Groups from a transport may have no prototype.
        const bare = Object.assign(Object.create(null) as object, { value: false });
        expect(unwrap({ statuses: [bare, { value: 0 }, { value: "" }] })).toEqual({
            statuses: [false, 0, ""],
        });
    });

    it("requires a nested distinct list on every returned row, even when it is empty", () => {
        const statuses = from({ task: "Task" }).distinct(({ task }) => task.status);
        const projects = from({ project: "Project" }).select(({ project }) => ({
            id: project.id,
            statuses,
            ...selectCase({ when: eq(project.title, "Long"), then: { extra: statuses } }),
        }));
        const { unwrap } = compileQuery({ projects });
        expect(unwrap({ projects: [{ id: "a", statuses: [] }] })).toEqual({
            projects: [{ id: "a", statuses: [] }],
        });
        expect(() => unwrap({ projects: [{ id: "a", statuses: [] }, { id: "b" }] })).toThrow(TypeError);
        expect(() => unwrap({ projects: [null] })).toThrow(TypeError);

        // An empty first() may disappear in transit. Its row, when present, still needs the list.
        const { unwrap: first } = compileQuery({ project: projects.first() });
        expect(first({})).toEqual({});
        expect(first({ project: undefined })).toEqual({ project: undefined });
        expect(() => first({ project: { id: "a" } })).toThrow(TypeError);
    });

    it("has one result type on its own, in a record of queries and selected in another query", () => {
        const statuses = from({ task: "Task" }).distinct(({ task }) => task.status);
        const task = from({ task: "Task" });
        const projects = from({ project: "Project" }).select(({ project }) => ({
            statuses,
            linked: from({ task: related(project, "tasks") })
                .distinct(({ task }) => task.estimate)
                .limit(3),
            ...selectCase({ when: eq(project.title, "Long"), then: { more: statuses } }),
        }));
        type Statuses = (string | undefined)[];
        expectTypeOf<QueryResult<typeof statuses>>().toEqualTypeOf<Statuses>();
        expectTypeOf<QueryResult<{ statuses: typeof statuses; task: typeof task }>>().toEqualTypeOf<{
            statuses: Statuses;
            task: TrackerOntology["objectTypes"]["Task"][];
        }>();
        type Project = QueryResult<typeof projects>[number];
        expectTypeOf<Project["statuses"]>().toEqualTypeOf<Statuses>();
        expectTypeOf<Project["linked"]>().toEqualTypeOf<(number | undefined)[]>();
        expectTypeOf<Project["more"]>().toEqualTypeOf<Statuses | undefined>();
        const typed: TypedQuery<Statuses> = statuses;
        valid(compileQuery({ typed, projects }).document);
        const { unwrap } = compileQuery(projects);
        expect(
            unwrap({
                result: [
                    {
                        statuses: [{ value: "open" }],
                        linked: [{ value: 2 }, { value: 1 }, {}, { value: null }],
                    },
                ],
            })
        ).toEqual([{ statuses: ["open"], linked: [2, 1, undefined] }]);
    });

    it("projects distinct values inside a selection while leaving grouped siblings intact", () => {
        const tasks = from({ task: "Task" });
        const statuses = tasks.distinct(({ task }) => task.status).limit(1);
        const projects = from({ project: "Project" }).select(({ project }) => ({ id: project.id, statuses }));
        const groups = tasks
            .groupBy(({ task }) => ({ value: task.status }))
            .select(({ value }) => ({ value }));
        const { document, unwrap } = compileQuery({ projects, groups });
        valid(document);
        const rows = [{ value: "active" }, { value: "done" }];
        expect(
            unwrap({
                projects: [
                    { id: "a", statuses: rows },
                    { id: "b", statuses: [] },
                ],
                groups: rows,
            })
        ).toEqual({
            projects: [
                { id: "a", statuses: ["active"] },
                { id: "b", statuses: [] },
            ],
            groups: rows,
        });
    });

    it("keeps distinct limits local to each conditional arm sharing a result name", () => {
        const tasks = from({ task: "Task" });
        const choices = (limit: number) => tasks.distinct(({ task }) => task.status).limit(limit);
        const projects = from({ project: "Project" }).select(({ project }) => ({
            ...selectCase(
                { when: eq(project.title, "Short"), then: { choices: choices(1) } },
                { when: eq(project.title, "Long"), then: { choices: choices(5) } },
                { else: { choices: "none" } }
            ),
        }));
        const { document, unwrap } = compileQuery(projects);
        valid(document);
        const selection = projects.ir.select[0]!;
        if (selection.kind !== "selectCase") throw new Error("Expected conditional selection");
        const [short, long] = selection.value.branches.map(({ select }) => {
            const field = select[0]!;
            if (field.kind !== "sub") throw new Error("Expected a subquery");
            return field.value.name;
        });
        const rows = [{ value: "active" }, { value: "done" }];
        expect(unwrap({ result: [{ [short!]: rows }, { [long!]: rows }, { choices: "none" }] })).toEqual([
            { choices: ["active"] },
            { choices: ["active", "done"] },
            { choices: "none" },
        ]);
    });

    it("compile to the same IR as the low-level builders, with bindings named by their aliases", () => {
        const byStatus = from({ task: "Task" })
            .where(({ task }) => ne(task.status, "Archived"))
            .groupBy(({ task }) => ({ status: task.status }))
            .orderBy(({ task }) => sum(task.estimate), "desc")
            .limit(5)
            .select(({ status, task }) => ({
                status,
                count: count(),
                done: count({ where: eq(task.status, "Done") }),
                projects: count(task.projectId, { distinct: true }),
            }));
        expect(byStatus.ir).toEqual({
            from: { source: { objectType: "Task" }, binding: "task" },
            where: raw.ne(raw.field("task", "status"), raw.literal("Archived")),
            groupBy: {
                binding: "taskGroup",
                keys: [{ name: "status", expression: raw.field("task", "status") }],
            },
            orderBy: [{ expression: raw.sum(raw.field("task", "estimate")), direction: "desc" }],
            page: { limit: 5 },
            select: [
                raw.selectField("status", raw.field("taskGroup", "status")),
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
                .groupBy(({ task }) => ({ week: timeBucket(task.createdAt, { unit: "week" }) }))
                .approximate()
                .select(({ week }) => ({ week, count: count() })),
        };
        const { document } = compileQuery(queries);
        expect(document.select[0]).toMatchObject({
            kind: "sub",
            value: { cardinality: "one", query: { groupBy: { binding: "taskGroup", keys: [] } } },
        });
        expect(document.select[1]).toMatchObject({
            value: { query: { groupBy: { binding: "taskGroup" }, accuracy: "approximate" } },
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

    it("declare their inputs up front, in their document", () => {
        const tasks = query({ inputs: { status: o.string({}), minimum: o.double({}) } });
        const open = tasks
            .from({ task: "Task" })
            .where(({ task, $inputs }) => {
                expectTypeOf($inputs.status).toEqualTypeOf<
                    Expr<string, never, { readonly status: string }>
                >();
                return eq(task.status, $inputs.status);
            })
            .select(({ task, $inputs }) => ({
                id: task.id,
                // A nested query reads them through the closure.
                big: from({ other: "Task" }).aggregate(({ other }) => ({
                    count: count({ where: gt(other.estimate, $inputs.minimum) }),
                })),
            }));
        const site = query({ inputs: { city: o.optional({ type: o.string({}) }) } })
            .from({ project: "Project" })
            .select(({ project, $inputs }) => ({ near: eq(project.site.city, $inputs.city) }));
        expectTypeOf<QueryInputs<typeof open>>().toEqualTypeOf<{ status: string; minimum: number }>();
        // A record of queries requires every query's inputs.
        expectTypeOf<QueryInputs<{ open: typeof open; site: typeof site }>>().toEqualTypeOf<{
            status: string;
            minimum: number;
            city: string | undefined;
        }>();
        // A query requires every input its start declares, whether or not it reads them, and the
        // inputs of the queries it nests.
        const unread = tasks.from({ task: "Task" }).select(({ task }) => ({ id: task.id }));
        expectTypeOf<QueryInputs<typeof unread>>().toEqualTypeOf<{ status: string; minimum: number }>();
        const outer = from({ owner: "Project" }).select(() => ({ sites: site }));
        expectTypeOf<QueryInputs<typeof outer>>().toEqualTypeOf<{ city: string | undefined }>();
        from({ task: "Task" }).where(({ task, $inputs }) =>
            // @ts-expect-error A query without declared inputs has none to read.
            eq(task.status, $inputs.status)
        );
        const declared = [
            { name: "status", displayName: "status", type: o.string({}) },
            { name: "minimum", displayName: "minimum", type: o.double({}) },
        ];
        expect(compileQuery(unread).document.inputs).toEqual(declared);
        expect(compileQuery(outer).document.inputs).toEqual([
            { name: "city", displayName: "city", type: o.optional({ type: o.string({}) }) },
        ]);
        const { document } = compileQuery({ open });
        expect(document.inputs).toEqual(declared);
        expect(JSON.stringify(open.ir.where)).toContain(JSON.stringify(raw.input("status")));
        valid(document);
        const plain = from({ task: "Task" }).select(({ task }) => ({ id: task.id }));
        expectTypeOf<QueryInputs<typeof plain>>().toBeNever();
        const clash = query({ inputs: { status: o.double({}) } })
            .from({ task: "Task" })
            .select(() => ({}));
        expect(() => compileQuery({ open, clash })).toThrow(
            'Input "status" is declared with two different types.'
        );
    });

    it("read the session's context as typed references, without requiring it as an input", () => {
        const mine = from({ task: "Task" })
            .where(({ task, $context }) => eq(task.projectId, $context.team.id))
            .select(({ task, $context }) => ({ id: task.id, me: $context.userId }));
        expect(mine.ir.where).toEqual(raw.eq(raw.field("task", "projectId"), raw.context("team", "id")));
        expect(mine.ir.select[1]).toEqual(raw.selectField("me", raw.context("userId")));
        valid(compileQuery(mine).document);
        expectTypeOf<QueryResult<typeof mine>>().toEqualTypeOf<{ id: string; me: string }[]>();
        expectTypeOf<QueryInputs<typeof mine>>().toBeNever();
        from({ task: "Task" }).select(({ $context }) => ({
            // @ts-expect-error A $context field the ontology doesn't declare.
            tenant: $context.tenant,
        }));
        // @ts-expect-error The context's userId is a string.
        from({ task: "Task" }).where(({ $context }) => eq($context.userId, 1));
    });

    it("select plain values as literals", () => {
        const since = Temporal.Instant.from("2026-01-01T00:00:00Z");
        const day = Temporal.PlainDate.from("2026-01-01");
        const plain = from({ task: "Task" }).select(() => ({
            label: "task",
            weight: 2,
            on: true,
            none: null,
            since,
            meta: { day, kind: "x" },
        }));
        expect(plain.ir.select).toEqual([
            raw.selectField("label", raw.literal("task")),
            raw.selectField("weight", raw.literal(2)),
            raw.selectField("on", raw.literal(true)),
            raw.selectField("none", raw.literal(null)),
            raw.selectField("since", raw.literal(since)),
            raw.selectField(
                "meta",
                o.Expression.struct({
                    fields: [
                        { name: "day", value: raw.literal(day) },
                        { name: "kind", value: raw.literal("x") },
                    ],
                })
            ),
        ]);
        expectTypeOf<QueryResult<typeof plain>>().toEqualTypeOf<
            {
                label: "task";
                weight: 2;
                on: true;
                none: null;
                since: timestamp;
                meta: { day: date; kind: "x" };
            }[]
        >();
    });

    it("compile a record into a policy's object grants", () => {
        const { document } = compileQuery(
            {
                projects: query
                    .from({ project: "Project" })
                    .where(({ project, $context }) => eq(project.id, $context.team.id))
                    .select(({ project }) => ({
                        id: project.id,
                        title: project.title,
                        tasks: query
                            .from({ task: related(project, "tasks") })
                            .select(({ task, $context }) => ({
                                id: task.id,
                                projectId: task.projectId,
                                ...selectCase({
                                    when: eq($context.userId, "admin"),
                                    then: { estimate: task.estimate },
                                }),
                            })),
                    })),
            },
            { entityMode: true }
        );
        expect(raw.validatePolicy({ ...ir, policy: { objects: document } })).toEqual([]);
        // In entity mode an unselected query selects nothing: as a grant, it exposes only the key.
        const unselected = compileQuery(
            { projects: query.from({ project: "Project" }) },
            { entityMode: true }
        );
        expect(unselected.document.select[0]).toMatchObject({ value: { query: { select: [] } } });
        expect(raw.validatePolicy({ ...ir, policy: { objects: unselected.document } })).toEqual([]);
        // Without it, the hidden whole-row selection is not a property, which entity mode rejects.
        const projection = compileQuery({ projects: query.from({ project: "Project" }) }).document;
        expect(
            raw.validatePolicy({ ...ir, policy: { objects: projection } }).map((i) => i.message)
        ).toContain("Entity selections must preserve the source property name and binding.");
        // Policy reads take operation parameters, not caller inputs.
        const withInputs = compileQuery({
            tasks: query({ inputs: { status: o.string({}) } })
                .from({ task: "Task" })
                .where(({ task, $inputs }) => eq(task.status, $inputs.status))
                .select(({ task }) => ({ id: task.id })),
        }).document;
        expect(
            raw.validatePolicy({ ...ir, policy: { objects: withInputs } }).map((i) => i.message)
        ).toContain("Policy reads use bound context and operation parameters, not caller query inputs.");
    });

    it("return whole objects from a query without a selection", () => {
        const tasks = from({ task: "Task" }).where(({ task }) => eq(task.status, "Done"));
        expectTypeOf<QueryResult<typeof tasks>>().toEqualTypeOf<TrackerOntology["objectTypes"]["Task"][]>();
        const { document, unwrap } = compileQuery(tasks);
        expect(document.select[0]).toMatchObject({
            kind: "sub",
            value: { query: { select: [raw.selectField("~row", raw.local("task"))] } },
        });
        valid(document);
        expect(unwrap({ result: [{ "~row": { id: "a" } }, { "~row": { id: "b" } }] })).toEqual([
            { id: "a" },
            { id: "b" },
        ]);
        // Nested, and one row with first().
        const projects = from({ project: "Project" }).select(({ project }) => ({
            id: project.id,
            tasks: from({ task: related(project, "tasks") }),
        }));
        const lead = from({ task: "Task" }).first();
        expectTypeOf<QueryResult<{ projects: typeof projects; lead: typeof lead }>>().toEqualTypeOf<{
            projects: { id: string; tasks: TrackerOntology["objectTypes"]["Task"][] }[];
            lead: TrackerOntology["objectTypes"]["Task"] | undefined;
        }>();
        const both = compileQuery({ projects, lead });
        valid(both.document);
        expect(
            both.unwrap({
                projects: [{ id: "p", tasks: [{ "~row": { id: "a", labels: ["x"] } }] }],
                lead: { "~row": { id: "a" } },
            })
        ).toEqual({ projects: [{ id: "p", tasks: [{ id: "a", labels: ["x"] }] }], lead: { id: "a" } });
        // Pins retain whole objects, so they compile without the whole-row selection.
        expect(compileQuery({ projects }, { entityMode: true }).document.select[0]).toMatchObject({
            value: {
                query: {
                    select: [
                        raw.selectField("id", raw.field("project", "id")),
                        { kind: "sub", value: { query: { select: [] } } },
                    ],
                },
            },
        });
        // A grouped query has no whole rows to return.
        expect(() =>
            compileQuery(from({ task: "Task" }).groupBy(({ task }) => ({ s: task.status })) as never)
        ).toThrow("A grouped query selects what it returns: call select after groupBy.");
    });

    it("reject names an enclosing query already uses", () => {
        const nested = from({ task: "Task" }).select(({ task }) => ({
            again: from({ task: "Task" }).select(() => ({ outer: task.id })),
        }));
        expect(() => nested.ir).toThrow('The name "task" is already used by an enclosing query.');
        const grouped = from({ task: "Task" })
            // @ts-expect-error A key can't take the rows' name.
            .groupBy(({ task }) => ({ task: task.status }))
            .select(() => ({ count: count() }));
        expect(() => grouped.ir).toThrow('The key "task" takes the name of the rows it groups.');
        // A group's binding is named after its rows, so it can clash with an enclosing row.
        const clash = from({ taskGroup: "Task" }).select(() => ({
            inner: from({ task: "Task" }).aggregate(() => ({ count: count() })),
        }));
        expect(() => clash.ir).toThrow('The name "taskGroup" is already used by an enclosing query.');
        expect(() => from({ a: "Task", b: "Task" })).toThrow("from takes one named source");
        // @ts-expect-error Callbacks read inputs and context by these names.
        expect(() => from({ $inputs: "Task" })).toThrow('A row can\'t be named "$inputs".');
        const contextKey = from({ task: "Task" })
            // @ts-expect-error A key can't take a name callbacks read.
            .groupBy(({ task }) => ({ $context: task.status }))
            .select(() => ({ count: count() }));
        expect(() => contextKey.ir).toThrow('A key can\'t be named "$context".');
    });

    it("pick a value by condition with caseWhen", () => {
        const sized = from({ task: "Task" })
            .groupBy(({ task }) => ({
                size: caseWhen(
                    { when: lt(task.estimate, 3), then: "small" },
                    { when: lt(task.estimate, 8), then: "medium" },
                    { else: "large" }
                ),
            }))
            .orderBy(({ size }) =>
                caseWhen(
                    { when: eq(size, "large"), then: 0 },
                    { when: eq(size, "medium"), then: 1 },
                    { else: 2 }
                )
            )
            .select(({ size, task }) => ({
                size,
                donePoints: sum(
                    caseWhen({ when: eq(task.status, "Done"), then: task.estimate }, { else: 0 })
                ),
                flag: caseWhen({ when: gt(count(), 10), then: "busy" }),
            }));
        expectTypeOf<QueryResult<typeof sized>>().toEqualTypeOf<
            {
                size: "small" | "medium" | "large";
                donePoints: number | undefined;
                flag: "busy" | undefined;
            }[]
        >();
        expect(sized.ir.groupBy?.keys[0]?.expression).toEqual(
            raw.caseExpression({
                branches: [
                    {
                        condition: raw.lt(raw.field("task", "estimate"), raw.literal(3)),
                        result: raw.literal("small"),
                    },
                    {
                        condition: raw.lt(raw.field("task", "estimate"), raw.literal(8)),
                        result: raw.literal("medium"),
                    },
                ],
                else: raw.literal("large"),
            })
        );
        valid(compileQuery(sized).document);
        // Without else, a value that matches no branch is undefined.
        expect(
            from({ task: "Task" }).select(({ task }) => ({
                late: caseWhen({ when: eq(task.status, "Late"), then: true }),
            })).ir.select[0]
        ).toMatchObject({ value: { expression: { value: { else: raw.literal(undefined) } } } });
        from({ task: "Task" })
            .groupBy(({ task }) => ({ status: task.status }))
            .select(({ task }) => ({
                // @ts-expect-error A row read in a group's value.
                v: caseWhen({ when: eq(task.status, "Done"), then: 1 }),
            }));
        // @ts-expect-error A condition is a boolean.
        caseWhen({ when: from, then: 1 });
        // The else comes last.
        expect(() =>
            // @ts-expect-error A branch after the else.
            caseWhen({ else: 0 }, { when: true, then: 1 })
        ).toThrow("caseWhen's { else } comes after every branch.");
    });

    it("include fields by condition with selectCase", () => {
        const tasks = query({ inputs: { expanded: o.boolean({}) } });
        const projects = tasks.from({ project: "Project" }).select(({ project, $inputs }) => ({
            id: project.id,
            ...selectCase(
                { when: eq(project.title, undefined), then: { untitled: true } },
                {
                    when: $inputs.expanded,
                    then: {
                        title: project.title,
                        // A nested query runs only when its branch holds.
                        tasks: from({ task: related(project, "tasks") }).select(({ task }) => ({
                            id: task.id,
                            ...selectCase({
                                when: ne(task.estimate, undefined),
                                then: { estimate: task.estimate },
                            }),
                        })),
                    },
                },
                { else: { title: project.title } }
            ),
        }));
        type Row = QueryResult<typeof projects>[number];
        expectTypeOf<Row>().toEqualTypeOf<
            | { id: string; untitled: true; title?: undefined; tasks?: undefined }
            | {
                  id: string;
                  title: string | undefined;
                  tasks: (
                      | { id: string; estimate: number | undefined }
                      | { id: string; estimate?: undefined }
                  )[];
                  untitled?: undefined;
              }
            | { id: string; title: string | undefined; untitled?: undefined; tasks?: undefined }
        >();
        expectTypeOf<QueryInputs<typeof projects>>().toEqualTypeOf<{ expanded: boolean }>();
        const select = projects.ir.select;
        expect(select[0]).toEqual(raw.selectField("id", raw.field("project", "id")));
        expect(select[1]).toMatchObject({
            kind: "selectCase",
            value: {
                branches: [
                    { select: [raw.selectField("untitled", raw.literal(true))] },
                    { condition: raw.input("expanded"), select: [{ kind: "field" }, { kind: "sub" }] },
                ],
                else: [raw.selectField("title", raw.field("project", "title"))],
            },
        });
        valid(compileQuery(projects).document);
        // A plain discriminant in each arm narrows the row, like a GraphQL union's __typename.
        const items = from({ task: "Task" }).select(({ task }) => ({
            id: task.id,
            ...selectCase(
                {
                    when: eq(task.status, "Done"),
                    then: {
                        kind: "done",
                        project: from({ project: related(task, "project") })
                            .select(({ project }) => ({ title: project.title }))
                            .first(),
                    },
                },
                { else: { kind: "open", estimate: task.estimate } }
            ),
        }));
        const narrow = (item: QueryResult<typeof items>[number]) => {
            if (item.kind === "done") {
                expectTypeOf(item.project).toEqualTypeOf<{ title: string | undefined } | undefined>();
                expectTypeOf(item.estimate).toEqualTypeOf<undefined>();
            } else {
                expectTypeOf(item.estimate).toEqualTypeOf<number | undefined>();
                expectTypeOf(item.project).toEqualTypeOf<undefined>();
            }
        };
        narrow;
        valid(compileQuery(items).document);
        // Spread cases combine: every arm of one with every arm of the other.
        const two = from({ task: "Task" }).select(({ task }) => ({
            id: task.id,
            ...selectCase({ when: eq(task.status, "Done"), then: { done: true } }),
            ...selectCase({ when: ne(task.estimate, undefined), then: { estimate: task.estimate } }),
        }));
        expect(two.ir.select.map((selection) => selection.kind)).toEqual([
            "field",
            "selectCase",
            "selectCase",
        ]);
        expectTypeOf<QueryResult<typeof two>>().toEqualTypeOf<
            (
                | { id: string; done: true; estimate: number | undefined }
                | { id: string; done: true; estimate?: undefined }
                | { id: string; done?: undefined; estimate: number | undefined }
                | { id: string; done?: undefined; estimate?: undefined }
            )[]
        >();
        // A condition's inputs are required even when its arms select only plain values.
        const flagged = (flag: Expr<boolean, never, { readonly flag: boolean }>) =>
            from({ task: "Task" }).select(() => ({ ...selectCase({ when: flag, then: { flagged: true } }) }));
        expectTypeOf<QueryInputs<ReturnType<typeof flagged>>>().toEqualTypeOf<{ flag: boolean }>();
        expect(
            () =>
                from({ task: "Task" }).select(({ task }) => ({
                    // @ts-expect-error A struct can't hold a selectCase.
                    nested: { ...selectCase({ when: eq(task.status, "Done"), then: { done: true } }) },
                })).ir
        ).toThrow("selectCase goes in a query's selection, not in a struct.");
        from({ task: "Task" })
            .groupBy(({ task }) => ({ status: task.status }))
            // @ts-expect-error A row read in a grouped selection's case.
            .select(({ task }) => ({
                ...selectCase({ when: eq(task.status, "Done"), then: { done: true } }),
            }));
    });

    it("bucket time in a time zone that can be an input", () => {
        const days = query({ inputs: { zone: o.string({}) } })
            .from({ task: "Task" })
            .groupBy(({ task, $inputs }) => ({
                day: timeBucket(task.createdAt, { unit: "day", timeZone: $inputs.zone }),
            }))
            .select(({ day }) => ({ day, count: count() }));
        expectTypeOf<QueryInputs<typeof days>>().toEqualTypeOf<{ zone: string }>();
        expect(days.ir.groupBy?.keys[0]?.expression).toEqual(
            raw.timeBucket(raw.field("task", "createdAt"), { unit: "day", timeZone: raw.input("zone") })
        );
        valid(compileQuery(days).document);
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
