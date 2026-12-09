import { and, count, eq, related } from "@party-stack/ontology-spec/query";
import { describe, expect, test, vi } from "vite-plus/test";
import { bind, inOntology, navigate, now, runAction, t, template, uiBuilder, when } from "./builder.js";
import { badge, list, listItem, segmented, stack, stat, swipeAction, text } from "./catalog.js";
import { analyzeDemand } from "./demand.js";
import { UI_FORMAT, validateScreen } from "./document.js";
import { evaluate } from "./expression.js";
import { ir } from "./fixtures.test-support.js";
import { ScreenInstance } from "./runtime.js";
import type { FixtureOntology } from "./fixtures.test-support.js";
import type { OntologyDefinition } from "@party-stack/ontology-spec";

type LocalOntology = {
    objectTypes: { Pin: { taskId: string } };
    links: Record<never, never>;
    actionTypes: Record<never, never>;
    functions: Record<never, never>;
} & OntologyDefinition;
const ui = uiBuilder<FixtureOntology, LocalOntology>();

const tasks = ui.screen("tasks", {
    title: "Tasks",
    params: { projectId: t.string() },
    state: { status: t.enum(["open", "done"]).withDefault("open") },
    data: ({ params, state, query, local }) => ({
        tasks: query
            .from({ task: "Task" })
            .where(({ task }) => and(eq(task.projectId, params.projectId), eq(task.status, state.status)))
            .orderBy(({ task }) => task.title)
            .limit(20)
            .select(({ task }) => ({
                taskId: task.taskId,
                title: task.title,
                assignee: query
                    .from({ person: related(task, "assignee") })
                    .select(({ person }) => ({ name: person.name }))
                    .first(),
            })),
        total: query
            .from({ task: "Task" })
            .where(({ task }) => eq(task.projectId, params.projectId))
            .aggregate(() => ({ count: count() })),
        pins: inOntology(
            "local",
            local.from({ pin: "Pin" }).select(({ pin }) => ({ taskId: pin.taskId }))
        ),
    }),
    view: ({ state, data }) =>
        stack([
            segmented({
                bind: bind(state.status),
                options: [
                    { value: "open", label: "Open" },
                    { value: "done", label: "Done" },
                ],
            }),
            stat("Tasks", data.total.count),
            list(data.tasks, { key: "taskId" }, (task) =>
                listItem({
                    title: task.title,
                    subtitle: template(task.assignee.name, " · ", task.taskId),
                    trailing: badge("open"),
                    press: navigate(
                        "task",
                        { taskId: task.taskId },
                        { transition: { name: "task", key: task.taskId } }
                    ),
                    swipe: {
                        trailing: [
                            swipeAction(
                                "Done",
                                runAction("completeTask", { task: task.taskId }, { confirm: "Done?" })
                            ),
                        ],
                    },
                })
            ),
            when(eq(state.status, "done"), text("Finished work", { variant: "caption" })),
            text(now()),
        ]),
});

describe("the builder", () => {
    test("compiles to a plain JSON document that validates", () => {
        expect(JSON.parse(JSON.stringify(tasks))).toEqual(tasks);
        expect(tasks.format).toBe(UI_FORMAT);
        expect(validateScreen(tasks, { screens: ["task"], actions: ["completeTask"] })).toEqual([]);
        expect(tasks.params).toEqual([
            { name: "projectId", displayName: "projectId", type: { kind: "string", value: {} } },
        ]);
        expect(tasks.state[0]).toMatchObject({
            name: "status",
            default: { kind: "literal", value: { value: "open" } },
        });
    });

    test("data is query IR: named roots over the screen's inputs", () => {
        expect(tasks.data.inputs?.map((input) => input.name).sort()).toEqual(["projectId", "status"]);
        const roots = Object.fromEntries(
            tasks.data.select.flatMap((s) => (s.kind === "sub" ? [[s.value.name, s.value]] : []))
        );
        expect(Object.keys(roots)).toEqual(["tasks", "total", "pins"]);
        expect(roots.tasks!.query.page).toEqual({ limit: 20 });
        expect(roots.total!.cardinality).toBe("one");
        expect(roots.pins!.query.from.source).toEqual({ objectType: "Pin", ontology: "local" });
    });

    test("the view is a flat, ID-keyed tree whose values are expressions, bindings and commands", () => {
        const { root, elements } = tasks.view;
        expect(elements[root]!.type).toBe("stack");
        const listElement = Object.values(elements).find((element) => element.type === "list")!;
        expect(listElement.props).toMatchObject({
            key: "taskId",
            query: "tasks",
            items: { $expr: { kind: "localReference" } },
        });
        const row = elements[(listElement.props!.row as { $elements: string[] }).$elements[0]!]!;
        expect(row.type).toBe("listItem");
        expect(row.props!.press).toMatchObject({ $commands: [{ kind: "navigate", screen: "task" }] });
        const control = Object.values(elements).find((element) => element.type === "segmented")!;
        expect(control.props!.bind).toEqual({ $bind: "status" });
        const conditional = Object.values(elements).find((element) => element.visible)!;
        expect(conditional.visible).toMatchObject({ kind: "eq" });
    });

    test("view expressions evaluate in a scope of inputs and rows", () => {
        const listElement = Object.values(tasks.view.elements).find((element) => element.type === "list")!;
        const row = tasks.view.elements[(listElement.props!.row as { $elements: string[] }).$elements[0]!]!;
        const binding = listElement.props!.as as string;
        const subtitle = row.props!.subtitle as { $expr: never };
        const scope = {
            inputs: {},
            locals: { [binding]: { taskId: "t1", assignee: { name: "Ada" } } },
            now: () => "now",
        };
        expect(evaluate(subtitle.$expr, scope)).toBe("Ada · t1");
        expect(evaluate(subtitle.$expr, { ...scope, locals: { [binding]: { taskId: "t2" } } })).toBe(" · t2");
    });
});

describe("demand analysis", () => {
    test("names the types, properties, links, actions and screens a screen reads or reaches", () => {
        const demand = analyzeDemand(tasks, {
            "": ir,
            local: {
                objectTypes: [
                    {
                        name: "Pin",
                        displayName: "Pin",
                        pluralDisplayName: "Pins",
                        primaryKey: "taskId",
                        properties: [],
                    },
                ],
                linkTypes: [],
            },
        });
        expect(demand.objectTypes[""]).toEqual({
            Task: { properties: ["projectId", "status", "taskId", "title"], links: ["assignee"] },
            Person: { properties: ["name"], links: [] },
        });
        expect(demand.objectTypes.local).toEqual({ Pin: { properties: ["taskId"], links: [] } });
        expect(demand.queries).toEqual([
            {
                name: "tasks",
                objectType: "Task",
                cardinality: "many",
                grouped: false,
                limit: 20,
                inputs: ["projectId", "status"],
            },
            { name: "total", objectType: "Task", cardinality: "one", grouped: true, inputs: ["projectId"] },
            {
                name: "pins",
                ontology: "local",
                objectType: "Pin",
                cardinality: "many",
                grouped: false,
                inputs: [],
            },
        ]);
        expect(demand.actions).toEqual([{ action: "completeTask" }]);
        expect(demand.screens).toEqual(["task"]);
    });
});

describe("the interpreter", () => {
    const host = () => ({
        navigate: vi.fn(),
        back: vi.fn(),
        runAction: vi.fn(() => Promise.resolve()),
        confirm: vi.fn(() => Promise.resolve(true)),
        now: () => "2026-12-01T12:00:00Z",
    });

    test("state starts at its defaults, and inputs feed the queries", () => {
        const instance = new ScreenInstance(tasks, { projectId: "p1" }, host());
        expect(instance.inputs()).toEqual({ projectId: "p1", status: "open" });
        instance.setCell("status", "done");
        expect(instance.inputs()).toEqual({ projectId: "p1", status: "done" });
    });

    test("commands navigate with evaluated params and run confirmed actions", async () => {
        const fake = host();
        const instance = new ScreenInstance(tasks, { projectId: "p1" }, fake);
        const listElement = Object.values(tasks.view.elements).find((element) => element.type === "list")!;
        const binding = listElement.props!.as as string;
        const row = tasks.view.elements[(listElement.props!.row as { $elements: string[] }).$elements[0]!]!;
        const locals = { [binding]: { taskId: "t2" } };
        await instance.run((row.props!.press as { $commands: never }).$commands, locals);
        expect(fake.navigate).toHaveBeenCalledWith("task", { taskId: "t2" }, { name: "task", key: "t2" });
        const swipe =
            tasks.view.elements[(row.props!.swipeTrailing as { $elements: string[] }).$elements[0]!]!;
        await instance.run((swipe.props!.press as { $commands: never }).$commands, locals);
        expect(fake.confirm).toHaveBeenCalledWith("Done?");
        expect(fake.runAction).toHaveBeenCalledWith(undefined, "completeTask", { task: "t2" });
    });

    test("a failed action stops later commands and reports the failure", async () => {
        const fake = { ...host(), runAction: vi.fn(() => Promise.reject(new Error("Nope."))) };
        const instance = new ScreenInstance(tasks, { projectId: "p1" }, fake);
        await instance.run(
            [{ kind: "runAction", action: "completeTask", parameters: {} }, { kind: "back" }],
            {}
        );
        expect(fake.back).not.toHaveBeenCalled();
        expect(instance.getSnapshot()).toMatchObject({ error: "Nope.", running: 0 });
    });

    test("loading more raises a paged query's limit", () => {
        const instance = new ScreenInstance(tasks, { projectId: "p1" }, host());
        instance.loadMore("tasks", 20);
        expect(instance.queries().find((q) => q.name === "tasks")!.query.page).toEqual({ limit: 40 });
    });

    test("forms submit their draft with fixed parameters, then run what follows", async () => {
        const fake = host();
        const instance = new ScreenInstance(tasks, { projectId: "p1" }, fake);
        await instance.run(
            [{ kind: "submitForm" }],
            {},
            {
                action: "completeTask",
                fixed: { task: "t1" },
                values: { note: "x" },
                after: [{ kind: "back" }],
            }
        );
        expect(fake.runAction).toHaveBeenCalledWith(undefined, "completeTask", { task: "t1", note: "x" });
        expect(fake.back).toHaveBeenCalled();
    });
});
