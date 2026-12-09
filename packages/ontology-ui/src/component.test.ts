import { eq, related } from "@party-stack/ontology-spec/query";
import { describe, expect, test } from "vite-plus/test";
import { navigate, runAction, template, uiBuilder } from "./builder.js";
import { list, listItem, stack } from "./catalog.js";
import { analyzeDemand } from "./demand.js";
import { screenQueries, validateScreen } from "./document.js";
import { evaluate } from "./expression.js";
import { ir } from "./fixtures.test-support.js";
import { componentLocals } from "./runtime.js";
import type { FixtureOntology } from "./fixtures.test-support.js";
import type { Expression } from "@party-stack/ontology-spec";

const ui = uiBuilder<FixtureOntology>();

const taskRow = ui.component("taskRow", {
    on: "Task",
    select: (task, query) => ({
        taskId: task.taskId,
        title: task.title,
        assignee: query
            .from({ person: related(task, "assignee") })
            .select(({ person }) => ({ name: person.name }))
            .first(),
    }),
    view: (task) =>
        listItem({
            title: task.title,
            subtitle: template(task.assignee.name),
            press: navigate("task", { taskId: task.taskId }),
        }),
});

const board = ui.screen("board", {
    data: ({ query }) => ({
        open: query
            .from({ task: "Task" })
            .where(({ task }) => eq(task.status, "open"))
            .select(({ task }) => ({ points: task.points, ...taskRow.fields(task) })),
        done: query
            .from({ t: "Task" })
            .where(({ t }) => eq(t.status, "done"))
            .select(({ t }) => ({ ...taskRow.fields(t) })),
    }),
    view: ({ data }) =>
        stack([
            list(data.open, { key: "taskId" }, (row) => taskRow.render(row)),
            list(data.done, { key: "taskId" }, (row) => taskRow.render(row)),
        ]),
});

const roots = () => Object.fromEntries(screenQueries(board).map((root) => [root.name, root.query]));

describe("components", () => {
    test("compile to a document with their own selection, fields and view", () => {
        const { document } = taskRow;
        expect(document).toMatchObject({ id: "taskRow", on: { objectType: "Task" }, binding: "task" });
        expect(document.fields).toEqual(["taskId", "title", "assignee"]);
        expect(document.select.map((s) => s.kind)).toEqual(["field", "field", "sub"]);
        expect(document.view.elements[document.view.root]!.type).toBe("listItem");
        expect(JSON.parse(JSON.stringify(document))).toEqual(document);
    });

    test("spread their selection into each parent query, over the parent's binding", () => {
        const { open, done } = roots();
        // The fragment's selection, as the parent runs it: one query per root, nothing extra.
        expect(open!.select.map((s) => (s.kind === "selectCase" ? undefined : s.value.name))).toEqual([
            "points",
            "taskId",
            "title",
            "assignee",
        ]);
        expect(open!.select.slice(1)).toEqual(taskRow.document.select);
        // Spread over another binding, the same fields read that binding.
        const doneTitle = done!.select.find((s) => s.kind === "field" && s.value.name === "title")!;
        expect(doneTitle.value).toMatchObject({
            expression: {
                kind: "getAt",
                value: { source: { kind: "localReference", value: { name: "t" } } },
            },
        });
    });

    test("are carried by the screens that render them, and validate", () => {
        expect(Object.keys(board.components ?? {})).toEqual(["taskRow"]);
        expect(validateScreen(board, { screens: ["task"], actions: [] })).toEqual([]);
        const broken = {
            ...board,
            view: {
                root: "x",
                elements: { x: { type: "component", props: { component: "missing", row: null } } },
            },
        };
        expect(validateScreen(broken).map((i) => i.message)).toContain(
            'Renders unknown component "missing".'
        );
    });

    test("count toward the screen's demand", () => {
        const demand = analyzeDemand(board, { "": ir });
        expect(demand.objectTypes[""]).toMatchObject({
            Task: { properties: ["points", "status", "taskId", "title"], links: ["assignee"] },
            Person: { properties: ["name"] },
        });
        expect(demand.screens).toEqual(["task"]);
    });

    test("views read only their fragment's fields", () => {
        const row = { taskId: "t1", title: "Draft", points: 3, assignee: { name: "Ada" } };
        const locals = componentLocals(taskRow.document, row);
        expect(locals).toEqual({ task: { taskId: "t1", title: "Draft", assignee: { name: "Ada" } } });
        const element = taskRow.document.view.elements[taskRow.document.view.root]!;
        const subtitle = (element.props!.subtitle as { $expr: Expression }).$expr;
        expect(evaluate(subtitle, { inputs: {}, locals, now: () => "" })).toBe("Ada");
    });

    test("commands in a component's view are part of what it can do", () => {
        const withAction = ui.component("doneButton", {
            on: "Task",
            select: (task) => ({ taskId: task.taskId }),
            view: (task) =>
                listItem({ title: "Done", press: runAction("completeTask", { task: task.taskId }) }),
        });
        const screen = ui.screen("x", {
            data: ({ query }) => ({
                tasks: query.from({ task: "Task" }).select(({ task }) => ({ ...withAction.fields(task) })),
            }),
            view: ({ data }) => list(data.tasks, { key: "taskId" }, (row) => withAction.render(row)),
        });
        expect(analyzeDemand(screen, { "": ir }).actions).toEqual([{ action: "completeTask" }]);
    });
});
