import { assert, it } from "@effect/vitest";
import { names, type TaskGraph, withDependents, withTask } from "./index.js";

/**
 * The root depends on `tools`; `lib` is used by `app` directly and by `site` through `ui`, a
 * devDependency. Only `app` and `site` deploy.
 */
const graph: TaskGraph = {
    packages: {
        ".": { name: "root", devDependencies: ["packages/tools"] },
        "packages/tools": { name: "tools" },
        "packages/lib": { name: "lib" },
        "packages/ui": { name: "ui", dependencies: ["packages/lib"] },
        "apps/app": { name: "app", dependencies: ["packages/lib"] },
        "apps/site": { name: "site", devDependencies: ["packages/ui"] },
    },
    tasks: {
        deploy: { package: ".", name: "deploy" },
        "packages/lib#build": { package: "packages/lib", name: "build" },
        "apps/app#deploy": { package: "apps/app", name: "deploy" },
        "apps/site#deploy": { package: "apps/site", name: "deploy" },
    },
};

it("reaches dependents transitively, through dependencies and devDependencies", () => {
    assert.deepStrictEqual(names(graph, withDependents(graph, ["packages/lib"])), [
        "app",
        "lib",
        "site",
        "ui",
    ]);
    assert.deepStrictEqual(names(graph, withDependents(graph, ["apps/site"])), ["site"]);
    assert.deepStrictEqual(names(graph, withDependents(graph, [])), []);
});

it("leaves out the workspace root, even when it depends on a changed package", () => {
    assert.deepStrictEqual(names(graph, withDependents(graph, ["packages/tools"])), ["tools"]);
});

it("runs a task only in the affected packages that define it", () => {
    assert.deepStrictEqual(withTask(graph, withDependents(graph, ["packages/ui"]), "deploy"), ["site"]);
    assert.deepStrictEqual(withTask(graph, withDependents(graph, ["packages/lib"]), "deploy"), [
        "app",
        "site",
    ]);
    // Changed packages without the task, and no dependent that has it: nothing to run.
    assert.deepStrictEqual(withTask(graph, withDependents(graph, ["packages/tools"]), "deploy"), []);
});
