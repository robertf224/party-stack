import { it } from "@effect/vitest";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { implementation, schema as s } from "@party-stack/ontology-spec";
import { lookup, updateObject } from "@party-stack/ontology-spec/program";
import {
    and,
    eq,
    exists,
    field,
    input,
    literal,
    selectField,
    sub,
    user,
} from "@party-stack/ontology-spec/query/ir";
import { build, decodeGraph, encodeGraph } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { workflow, workflowRun, workflowOntology } from "@party-stack/workflows";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { authenticatedHost, session } from "./installation.fixture.js";

const ir = s.ontology({
    id: "reviews",
    user: s.string(),
    objectTypes: {
        Task: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), editor: s.string(), status: s.string() },
        }),
        Review: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), task: s.string(), before: s.string() },
        }),
    },
    actionTypes: ({ createObject, objectReference }) => ({
        add: s.actionType({
            parameters: { id: s.string() },
            program: ({ id }) => [createObject("Task", { id, editor: "alice", status: "open" })],
        }),
        transfer: s.actionType({
            parameters: { task: objectReference("Task") },
            program: ({ task }) => [updateObject(task, { editor: "bob" })],
        }),
        start: s.actionType({
            parameters: { task: objectReference("Task"), id: s.string() },
            returnType: workflowRun(),
        }),
    }),
    policy: {
        objects: {
            select: [
                sub("tasks", {
                    from: { source: { objectType: "Task" }, binding: "t" },
                    select: ["id", "editor", "status"].map((k) => selectField(k, field("t", k))),
                }),
                sub("reviews", {
                    from: { source: { objectType: "Review" }, binding: "r" },
                    select: ["id", "task", "before"].map((k) => selectField(k, field("r", k))),
                }),
            ],
        },
        actions: [
            { actionType: "add", check: literal(true) },
            { actionType: "transfer", check: eq(user(), literal("owner")) },
            {
                actionType: "start",
                check: exists({
                    from: { source: { objectType: "Task" }, binding: "t" },
                    where: and(eq(field("t", "id"), input("task")), eq(field("t", "editor"), user())),
                }),
            },
        ],
    },
});
const app = implementation(ir, {
    actionTypes: {
        start: workflow(({ atomic, parameters, sleep }) => {
            sleep(500);
            atomic(({ createObject, updateObject }) => [
                updateObject(parameters.task, { status: "reviewing" }),
                createObject("Review", {
                    id: parameters.id,
                    task: parameters.task,
                    before: lookup(parameters.task).status,
                }),
            ]);
        }),
    },
});
const graph = decodeGraph(encodeGraph(build(app)));
const platform = Platform.layer(MemoryRuntime.layer);
const open = Effect.gen(function* () {
    const host = yield* authenticatedHost();
    yield* host.deploy("sandbox", graph, session("owner"));
    const binding = yield* host.bind("sandbox", ir);
    const alice = yield* binding.get({ user: "alice" });
    const admin = yield* binding.get({ user: "owner" });
    const dashboard = yield* alice.openExport(workflowOntology);
    const tasks = alice.backend.query(objectSubset("Task"));
    const reviews = alice.backend.query(objectSubset("Review"));
    const status = Effect.fnUntraced(function* (expected: string, id?: string) {
        for (let n = 0; n < 100; n++) {
            const runs = yield* dashboard.backend.query(objectSubset("WorkflowRun"));
            const last = runs.rows.find((r) => !id || r.key === id)?.value;
            if (last?.status === expected || last?.status === "failed" || last?.status === "completed")
                return last;
            yield* TestClock.adjust(0);
        }
        throw new Error("The workflow did not reach " + expected);
    });
    const add = (id: string) =>
        alice.backend.applyAction({ id: "new-" + id, name: "add", parameters: { id } });
    const start = (task: string, id: string) =>
        alice.backend.applyAction({ id: "start-" + task, name: "start", parameters: { task, id } });
    return { start, add, tasks, reviews, status, admin };
});
it.effect("a workflow commits edits and progress once under the entry policy", ({ expect }) =>
    Effect.gen(function* () {
        const { start, add, tasks, reviews, status } = yield* open;
        yield* add("A");
        const receipt = yield* start("A", "1");
        expect((yield* status("sleeping"))?.status).toBe("sleeping");
        expect((yield* reviews).rows).toHaveLength(0);
        yield* TestClock.adjust(500);
        expect(yield* status("completed")).toMatchObject({
            id: (receipt.result as { runId: string }).runId,
            status: "completed",
            requestedBy: "alice",
        });
        expect((yield* tasks).rows[0]?.value.status).toBe("reviewing");
        expect((yield* reviews).rows.map((r) => r.value)).toEqual([
            { id: "1", task: "A", before: "reviewing" },
        ]);
        expect((yield* start("A", "1")).result).toEqual(receipt.result);
        expect((yield* reviews).rows).toHaveLength(1);
    }).pipe(Effect.provide(platform))
);

it.effect("removing the submitter’s permission during a wait prevents every edit", ({ expect }) =>
    Effect.gen(function* () {
        const { start, add, tasks, reviews, status, admin } = yield* open;
        yield* add("A");
        yield* start("A", "1");
        expect((yield* status("sleeping"))?.status).toBe("sleeping");
        yield* admin.backend.applyAction({ name: "transfer", id: "change", parameters: { task: "A" } });
        yield* TestClock.adjust(500);
        expect(yield* status("failed")).toMatchObject({ status: "failed" });
        expect((yield* tasks).rows[0]?.value.status).toBe("open");
        expect((yield* reviews).rows).toHaveLength(0);
    }).pipe(Effect.provide(platform))
);

it.effect("a later rejected creation rolls back the earlier update and records a failure", ({ expect }) =>
    Effect.gen(function* () {
        const { start, add, tasks, reviews, status } = yield* open;
        yield* add("A");
        yield* add("B");
        yield* start("A", "one");
        expect((yield* status("sleeping"))?.status).toBe("sleeping");
        yield* TestClock.adjust(500);
        expect((yield* status("completed"))?.status).toBe("completed");
        const second = yield* start("B", "one");
        const id = (second.result as { runId: string }).runId;
        expect((yield* status("sleeping", id))?.status).toBe("sleeping");
        yield* TestClock.adjust(500);
        expect((yield* status("failed", id))?.status).toBe("failed");
        expect((yield* tasks).rows.find((r) => r.key === "B")?.value.status).toBe("open");
        expect((yield* reviews).rows.map((r) => r.value.task)).toEqual(["A"]);
    }).pipe(Effect.provide(platform))
);

it("rejects invalid edit targets, property types and effects while authoring", ({ expect }) => {
    expect(() =>
        implementation(ir, {
            actionTypes: {
                start: workflow(({ atomic, parameters }) => {
                    // @ts-expect-error The key parameter carries its target type.
                    atomic(({ updateObject }) => [updateObject(parameters.task, { status: false })]);
                }),
            },
        })
    ).toThrow(/Invalid atomic block/);
    expect(() =>
        implementation(ir, {
            actionTypes: {
                start: workflow(({ atomic, parameters }) => {
                    // @ts-expect-error A scalar parameter does not identify an editable object.
                    atomic(({ deleteObject }) => [deleteObject(parameters.id)]);
                }),
            },
        })
    ).toThrow(/Invalid atomic block/);
    expect(() =>
        implementation(ir, {
            actionTypes: {
                start: workflow(({ atomic, sleep }) => {
                    atomic(() => {
                        sleep(10);
                        return [];
                    });
                }),
            },
        })
    ).toThrow(/Only object edits/);
});
