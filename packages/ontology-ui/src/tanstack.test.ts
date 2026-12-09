import { count, eq, queryBuilder, related, sum } from "@party-stack/ontology-spec/query";
import { createLiveQueryCollection } from "@tanstack/db";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { ir, scenario } from "./fixtures.test-support.js";
import { openScenario } from "./scenario.js";
import { compileQuery } from "./tanstack.js";
import type { FixtureOntology } from "./fixtures.test-support.js";
import type { OpenScenario } from "./scenario.js";
import type { Query } from "@party-stack/ontology-spec";
import type { AnyTypedQuery } from "@party-stack/ontology-spec/query";

const query = queryBuilder<FixtureOntology>();
let world: OpenScenario;
beforeAll(async () => {
    world = await openScenario(scenario);
});
afterAll(() => world.cleanup());

/** A row without TanStack DB's virtual `$` fields, at any depth. */
const plain = (value: any): any =>
    Array.isArray(value)
        ? value.map(plain)
        : value && typeof value === "object"
          ? Object.fromEntries(
                Object.entries(value)
                    .filter(([k]) => !k.startsWith("$"))
                    .map(([k, v]) => [k, plain(v)])
            )
          : value;
const run = async (typed: AnyTypedQuery, inputs: Record<string, unknown> = {}) => {
    const root = (typed as { ir: Query }).ir;
    const live = world.ontologies[""]!;
    const collection = createLiveQueryCollection({
        query: compileQuery(root, {
            ontologies: { "": ir },
            collection: (_, objectType) => live.objects[objectType]!,
            inputs,
        }),
    });
    await collection.toArrayWhenReady();
    const rows = collection.toArray.map(plain);
    await collection.cleanup();
    return rows;
};

describe("compileQuery", () => {
    test("filters, orders and pages", async () => {
        const rows = await run(
            query
                .from({ task: "Task" })
                .where(({ task }) => eq(task.status, "open"))
                .orderBy(({ task }) => task.title, "desc")
                .limit(2)
                .select(({ task }) => ({ id: task.taskId, title: task.title }))
        );
        expect(rows).toEqual([
            { id: "t2", title: "Review plan" },
            { id: "t4", title: "Kickoff" },
        ]);
    });

    test("joins to-one links and nests to-many links", async () => {
        const rows = await run(
            query
                .from({ project: "Project" })
                .orderBy(({ project }) => project.name)
                .select(({ project }) => ({
                    name: project.name,
                    open: query
                        .from({ task: related(project, "tasks") })
                        .orderBy(({ task }) => task.title)
                        .select(({ task }) => ({ title: task.title })),
                }))
        );
        expect(rows).toEqual([
            {
                name: "Apollo",
                open: [{ title: "Draft plan" }, { title: "Review plan" }, { title: "Ship it" }],
            },
            { name: "Borealis", open: [{ title: "Kickoff" }] },
        ]);
        const tasks = await run(
            query
                .from({ task: "Task" })
                .orderBy(({ task }) => task.taskId)
                .select(({ task }) => ({
                    id: task.taskId,
                    assignee: query
                        .from({ person: related(task, "assignee") })
                        .select(({ person }) => ({ name: person.name }))
                        .first(),
                }))
        );
        expect(tasks.map((row) => [row.id, row.assignee?.name])).toEqual([
            ["t1", "Ada"],
            ["t2", "Grace"],
            ["t3", "Ada"],
            ["t4", undefined],
        ]);
    });

    test("groups with aggregates, filtered aggregates and ordering by a measure", async () => {
        const rows = await run(
            query
                .from({ task: "Task" })
                .groupBy(({ task }) => ({ status: task.status }))
                .orderBy(() => count(), "desc")
                .select(({ status, task }) => ({ status, tasks: count(), points: sum(task.points) }))
        );
        expect(rows).toEqual([
            { status: "open", tasks: 3, points: 6 },
            { status: "done", tasks: 1, points: 5 },
        ]);
        const [totals] = await run(
            query.from({ task: "Task" }).aggregate(({ task }) => ({
                total: count(),
                open: count({ where: eq(task.status, "open") }),
            }))
        );
        expect(totals).toEqual({ total: 4, open: 3 });
    });

    test("nests an aggregate per row", async () => {
        const rows = await run(
            query
                .from({ project: "Project" })
                .orderBy(({ project }) => project.name)
                .select(({ project }) => ({
                    name: project.name,
                    stats: query.from({ task: related(project, "tasks") }).aggregate(({ task }) => ({
                        total: count(),
                        done: count({ where: eq(task.status, "done") }),
                    })),
                }))
        );
        expect(rows).toEqual([
            { name: "Apollo", stats: { total: 3, done: 1 } },
            { name: "Borealis", stats: { total: 1, done: 0 } },
        ]);
    });

    test("reads inputs as values", async () => {
        const rows = await run(
            query({ inputs: { status: { kind: "string", value: {} } } })
                .from({ task: "Task" })
                .where(({ task, $inputs }) => eq(task.status, $inputs.status))
                .select(({ task }) => ({ id: task.taskId })),
            { status: "done" }
        );
        expect(rows).toEqual([{ id: "t3" }]);
    });
});
