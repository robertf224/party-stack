import { inputPath, o, schema as s } from "@party-stack/ontology-spec";
import { cast, queryBuilder } from "@party-stack/ontology-spec/query";
import { defineModule, buildModule, generateMigration, planUpgrade, previewMigration } from "../module.js";

const field = (name: string) => ({ property: [name], value: inputPath(name) });
export const original = s.ontology({
    objects: { Task: s.objectType({ id: s.string(), priority: s.string() }, { primaryKey: "id" }) },
    actions: {
        create: s.action(
            { id: s.string(), priority: s.string() },
            {
                logic: [
                    {
                        kind: "createObject",
                        value: { objectType: "Task", values: [field("id"), field("priority")] },
                    },
                ],
            }
        ),
        edit: s.action(
            { task: s.reference("Task"), priority: s.string() },
            {
                logic: [
                    {
                        kind: "updateObject",
                        value: { object: { name: "task" }, values: [field("priority")] },
                    },
                ],
            }
        ),
    },
});
export const first = buildModule(defineModule({ ontology: original }));
export const revised = s.ontology({
    objects: {
        Task: s.objectType(
            { id: s.string(), priority: s.integer(), pinned: s.boolean() },
            { primaryKey: "id" }
        ),
    },
    actions: {
        create: s.action(
            { id: s.string(), priority: s.integer() },
            {
                logic: [
                    {
                        kind: "createObject",
                        value: {
                            objectType: "Task",
                            values: [
                                field("id"),
                                field("priority"),
                                { property: ["pinned"], value: o.Expression.literal({ value: false }) },
                            ],
                        },
                    },
                ],
            }
        ),
        edit: s.action(
            { task: s.reference("Task"), priority: s.integer() },
            {
                logic: [
                    {
                        kind: "updateObject",
                        value: { object: { name: "task" }, values: [field("priority")] },
                    },
                ],
            }
        ),
    },
    functions: { label: s.fn({ priority: s.integer() }, { returnType: s.string() }) },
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

export const tasks = defineModule({
    ontology: revised,
    migrations: [migration],
    functions: { label: { javascript: 'export function label({priority}) { return "P" + priority; }' } },
    indexes: [{ name: "byPriority", kind: "ordered", objectType: "Task", properties: ["priority", "id"] }],
});
export const second = buildModule(tasks);
export const preview = previewMigration(planUpgrade(second.manifest, first.manifest).steps[0]!, "Task", {
    limit: 10,
});
export const oldTasks = query.from({ t: "Task" });
export const newTasks = queryBuilder<typeof revised.Type>().from({ t: "Task" });
