import { count, eq } from "@party-stack/ontology-spec/query";
import { expect, test } from "vite-plus/test";
import { analyzeBoundaries } from "./boundaries.js";
import { required, t, uiBuilder, withId } from "./builder.js";
import { boundary, empty, hero, stack, stat, text } from "./catalog.js";
import { validateScreen } from "./document.js";
import type { FixtureOntology } from "./fixtures.test-support.js";

const ui = uiBuilder<FixtureOntology>();

const task = ui.screen("task", {
    params: { taskId: t.string() },
    data: ({ params, query }) => ({
        task: required(
            query
                .from({ task: "Task" })
                .where(({ task }) => eq(task.taskId, params.taskId))
                .select(({ task }) => ({ title: task.title }))
                .first()
        ),
        total: query.from({ task: "Task" }).aggregate(() => ({ count: count() })),
    }),
    view: ({ data }) =>
        stack([
            stat("Tasks", data.total.count),
            withId(
                "detail",
                boundary([withId("title", hero({ title: data.task.title }))], {
                    loading: withId("detail-loading", text("Loading the task…")),
                    catch: { NotFound: withId("gone", empty("This task was deleted")) },
                })
            ),
        ]),
});

test("a boundary waits on the queries its subtree reads, and catches what it names", () => {
    expect(validateScreen(task, { screens: ["task"], actions: [] })).toEqual([]);
    const { boundaries, uncaught, boundaryOf } = analyzeBoundaries(task);
    const detail = boundaries.find((b) => b.element === "detail")!;
    expect(detail).toEqual({
        element: "detail",
        roots: ["task"],
        // A required row can be missing.
        raises: ["NotFound", "Unauthenticated", "Forbidden", "Unavailable", "RateLimited"],
        catches: ["NotFound"],
        uncaught: ["Unauthenticated", "Forbidden", "Unavailable", "RateLimited"],
        loading: true,
    });
    const screen = boundaries.find((b) => b.element === task.view.root)!;
    // The screen waits only on what it reads outside the boundary; a list can't be NotFound.
    expect(screen.roots).toEqual(["total"]);
    // What the boundary doesn't catch reaches the screen.
    expect(uncaught).toEqual(["Unauthenticated", "Forbidden", "Unavailable", "RateLimited"]);
    expect(boundaryOf.title).toBe("detail");
    // A boundary's branches render in its place, in the enclosing boundary.
    expect(boundaryOf.gone).toBe(task.view.root);
    expect(boundaryOf["detail-loading"]).toBe(task.view.root);
});

test("a default branch catches everything", () => {
    const screen = ui.screen("caught", {
        data: ({ query }) => ({ total: query.from({ task: "Task" }).aggregate(() => ({ count: count() })) }),
        view: ({ data }) =>
            withId(
                "all",
                boundary([stat("Tasks", data.total.count)], { catch: { default: text("Unavailable") } })
            ),
    });
    const { boundaries, uncaught } = analyzeBoundaries(screen);
    expect(uncaught).toEqual([]);
    expect(boundaries.find((b) => b.element === "all")).toMatchObject({ roots: ["total"], uncaught: [] });
});
