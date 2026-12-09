/** A small, made-up tracker ontology and scenario for the package's tests. */
import { o } from "@party-stack/ontology-spec";
import type { Scenario } from "./scenario.js";
import type { OntologyIR } from "@party-stack/ontology-spec";

const text = (name: string) => ({ name, displayName: name, type: o.string({}) });
const optionalText = (name: string) => ({
    name,
    displayName: name,
    type: o.optional({ type: o.string({}) }),
});

export const ir: OntologyIR = {
    types: [],
    objectTypes: [
        {
            name: "Project",
            displayName: "Project",
            pluralDisplayName: "Projects",
            primaryKey: "projectId",
            properties: [text("projectId"), text("name")],
        },
        {
            name: "Person",
            displayName: "Person",
            pluralDisplayName: "People",
            primaryKey: "personId",
            properties: [text("personId"), text("name")],
        },
        {
            name: "Task",
            displayName: "Task",
            pluralDisplayName: "Tasks",
            primaryKey: "taskId",
            properties: [
                text("taskId"),
                text("title"),
                text("status"),
                optionalText("projectId"),
                optionalText("assigneeId"),
                { name: "points", displayName: "points", type: o.optional({ type: o.integer({}) }) },
            ],
        },
    ],
    linkTypes: [
        {
            source: { objectType: "Task", name: "tasks", displayName: "Tasks" },
            target: { objectType: "Project", name: "project", displayName: "Project" },
            foreignKey: "projectId",
            cardinality: "many",
        },
        {
            source: { objectType: "Task", name: "assignedTasks", displayName: "Assigned tasks" },
            target: { objectType: "Person", name: "assignee", displayName: "Assignee" },
            foreignKey: "assigneeId",
            cardinality: "many",
        },
    ],
    actionTypes: [
        {
            name: "completeTask",
            displayName: "Complete task",
            parameters: [
                { name: "task", displayName: "Task", type: o.objectReference({ objectType: "Task" }) },
            ],
            logic: [
                {
                    kind: "updateObject",
                    value: {
                        object: { name: "task" },
                        values: [{ property: ["status"], value: o.Expression.literal({ value: "done" }) }],
                    },
                },
            ],
        },
    ],
    functions: [],
};

export type FixtureOntology = {
    objectTypes: {
        Project: { projectId: string; name: string };
        Person: { personId: string; name: string };
        Task: {
            taskId: string;
            title: string;
            status: string;
            projectId?: string;
            assigneeId?: string;
            points?: number;
        };
    };
    links: {
        Task: {
            project: { objectType: "Project"; cardinality: "one" };
            assignee: { objectType: "Person"; cardinality: "one" };
        };
        Project: { tasks: { objectType: "Task"; cardinality: "many" } };
        Person: { assignedTasks: { objectType: "Task"; cardinality: "many" } };
    };
    actionTypes: { completeTask: { parameters: { task: string }; returnType: void } };
    functions: Record<never, never>;
};

export const scenario: Scenario = {
    clock: "2026-12-01T12:00:00Z",
    ontologies: {
        "": {
            ir,
            objects: {
                Project: [
                    { projectId: "p1", name: "Apollo" },
                    { projectId: "p2", name: "Borealis" },
                ],
                Person: [
                    { personId: "u1", name: "Ada" },
                    { personId: "u2", name: "Grace" },
                ],
                Task: [
                    {
                        taskId: "t1",
                        title: "Draft plan",
                        status: "open",
                        projectId: "p1",
                        assigneeId: "u1",
                        points: 3,
                    },
                    {
                        taskId: "t2",
                        title: "Review plan",
                        status: "open",
                        projectId: "p1",
                        assigneeId: "u2",
                        points: 2,
                    },
                    {
                        taskId: "t3",
                        title: "Ship it",
                        status: "done",
                        projectId: "p1",
                        assigneeId: "u1",
                        points: 5,
                    },
                    { taskId: "t4", title: "Kickoff", status: "open", projectId: "p2", points: 1 },
                ],
            },
        },
    },
};
