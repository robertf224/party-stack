import { schema as s } from "@party-stack/ontology-spec";
import { updateObject } from "@party-stack/ontology-spec/program";
import { cast, queryBuilder } from "@party-stack/ontology-spec/query";
import {
    implementation,
    buildModule,
    generateMigration,
    compileUpgradePlan,
    previewMigration,
} from "../module.js";
export const original = s.ontology({
    objectTypes: {
        Task: s.objectType({ properties: { id: s.string(), priority: s.string() }, primaryKey: "id" }),
    },
    actionTypes: ({ createObject, objectReference }) => ({
        create: s.actionType({
            parameters: { id: s.string(), priority: s.string() },
            program: ({ id, priority }) => [createObject("Task", { id, priority })],
        }),
        edit: s.actionType({
            parameters: { task: objectReference("Task"), priority: s.string() },
            program: ({ task, priority }) => [updateObject(task, { priority })],
        }),
    }),
});
export const first = buildModule(implementation({ ontology: original }));
export const revised = s.ontology({
    objectTypes: {
        Task: s.objectType({
            properties: { id: s.string(), priority: s.integer(), pinned: s.boolean() },
            primaryKey: "id",
        }),
    },
    actionTypes: ({ createObject, objectReference }) => ({
        create: s.actionType({
            parameters: { id: s.string(), priority: s.integer() },
            program: ({ id, priority }) => [createObject("Task", { id, priority, pinned: false })],
        }),
        edit: s.actionType({
            parameters: { task: objectReference("Task"), priority: s.integer() },
            program: ({ task, priority }) => [updateObject(task, { priority })],
        }),
    }),
    functions: {
        label: s.functionSignature({ parameters: { priority: s.integer() }, returnType: s.string() }),
    },
});

const query = queryBuilder<typeof original.Type>();
const project = query.fragment("Task", (t) => ({
    id: t.id,
    priority: cast(t.priority, "integer"),
    pinned: false,
}));
const migration = generateMigration(first.manifest, revised, {
    objects: { Task: project },
    actions: {
        create: (p) => ({ id: p.id, priority: cast(p.priority, "integer") }),
        edit: (p) => ({ task: p.task, priority: cast(p.priority, "integer") }),
    },
});

export const tasks = implementation({
    ontology: revised,
    migrations: [migration],
    functions: { label: { javascript: 'export function label({priority}) { return "P" + priority; }' } },
    indexes: ({ ordered }) => ({ byPriority: ordered("Task", (t) => [t.priority, t.id]) }),
});
export const second = buildModule(tasks);
export const preview = previewMigration(
    compileUpgradePlan(second.manifest, first.manifest).steps[0]!,
    "Task",
    {
        limit: 10,
    }
);
export const oldTasks = query.from({ t: "Task" });
export const newTasks = queryBuilder<typeof revised.Type>().from({ t: "Task" });
