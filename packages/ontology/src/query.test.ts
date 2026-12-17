import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { o } from "@party-stack/ontology-spec";
import { count, eq, map, concat, queryBuilder, related, sum } from "@party-stack/ontology-spec/query";
import * as q from "@party-stack/ontology-spec/query/ir";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { MemoryRuntime, Runtimes } from "@party-stack/runtime";
import { Effect, Layer } from "effect";
import { expect, expectTypeOf, test } from "vite-plus/test";
import { createOntologyClient } from "./client.js";
import { createLiveOntology } from "./live/LiveOntology.js";
import { localClient } from "./local.js";
import type { OntologyIR } from "@party-stack/ontology-spec";

const ir: OntologyIR = {
    types: [],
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
        {
            name: "Task",
            displayName: "Task",
            pluralDisplayName: "Tasks",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: o.string({}) },
                { name: "status", displayName: "Status", type: o.string({}) },
                { name: "points", displayName: "Points", type: o.optional({ type: o.double({}) }) },
                { name: "projectId", displayName: "Project", type: o.optional({ type: o.string({}) }) },
                {
                    name: "labels",
                    displayName: "Labels",
                    type: o.optional({ type: o.list({ elementType: o.string({}) }) }),
                },
            ],
        },
        {
            name: "Project",
            displayName: "Project",
            pluralDisplayName: "Projects",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: o.string({}) },
                {
                    name: "site",
                    displayName: "Site",
                    type: o.optional({
                        type: o.struct({
                            fields: [{ name: "city", displayName: "City", type: o.string({}) }],
                        }),
                    }),
                },
            ],
        },
    ],
};
type TasksOntology = {
    objectTypes: {
        Task: { id: string; status: string; points?: number; projectId?: string; labels?: string[] };
        Project: { id: string; site?: { city: string } };
    };
    links: {
        Task: { project: { objectType: "Project"; cardinality: "one" } };
        Project: { tasks: { objectType: "Task"; cardinality: "many" } };
    };
    actionTypes: {};
    functions: {};
};

test("LiveOntology.query runs a grouped query once through its server, without syncing rows", async () => {
    const server = Effect.gen(function* () {
        const platform = yield* Layer.build(Runtimes.layer(MemoryRuntime.layer));
        const backend = yield* makeOwnedBackend({
            namespace: "query",
            ir,
            tables: yield* Memory.make(),
            mutators: {},
        });
        yield* backend.storage.transaction((tx) =>
            Effect.forEach(
                [
                    { id: "a", status: "open", points: 1, projectId: "p", labels: ["ui", "bug"] },
                    { id: "b", status: "open", points: 5, projectId: "p" },
                    { id: "c", status: "done", points: 2, projectId: "q" },
                    { id: "d", status: "done" },
                ],
                (task) => tx.put("Task", task)
            )
        );
        yield* backend.storage.transaction((tx) =>
            Effect.forEach([{ id: "p", site: { city: "Oslo" } }, { id: "q" }], (project) =>
                tx.put("Project", project)
            )
        );
        return yield* makeOntologyServer({
            enableRealtime: true,
            replicas: {},
            routes: {
                tasks: {
                    kind: "replica",
                    definition: { kind: "static", ir },
                    backend,
                    dangerouslyAllowInternalAccess: true,
                },
            },
        }).pipe(Effect.provideContext(platform));
    });
    const client = await createOntologyClient(localClient(server));
    try {
        const live = await createLiveOntology({ client, ontology: "tasks" });
        try {
            const result = await live.query(
                {
                    inputs: [{ name: "minimum", displayName: "minimum", type: o.double({}) }],
                    select: [
                        q.sub("byStatus", {
                            from: { source: { objectType: "Task" }, binding: "t" },
                            groupBy: {
                                binding: "g",
                                keys: [{ name: "status", expression: q.field("t", "status") }],
                            },
                            orderBy: [{ expression: q.field("g", "status") }],
                            select: [
                                q.selectField("status", q.field("g", "status")),
                                q.selectField("count", q.count()),
                                q.selectField("points", q.sum(q.field("t", "points"))),
                                q.selectField(
                                    "large",
                                    q.count(undefined, {
                                        where: q.gte(q.field("t", "points"), q.input("minimum")),
                                    })
                                ),
                            ],
                        }),
                    ],
                },
                { inputs: { minimum: 2 } }
            );
            expect(result).toEqual({
                byStatus: [
                    { status: "done", count: 2, points: 2, large: 1 },
                    { status: "open", count: 2, points: 6, large: 1 },
                ],
            });
            const query = queryBuilder<TasksOntology>();
            const { from } = query;
            const choices = query({ inputs: { state: o.string({}) } })
                .from({ task: "Task" })
                .where(({ task, $inputs }) => eq(task.status, $inputs.state))
                .distinct(({ task }) => task.points)
                .limit(1);
            // The open tasks have two values; the limit keeps the first.
            const points = await live.query(choices, { inputs: { state: "open" } });
            expect(points).toEqual([1]);
            expectTypeOf(points).toEqualTypeOf<(number | undefined)[]>();
            // @ts-expect-error A distinct read still requires the inputs declared by the filter.
            await expect(live.query(choices)).rejects.toMatchObject({ kind: "InvalidRequest" });
            expect(
                await live.query(
                    from({ task: "Task" }).distinct(({ task }) => task.points, { direction: "desc" })
                )
            ).toEqual([5, 2, 1, undefined]);
            const batch = await live.query(
                {
                    choices,
                    statuses: from({ task: "Task" }).distinct(({ task }) => task.status),
                    projects: from({ project: "Project" })
                        .orderBy(({ project }) => project.id)
                        .select(({ project }) => ({
                            id: project.id,
                            points: from({ task: related(project, "tasks") }).distinct(
                                ({ task }) => task.points
                            ),
                        })),
                    summary: from({ task: "Task" }).aggregate(() => ({ total: count() })),
                },
                { inputs: { state: "open" } }
            );
            expectTypeOf(batch.statuses).toEqualTypeOf<string[]>();
            expect(batch).toEqual({
                choices: [1],
                statuses: ["done", "open"],
                projects: [
                    { id: "p", points: [1, 5] },
                    { id: "q", points: [2] },
                ],
                summary: { total: 4 },
            });
            const totals = await live.query({
                totals: from({ task: "Task" }).aggregate(({ task }) => ({
                    count: count(),
                    points: sum(task.points),
                    done: count({ where: eq(task.status, "done") }),
                })),
                projects: from({ project: "Project" })
                    .orderBy(({ project }) => project.id)
                    .select(({ project }) => ({
                        id: project.id,
                        city: project.site.city,
                        tasks: from({ task: related(project, "tasks") }).aggregate(() => ({
                            count: count(),
                        })),
                    })),
            });
            expectTypeOf(totals).toEqualTypeOf<{
                totals: { count: number; points: number | undefined; done: number };
                projects: { id: string; city: string | undefined; tasks: { count: number } }[];
            }>();
            expect(totals).toEqual({
                totals: { count: 4, points: 8, done: 2 },
                projects: [
                    { id: "p", city: "Oslo", tasks: { count: 2 } },
                    { id: "q", city: undefined, tasks: { count: 1 } },
                ],
            });
            // A single query resolves to its rows; its inputs are declared by the document it runs as.
            const byStatus = query({ inputs: { status: o.string({}) } })
                .from({ task: "Task" })
                .where(({ task, $inputs }) => eq(task.status, $inputs.status))
                .orderBy(({ task }) => task.id)
                .select(({ task }) => ({
                    id: task.id,
                    tags: map({ label: task.labels }, ({ label }) => concat("#", label)),
                    project: from({ project: related(task, "project") })
                        .select(({ project }) => ({ id: project.id }))
                        .first(),
                }));
            const open = await live.query(byStatus, { inputs: { status: "open" } });
            // @ts-expect-error The query reads an input, so its value is required.
            await expect(live.query(byStatus)).rejects.toThrow();
            // @ts-expect-error The input is a string.
            void live.query(byStatus, { inputs: { status: 1 } }).catch(() => undefined);
            expectTypeOf(open).toEqualTypeOf<
                { id: string; tags: string[] | undefined; project: { id: string } | undefined }[]
            >();
            expect(open).toEqual([
                { id: "a", tags: ["#ui", "#bug"], project: { id: "p" } },
                { id: "b", tags: undefined, project: { id: "p" } },
            ]);
            // Without a selection, a query returns whole objects, nested ones included.
            const whole = await live.query({
                done: from({ task: "Task" })
                    .where(({ task }) => eq(task.status, "done"))
                    .orderBy(({ task }) => task.id),
                project: from({ project: "Project" })
                    .where(({ project }) => eq(project.id, "p"))
                    .select(({ project }) => ({
                        site: project.site,
                        tasks: from({ task: related(project, "tasks") }).orderBy(({ task }) => task.id),
                    }))
                    .first(),
            });
            expectTypeOf(whole.done).toEqualTypeOf<TasksOntology["objectTypes"]["Task"][]>();
            expect(whole).toEqual({
                done: [
                    { id: "c", status: "done", points: 2, projectId: "q" },
                    { id: "d", status: "done" },
                ],
                project: {
                    site: { city: "Oslo" },
                    tasks: [
                        { id: "a", status: "open", points: 1, projectId: "p", labels: ["ui", "bug"] },
                        { id: "b", status: "open", points: 5, projectId: "p" },
                    ],
                },
            });
            // One-shot: the query installs nothing in the view's replica.
            const cached = await Effect.runPromise(
                live.replica.readSubset({ from: { source: { objectType: "Task" }, binding: "t" } })
            );
            expect(cached).toEqual([]);
        } finally {
            await live.cleanup();
        }
    } finally {
        await client.cleanup();
    }
});
