import { executeAction } from "@party-stack/ontology-backend/actions";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { o } from "@party-stack/ontology-spec";
import { count, eq, inArray, queryBuilder, related, sum } from "@party-stack/ontology-spec/query";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { MemoryRuntime, Runtimes } from "@party-stack/runtime";
import { Effect, Layer } from "effect";
import { afterAll, beforeAll, describe, expect, expectTypeOf, test } from "vite-plus/test";
import { createOntologyClient } from "./client.js";
import { createLiveOntology } from "./live/LiveOntology.js";
import { makeLiveQueryEngine } from "./live/liveQuery/liveQuery.js";
import { localClient } from "./local.js";
import { connectLiveOntologies, messagePort, serveLiveOntologies, shareResult } from "./remote.js";
import type { LiveOntology, LiveQuery } from "./live/index.js";
import type { ServedOntologies } from "./remote.js";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";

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
    actionTypes: [
        {
            name: "setStatus",
            displayName: "Set status",
            parameters: [
                { name: "task", displayName: "Task", type: o.objectReference({ objectType: "Task" }) },
                { name: "status", displayName: "Status", type: o.string({}) },
            ],
            logic: [
                {
                    kind: "updateObject",
                    value: {
                        object: { name: "task" },
                        values: [
                            {
                                property: ["status"],
                                value: { kind: "inputReference", value: { name: "status" } },
                            },
                        ],
                    },
                },
            ],
        },
    ],
    functions: [],
    objectTypes: [
        {
            name: "Task",
            displayName: "Task",
            pluralDisplayName: "Tasks",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: o.string({}) },
                { name: "title", displayName: "Title", type: o.string({}) },
                { name: "status", displayName: "Status", type: o.string({}) },
                { name: "points", displayName: "Points", type: o.optional({ type: o.double({}) }) },
                { name: "projectId", displayName: "Project", type: o.optional({ type: o.string({}) }) },
            ],
        },
        {
            name: "Project",
            displayName: "Project",
            pluralDisplayName: "Projects",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: o.string({}) },
                { name: "name", displayName: "Name", type: o.string({}) },
            ],
        },
    ],
};
type TasksOntology = {
    objectTypes: {
        Task: { id: string; title: string; status: string; points?: number; projectId?: string };
        Project: { id: string; name: string };
    };
    links: {
        Task: { project: { objectType: "Project"; cardinality: "one" } };
        Project: { tasks: { objectType: "Task"; cardinality: "many" } };
    };
    actionTypes: { setStatus: { parameters: { task: string; status: string }; returnType: void } };
    functions: {};
};

const projects = [
    { id: "p1", name: "Atlas" },
    { id: "p2", name: "Beacon" },
    { id: "p3", name: "Comet" },
];
const statuses = ["open", "open", "done", "review"];
const tasks = Array.from({ length: 40 }, (_, i) => ({
    id: `t${String(i).padStart(2, "0")}`,
    title: `Task ${i}`,
    status: statuses[i % statuses.length]!,
    points: (i % 5) + 1,
    // Comet has no tasks; a few tasks have no project.
    ...(i % 9 === 8 ? {} : { projectId: i % 2 ? "p1" : "p2" }),
}));

const query = queryBuilder<TasksOntology>();
const open = ["open", "review"];
let live: LiveOntology<TasksOntology>;
let cleanup: () => Promise<void>;

beforeAll(async () => {
    const server = Effect.gen(function* () {
        const platform = yield* Layer.build(Runtimes.layer(MemoryRuntime.layer));
        const backend = yield* makeOwnedBackend({
            namespace: "live-query",
            ir,
            tables: yield* Memory.make(),
            mutators: {
                setStatus: (tx, request) =>
                    executeAction({ ir, tx, request }).pipe(Effect.map((outcome) => outcome.result)),
            },
        });
        yield* backend.storage.transaction((tx) =>
            Effect.forEach(
                [...projects.map((p) => ["Project", p] as const), ...tasks.map((t) => ["Task", t] as const)],
                ([type, row]) => tx.put(type, row),
                { discard: true }
            )
        );
        return yield* makeOntologyServer({
            enableRealtime: true,
            routes: { tasks: { kind: "owned", backend, dangerouslyAllowInternalAccess: true } },
        }).pipe(Effect.provideContext(platform));
    });
    const client = await createOntologyClient(localClient(server));
    live = await createLiveOntology<TasksOntology>({
        client,
        ontology: "tasks",
        writes: { defaultVisibility: "optimistic" },
    });
    cleanup = async () => {
        await live.cleanup();
        await client.cleanup();
    };
});
afterAll(() => cleanup?.());

/** Waits until a handle's data passes `check`, while subscribed. */
const until = <T>(handle: LiveQuery<T>, check: (data: T) => boolean) =>
    new Promise<T>((resolve, reject) => {
        const test = () => {
            const state = handle.get();
            if (state.status === "error") return (off(), reject(state.error));
            if (state.status === "ready" && check(state.data)) return (off(), resolve(state.data));
        };
        const off = handle.subscribe(test);
        test();
    });

const projectStats = query
    .from({ project: "Project" })
    .orderBy(({ project }) => project.name)
    .select(({ project }) => ({
        id: project.id,
        stats: query.from({ task: related(project, "tasks") }).aggregate(({ task }) => ({
            total: count(),
            open: count({ where: inArray(task.status, open) }),
            points: sum(task.points),
        })),
    }));
const page = query
    .from({ task: "Task" })
    .where(({ task }) => inArray(task.status, open))
    .orderBy(({ task }) => task.id, "desc")
    .limit(5)
    .select(({ task }) => ({
        id: task.id,
        project: query
            .from({ project: related(task, "project") })
            .select(({ project }) => ({ name: project.name }))
            .first(),
    }));

describe("LiveOntology.liveQuery", () => {
    test("gives what a one-shot query gives, for a row's aggregates and a joined page", async () => {
        const handle = live.liveQuery({ projectStats, page });
        expectTypeOf(handle.ready).resolves.toHaveProperty("page");
        const data = await handle.ready;
        expect(data).toEqual(await live.query({ projectStats, page }));
        // A project without tasks counts zero.
        expect(data.projectStats[2]).toEqual({ id: "p3", stats: { total: 0, open: 0, points: undefined } });
        expect(data.page.map((t) => t.id)).toEqual(["t39", "t37", "t36", "t35", "t33"]);
    });

    test("follows writes, optimistic ones included", async () => {
        const handle = live.liveQuery({ projectStats, page });
        const before = await handle.ready;
        const atlas = before.projectStats[0]!.stats.open;
        const done = live.actions.setStatus({ task: "t39", status: "done" });
        const after = await until(handle, (data) => data.page[0]?.id !== "t39");
        expect(after.page.map((t) => t.id)).toEqual(["t37", "t36", "t35", "t33", "t32"]);
        expect(after.projectStats[0]!.stats.open).toBe(atlas - 1);
        await done;
    });

    test("is one handle per query and the inputs it reads", async () => {
        const byStatus = query({ inputs: { status: o.string({}) } })
            .from({ task: "Task" })
            .where(({ task, $inputs }) => eq(task.status, $inputs.status))
            .aggregate(() => ({ tasks: count() }));
        const a = live.liveQuery(byStatus, { inputs: { status: "open" } });
        expect(live.liveQuery(byStatus, { inputs: { status: "open" } })).toBe(a);
        const b = live.liveQuery(byStatus, { inputs: { status: "done" } });
        expect(b).not.toBe(a);
        expect([await a.ready, await b.ready]).toEqual([
            await live.query(byStatus, { inputs: { status: "open" } }),
            await live.query(byStatus, { inputs: { status: "done" } }),
        ]);
        // Inputs a document doesn't read don't make another handle.
        const all: QueryDocument = { select: [] };
        expect(live.liveQuery(all, { inputs: { x: 1 } })).toBe(live.liveQuery(all, { inputs: { x: 2 } }));
    });

    test("fails a query it can't keep live, through state and ready", async () => {
        const handle = live.liveQuery({
            select: [
                {
                    kind: "sub",
                    value: {
                        name: "tasks",
                        query: {
                            from: { binding: "task", source: { objectType: "Task" } },
                            select: [
                                {
                                    kind: "field",
                                    value: { name: "at", expression: { kind: "now", value: {} } },
                                },
                            ],
                        },
                    },
                },
            ],
        } as never);
        await expect(handle.ready).rejects.toThrow("now is not supported in live queries yet.");
        expect(handle.get()).toMatchObject({ status: "error" });
    });

    test("releases a handle once nothing has held it for its retention", async () => {
        const engine = makeLiveQueryEngine({
            env: { ir, collection: (type) => (live.objects as never)[type] },
            retainMs: 20,
        });
        const document = {
            select: [
                {
                    kind: "sub",
                    value: {
                        name: "projects",
                        query: { from: { binding: "p", source: { objectType: "Project" } }, select: [] },
                    },
                },
            ],
        } as never;
        const first = engine.document(document, {});
        const off = first.subscribe(() => {});
        await new Promise((resolve) => setTimeout(resolve, 50));
        // Held: the same handle, still live.
        expect(engine.document(document, {})).toBe(first);
        off();
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(engine.document(document, {})).not.toBe(first);
        await engine.cleanup();
    });
});

describe("live queries served from another thread", () => {
    test("give the same results over a port, follow writes, and keep unchanged rows", async () => {
        const channel = new MessageChannel();
        const stop = serveLiveOntologies({ tasks: live }, messagePort(channel.port1));
        const remote = await connectLiveOntologies(messagePort(channel.port2));
        const tasksView = remote.tasks as unknown as LiveOntology<TasksOntology>;
        try {
            expect(tasksView.ir).toEqual(ir);
            const handle = tasksView.liveQuery({ projectStats, page });
            expect(tasksView.liveQuery({ projectStats, page })).toBe(handle);
            const before = await handle.ready;
            expect(before).toEqual(await live.query({ projectStats, page }));

            // An action runs in the serving thread; its optimistic result comes back.
            const first = before.page[0]!.id;
            const done = tasksView.actions.setStatus({ task: first, status: "done" });
            const after = await until(handle, (data) => data.page[0]?.id !== first);
            expect(after.page.map((t) => t.id)).toEqual([
                ...before.page.slice(1).map((t) => t.id),
                after.page[4]!.id,
            ]);
            // Rows that didn't change are the same objects as before.
            expect(after.page[0]).toBe(before.page[1]);
            expect(after.projectStats[2]).toBe(before.projectStats[2]);
            await done;

            // Failures cross as errors.
            await expect(
                (tasksView.actions as unknown as Record<string, (p: object) => Promise<unknown>>).archive!({})
            ).rejects.toThrow('Unknown action "archive".');
        } finally {
            await (remote.tasks as { cleanup: () => Promise<void> }).cleanup();
            stop();
            channel.port1.close();
            channel.port2.close();
        }
    });

    test("waits for views that are still opening, and reports one that failed", async () => {
        const channel = new MessageChannel();
        let open!: (views: ServedOntologies) => void;
        const stop = serveLiveOntologies(
            new Promise((resolve) => (open = resolve)),
            messagePort(channel.port1)
        );
        const connecting = connectLiveOntologies(messagePort(channel.port2));
        setTimeout(() => open({ tasks: live }), 20);
        expect(Object.keys(await connecting)).toEqual(["tasks"]);
        stop();

        const failing = new MessageChannel();
        const stopFailing = serveLiveOntologies(
            Promise.reject(new Error("No credentials")),
            messagePort(failing.port1)
        );
        await expect(connectLiveOntologies(messagePort(failing.port2))).rejects.toThrow("No credentials");
        stopFailing();
        for (const port of [channel.port1, channel.port2, failing.port1, failing.port2]) port.close();
    });
});

test("shareResult keeps equal parts of the previous result", () => {
    const a = { id: "a", n: 1 };
    const b = { id: "b", n: 2 };
    const previous = { rows: [a, b], total: { count: 2 } };
    const next = shareResult(previous, {
        rows: [
            { id: "c", n: 3 },
            { id: "a", n: 1 },
            { id: "b", n: 5 },
        ],
        total: { count: 2 },
    }) as typeof previous;
    expect(next.rows[1]).toBe(a);
    expect(next.rows[2]).not.toBe(b);
    expect(next.total).toBe(previous.total);
    expect(shareResult(previous, structuredClone(previous))).toBe(previous);
});
