import { Temporal } from "temporal-polyfill";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { Type, Expression } from "../ir/index.js";
import * as raw from "./ir.js";
import {
    add,
    literal,
    and,
    caseWhen,
    compileQuery,
    concat,
    count,
    eq,
    exists,
    gt,
    isTypedQuery,
    lt,
    map,
    max,
    ne,
    not,
    percentile,
    queryBuilder,
    related,
    selectCase,
    sum,
    timeBucket,
    type Expr,
    type FragmentData,
    type QueryInputs,
    type QueryResult,
} from "./index.js";
import type { OntologyIR, TypeDef } from "../ir/generated/types.js";
import type { attachment, date, timestamp } from "../utils/values.js";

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
        type: Type.struct({
            fields: [
                property("userId", Type.string({})),
                property(
                    "team",
                    Type.optional({ type: Type.struct({ fields: [property("id", Type.string({}))] }) })
                ),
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
            property("id", Type.string({})),
            property("status", Type.optional({ type: Type.string({}) })),
            property("estimate", Type.optional({ type: Type.double({}) })),
            property("projectId", Type.optional({ type: Type.string({}) })),
            property("labels", Type.optional({ type: Type.list({ elementType: Type.string({}) }) })),
            property("createdAt", Type.timestamp({})),
        ]),
        objectType("Project", [
            property("id", Type.string({})),
            property("title", Type.optional({ type: Type.string({}) })),
            property(
                "site",
                Type.optional({
                    type: Type.struct({
                        fields: [
                            property("city", Type.string({})),
                            property("zip", Type.optional({ type: Type.string({}) })),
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
            primaryKey: "id";
            properties: {
                id: string;
                status?: string;
                estimate?: number;
                projectId?: string;
                labels?: string[];
                createdAt: timestamp;
            };
        };
        Project: {
            primaryKey: "id";
            properties: { id: string; title?: string; site?: { city: string; zip?: string } };
        };
    };
    linkTypes: {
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
    it("composes typed fragments into ordinary projections without broadening their row type", () => {
        const label = query.fragment("Task", (task) => ({ name: task.status }));
        const card = query.fragment("Task", (task) => ({ key: task.id, label: label(task) }));
        type Data = FragmentData<typeof card>;
        expectTypeOf<Data>().toEqualTypeOf<{ key: string; label: { name: string | undefined } }>();
        const list = query.from({ task: "Task" }).select(({ task }) => ({ card: card(task) }));
        expectTypeOf<QueryResult<typeof list>>().toEqualTypeOf<{ card: Data }[]>();
        const inline = query
            .from({ task: "Task" })
            .select(({ task }) => ({ card: { key: task.id, label: { name: task.status } } }));
        expect(list.ir).toEqual(inline.ir);
        valid(compileQuery(list).document);
        const nested = query.from({ project: "Project" }).select(({ project }) => ({
            tasks: query
                .from({ task: related(project, "tasks") })
                .select(({ task }) => ({ card: card(task) })),
        }));
        valid(compileQuery(nested).document);
        // @ts-expect-error a Project is not a Task
        query.from({ project: "Project" }).select(({ project }) => ({ card: card(project) }));
        // @ts-expect-error a query must be selected at a query boundary
        query.fragment("Task", (task) => ({ children: query.from({ project: related(task, "project") }) }));
    });

    it("after(row) resolves the real primary key and nested sort fields without embedding unrelated properties", () => {
        type Directory = {
            objectTypes: {
                Team: {
                    primaryKey: "code";
                    properties: {
                        code: number;
                        site?: { address: string };
                        note: string;
                        key: string;
                        values: number[];
                    };
                };
            };
            actionTypes: {};
            functions: {};
        };
        const schema = { ...ir, objectTypes: [{ ...objectType("Team", []), primaryKey: "code" }] };
        const teams = queryBuilder<Directory>().from({ team: "Team" });
        const row = { code: 42, site: { address: "Broad" }, note: "omitted", key: "other", values: [8] };
        const page = teams
            .orderBy(({ team }) => team.site.address, "desc")
            .after(row)
            .limit(4);
        const { document } = compileQuery(page, { ir: schema });
        const remote = queryBuilder<Directory>("directory").from({ team: "Team" }).after(row);
        expect(compileQuery(remote, { ir, sources: { directory: schema } }).document.select[0]).toMatchObject(
            {
                value: {
                    query: {
                        from: { source: { ontology: "directory", objectType: "Team" } },
                        page: { after: { key: 42 } },
                    },
                },
            }
        );
        expect(() => compileQuery(remote, { ir: schema })).toThrow(/primary key/);
        expect(() => queryBuilder(" ")).toThrow(/non-empty/);
        expect(document.select[0]).toMatchObject({
            value: { query: { page: { after: { key: 42, values: ["Broad"] }, limit: 4 } } },
        });
        expect(JSON.stringify(document)).not.toContain("omitted");
        expect(() => compileQuery(page)).toThrow(/ir/);
        expect(() =>
            compileQuery(teams.orderBy(({ team }) => concat(team.key, "!")).after(row), { ir: schema })
        ).toThrow(/computed/);
        expect(() => compileQuery(teams.after({ ...row, code: NaN }), { ir: schema })).toThrow(/primary key/);
        expect(compileQuery(teams.after(row), { ir: schema }).document.select[0]).toMatchObject({
            value: { query: { page: { after: { key: 42, values: [] } } } },
        });
        // @ts-expect-error projected rows must provide an explicit cursor
        teams.after({ code: 42 });
    });
    it("resolves after(row) in a correlated query against the linked type", () => {
        const byProject = from({ task: "Task" }).select(({ task }) => ({
            project: from({ project: related(task, "project") })
                .orderBy(({ project }) => project.title)
                .after({ id: "p1", title: "Pine" }),
        }));
        const { document } = compileQuery(byProject, { ir });
        valid(document);
        expect(document.select[0]).toMatchObject({
            value: {
                query: {
                    select: [{ value: { query: { page: { after: { key: "p1", values: ["Pine"] } } } } }],
                },
            },
        });
    });
    it("continues a source order without leaking the cursor into the original query", () => {
        const tasks = from({ task: "Task" })
            .orderBy(({ task }) => task.status, "desc", "last")
            .where(({ task }) => ne(task.status, "Archived"))
            .orderBy(({ task }) => task.estimate)
            .limit(5);
        const values: [string, number] = ["Open", 2];
        const next = tasks.afterCursor({ values, key: "t42" }).select(({ task }) => ({ id: task.id }));
        values[0] = "New";
        expect(next.ir.page).toEqual({ limit: 5, after: { values: ["Open", 2], key: "t42" } });
        expect(tasks.select(() => ({})).ir.page).toEqual({ limit: 5 });
        valid(compileQuery(next).document);
        valid(compileQuery(from({ task: "Task" }).afterCursor({ values: [], key: "key" })).document);
        // @ts-expect-error Each explicit order contributes one cursor value
        tasks.afterCursor({ values: ["Open"], key: "t42" });
        // @ts-expect-error Tuple order and types follow orderBy
        tasks.afterCursor({ values: [2, "Open"], key: "t42" });
        const continued = tasks.afterCursor({ values: ["Open", undefined], key: "t1" });
        expect(() => compileQuery(continued.offset(0))).toThrow(/offset/);
        expect(() => compileQuery(continued.orderBy(({ task }) => task.id))).toThrow(/orderBy/);
        expect(
            () => continued.groupBy(({ task }) => ({ s: task.status })).select(({ s }) => ({ s })).ir
        ).toThrow(/grouping/);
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

    it("filter by whether related or correlated rows exist", () => {
        const linked = from({ task: "Task" }).where(({ task }) =>
            exists(
                from({ project: related(task, "project") }).where(({ project }) =>
                    eq(project.title, "Launch")
                )
            )
        );
        const correlated = from({ task: "Task" }).where(({ task }) =>
            exists(from({ project: "Project" }).where(({ project }) => eq(project.id, task.projectId)))
        );
        const { document } = compileQuery({ linked, correlated });
        // Only the outer query returns whole rows; EXISTS selects nothing.
        const tasks = (where: raw.Query["where"]): raw.Query => ({
            from: { source: { objectType: "Task" }, binding: "task" },
            where,
            select: [raw.selectField("~row", raw.local("task"))],
        });
        expect(document).toEqual({
            select: [
                raw.sub(
                    "linked",
                    tasks(
                        raw.exists({
                            from: { source: raw.related(raw.local("task"), "project"), binding: "project" },
                            where: raw.eq(raw.field("project", "title"), raw.literal("Launch")),
                            select: [],
                        })
                    )
                ),
                raw.sub(
                    "correlated",
                    tasks(
                        raw.exists({
                            from: { source: { objectType: "Project" }, binding: "project" },
                            where: raw.eq(raw.field("project", "id"), raw.field("task", "projectId")),
                            select: [],
                        })
                    )
                ),
            ],
        });
        valid(document);
        expectTypeOf<QueryResult<typeof linked>>().toEqualTypeOf<
            TrackerOntology["objectTypes"]["Task"]["properties"][]
        >();
        expectTypeOf<QueryInputs<typeof linked>>().toBeNever();

        // It is a boolean wherever a row is read, at any depth, and composes with other conditions.
        const projects = from({ project: "Project" }).select(({ project }) => ({
            id: project.id,
            open: not(
                exists(
                    from({ task: related(project, "tasks") }).where(({ task }) =>
                        and(
                            eq(task.status, "Done"),
                            exists(
                                from({ other: "Task" }).where(({ other }) =>
                                    and(eq(other.projectId, project.id), ne(other.id, task.id))
                                )
                            )
                        )
                    )
                )
            ),
        }));
        const counts = from({ task: "Task" })
            .groupBy(({ task }) => ({
                assigned: exists(from({ project: related(task, "project") })),
            }))
            .select(({ assigned, task }) => ({
                assigned,
                titled: count({
                    where: exists(
                        from({ project: related(task, "project") }).where(({ project }) =>
                            ne(project.title, undefined)
                        )
                    ),
                }),
            }));
        valid(compileQuery({ projects, counts }).document);
        expectTypeOf<QueryResult<{ projects: typeof projects; counts: typeof counts }>>().toEqualTypeOf<{
            projects: { id: string; open: boolean }[];
            counts: { assigned: boolean; titled: number }[];
        }>();
    });

    it("require the inputs an exists query reads", () => {
        const projects = query({ inputs: { title: Type.string({}) } });
        const tasks = query({ inputs: { status: Type.string({}) } })
            .from({ task: "Task" })
            .where(({ task, $inputs }) =>
                and(
                    eq(task.status, $inputs.status),
                    exists(
                        projects
                            .from({ project: related(task, "project") })
                            .where(({ project, $inputs }) => eq(project.title, $inputs.title))
                    )
                )
            );
        expectTypeOf<QueryInputs<typeof tasks>>().toEqualTypeOf<{ status: string; title: string }>();
        const { document } = compileQuery(tasks);
        expect(document.inputs?.map(({ name }) => name)).toEqual(["status", "title"]);
        valid(document);
        const clash = query({ inputs: { title: Type.double({}) } })
            .from({ task: "Task" })
            .where(({ task }) => exists(projects.from({ project: related(task, "project") })));
        expect(() => compileQuery(clash)).toThrow('Input "title" is declared with two different types.');
    });

    it("compile exists in an entity document, as pins and policy grants read", () => {
        const tasks = from({ task: "Task" }).where(({ task }) =>
            exists(from({ project: related(task, "project") }))
        );
        const issues = (document: raw.QueryDocument) =>
            raw.validateQueryDocument(ir, document, { mode: "entity" }).map((issue) => issue.message);
        expect(issues(compileQuery(tasks, { entityMode: true }).document)).toEqual([]);
        // A query that selects an object's own properties is the same document in both modes.
        const selected = tasks.select(({ task }) => ({ id: task.id }));
        const { document } = compileQuery(selected);
        expect(document).toEqual(compileQuery(selected, { entityMode: true }).document);
        expect(issues(document)).toEqual([]);
        // An unselected query's projection document returns whole rows, so it names no entity.
        expect(issues(compileQuery(tasks).document)).toEqual([
            "Entity selections must preserve the source property name and binding.",
        ]);
    });

    it("carry a hint for which side of a link to read first, and nothing else", () => {
        const tasks = (flip?: boolean) =>
            from({ task: "Task" }).where(({ task }) =>
                exists(
                    from({ project: related(task, "project") }).where(({ project }) =>
                        eq(project.title, "Launch")
                    ),
                    { flip }
                )
            );
        const hinted = (flip: boolean) => {
            const { document } = compileQuery(tasks(flip));
            valid(document);
            expect(document).toMatchObject({
                select: [{ value: { query: { where: { kind: "exists", value: { flip } } } } }],
            });
            return document;
        };
        const planned = compileQuery(tasks()).document;
        valid(planned);
        // Left to the planner, the document has no hint at all.
        expect(JSON.stringify(planned)).not.toContain("flip");
        for (const flip of [true, false]) {
            const { flip: _, ...rest } = (
                hinted(flip).select[0] as Extract<raw.QuerySelection, { kind: "sub" }>
            ).value.query.where!.value as raw.ExistsExpression;
            expect(rest).toEqual(
                (planned.select[0] as Extract<raw.QuerySelection, { kind: "sub" }>).value.query.where!
                    .value as raw.ExistsExpression
            );
        }
        // @ts-expect-error The hint is a boolean.
        expectTypeOf(exists).toBeCallableWith(from({ project: "Project" }), { flip: "related" });
    });

    it("reject exists over results, outside a row, and under an enclosing row's name", () => {
        const tasks = from({ task: "Task" });
        const groups = tasks.groupBy(({ task }) => ({ status: task.status }));
        const invalid = [
            // @ts-expect-error Groups are not rows.
            () => exists(groups),
            // @ts-expect-error An aggregate always has one row.
            () => exists(tasks.aggregate(() => ({ count: count() }))),
            // @ts-expect-error Existence takes a row query before projection.
            () => exists(tasks.select(({ task }) => ({ id: task.id }))),
            // @ts-expect-error A selected first row is a result.
            () => exists(tasks.first()),
            // @ts-expect-error A string is an object type name.
            () => exists("Task"),
        ];
        for (const predicate of invalid) expect(predicate).toThrow("Pass a row query to exists");
        // @ts-expect-error It reads the row around it, which a group's value can't.
        groups.select(({ task }) => ({ assigned: exists(from({ p: related(task, "project") })) }));
        // @ts-expect-error It is a boolean.
        tasks.where(({ task }) => eq(exists(from({ p: related(task, "project") })), "yes"));
        // Expressions don't know the query around them, so validation rejects a reused name.
        const reused = tasks.where(({ task }) =>
            exists(from({ task: "Task" }).where(({ task: other }) => eq(other.projectId, task.projectId)))
        );
        expect(
            raw.validateQueryDocument(ir, compileQuery(reused).document).map((issue) => issue.message)
        ).toEqual(["Query binding is empty or shadows an ancestor binding."]);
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
                Expression.struct({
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
                Expression.map({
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
        const tasks = query({ inputs: { status: Type.string({}), minimum: Type.double({}) } });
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
        const site = query({ inputs: { city: Type.optional({ type: Type.string({}) }) } })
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
            { name: "status", displayName: "status", type: Type.string({}) },
            { name: "minimum", displayName: "minimum", type: Type.double({}) },
        ];
        expect(compileQuery(unread).document.inputs).toEqual(declared);
        expect(compileQuery(outer).document.inputs).toEqual([
            { name: "city", displayName: "city", type: Type.optional({ type: Type.string({}) }) },
        ]);
        const { document } = compileQuery({ open });
        expect(document.inputs).toEqual(declared);
        expect(JSON.stringify(open.ir.where)).toContain(JSON.stringify(raw.input("status")));
        valid(document);
        const plain = from({ task: "Task" }).select(({ task }) => ({ id: task.id }));
        expectTypeOf<QueryInputs<typeof plain>>().toBeNever();
        const clash = query({ inputs: { status: Type.double({}) } })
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
                Expression.struct({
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
            tasks: query({ inputs: { status: Type.string({}) } })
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
        expectTypeOf<QueryResult<typeof tasks>>().toEqualTypeOf<
            TrackerOntology["objectTypes"]["Task"]["properties"][]
        >();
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
            projects: { id: string; tasks: TrackerOntology["objectTypes"]["Task"]["properties"][] }[];
            lead: TrackerOntology["objectTypes"]["Task"]["properties"] | undefined;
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
        const tasks = query({ inputs: { expanded: Type.boolean({}) } });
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
        const days = query({ inputs: { zone: Type.string({}) } })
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

it("arithmetic on required numeric parameters can populate a required field", () => {
    expectTypeOf(add(literal(2), 1)).toEqualTypeOf<Expr<number>>();
    const optional = literal<number | undefined>(2);
    expectTypeOf(add(optional, 1)).toEqualTypeOf<Expr<number | undefined>>();
    expectTypeOf(add(1, optional)).toEqualTypeOf<Expr<number | undefined>>();
});

it("compiles queries and expressions from separate copies of the builder", async () => {
    // An app and its SDK can load independent bundles in the same browser.
    vi.resetModules();
    const other = await import("./index.js");
    expect(other.queryBuilder).not.toBe(queryBuilder);
    const build = (api: Pick<typeof other, "queryBuilder" | "eq">) => {
        const tasks = api.queryBuilder<TrackerOntology>()({ inputs: { status: Type.string({}) } });
        return tasks
            .from({ task: "Task" })
            .where(({ task, $inputs }) => eq(task.status, $inputs.status))
            .select(({ task }) => ({
                id: task.id,
                ...selectCase({ when: api.eq(task.status, "Done"), then: { done: true } }),
                projects: from({ project: related(task, "project") }),
            }));
    };
    const app = build(other);
    expect(isTypedQuery(app)).toBe(true);
    expect(isTypedQuery({ app })).toBe(true);
    const single = compileQuery(app);
    expect(single.single).toBe(true);
    expect(single.document).toEqual(compileQuery(build({ queryBuilder, eq })).document);
    const { document } = compileQuery({ app });
    valid(document);
    expect(isTypedQuery(document)).toBe(false);
    expect(isTypedQuery({ ...app })).toBe(false);
    type WithFile = TrackerOntology & {
        objectTypes: { File: { primaryKey: "id"; properties: { id: string; data: attachment } } };
    };
    const files = queryBuilder<WithFile>()
        .from({ file: "File" })
        .select(({ file }) => ({
            preview: other.ensureContent(other.slice(file.data, { length: 64 })),
        }));
    expect(files.ir.select).toMatchObject([{ value: { name: "preview", ensureContent: true } }]);
});

it("keeps both conditional selections when two independent bundles contribute their first case", async () => {
    vi.resetModules();
    const a = await import("./index.js");
    vi.resetModules();
    const b = await import("./index.js");
    const q = from({ task: "Task" }).select(({ task }) => ({
        ...a.selectCase({ when: eq(task.status, "Done"), then: { done: true } }),
        ...b.selectCase({ when: ne(task.estimate, undefined), then: { estimate: task.estimate } }),
    }));
    expect(q.ir.select.map((item) => item.kind)).toEqual(["selectCase", "selectCase"]);
    valid(compileQuery(q).document);
});
