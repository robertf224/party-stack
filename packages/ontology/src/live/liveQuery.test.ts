import {
    objectExecutor,
    aggregateRead,
    aggregateResult,
    queryData,
    BackendError,
    makeOntologyBackend,
    watchObjects,
} from "@party-stack/ontology-backend";
import { compileObjectSubset, type CompiledSubset } from "@party-stack/ontology-backend/subset";
import { Type } from "@party-stack/ontology-spec";
import { count, eq, ne, exists, queryBuilder, related } from "@party-stack/ontology-spec/query";
import * as q from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { MemoryBlobBytesStore, Runtime } from "@party-stack/runtime";
import { asPlatformLayer, makeTestRuntime, memoryRuntimeFixture } from "@party-stack/runtime/testing";
import { Deferred, Effect, Queue, Stream, Fiber } from "effect";
import { expect, expectTypeOf, test, vi } from "vite-plus/test";
import { replicaController } from "../../../ontology-replica/lib/internal.js";
import { makeReplicaOntologyView } from "../runtime/view.js";
import {
    createOntologyReplica,
    type CreateOntologyReplicaOpts,
    type LiveQueryListener,
} from "./OntologyReplica.js";
import type { SubsetWatchEvent } from "@party-stack/ontology-backend";
import type { OntologyIR } from "@party-stack/ontology-spec";

const property = (name: string, type: OntologyIR["objectTypes"][number]["properties"][number]["type"]) => ({
    name,
    displayName: name,
    type,
});
const optionalString = Type.optional({ type: Type.string({}) });
const ir: OntologyIR = {
    types: [],
    functions: [],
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
            name: "save",
            displayName: "Save",
            parameters: [property("edits", Type.unknown({}))],
        },
    ],
    objectTypes: [
        {
            name: "Task",
            displayName: "Task",
            pluralDisplayName: "Tasks",
            primaryKey: "id",
            properties: [
                property("id", Type.string({})),
                property("title", Type.string({})),
                property("projectId", optionalString),
            ],
        },
        {
            name: "Project",
            displayName: "Project",
            pluralDisplayName: "Projects",
            primaryKey: "id",
            properties: [property("id", Type.string({})), property("region", Type.string({}))],
        },
    ],
};
type Task = { id: string; title: string; projectId?: string };
type Project = { id: string; region: string };
type Tracker = {
    objectTypes: {
        Task: { primaryKey: "id"; properties: Task };
        Project: { primaryKey: "id"; properties: Project };
    };
    linkTypes: {
        Task: { project: { objectType: "Project"; cardinality: "one" } };
        Project: { tasks: { objectType: "Task"; cardinality: "many" } };
    };
    actionTypes: {};
    functions: {};
};
const query = queryBuilder<Tracker>();
type Edit =
    | { objectType: "Task"; value: Task; create?: boolean }
    | { objectType: "Project"; value: Project; create?: boolean };
type Load = { objectType: string; limit?: number };

/** A live view over a source that counts its loads, reports its changes, and can be held. */
const open = async (
    initial: readonly Edit[],
    runtime?: CreateOntologyReplicaOpts["platform"],
    limits?: Pick<CreateOntologyReplicaOpts, "maxOverfetchFactor" | "maxUnboundedRows">
) => {
    const rows: Record<string, Map<string, Task | Project>> = { Task: new Map(), Project: new Map() };
    for (const { objectType, value } of initial) rows[objectType]!.set(value.id, value);
    const loads: Load[] = [];
    const scans: CompiledSubset[] = [];
    const watches = new Set<{
        objectType: string;
        matches: (value: Task | Project | undefined) => boolean;
        events: Queue.Queue<SubsetWatchEvent, BackendError>;
    }>();
    const source = {
        /** Runs while a load is in flight, and while an action is being sent. */
        load: (_load: Load): Effect.Effect<void, BackendError> => Effect.void,
        apply: Effect.void as Effect.Effect<void>,
        queries: 0,
        cancelled: 0,
    };
    const backend = makeOntologyBackend({
        ir,
        name: "tracker",
        sourceId: "tracker",
        supportsIdempotency: true,

        executeFunction: () => Effect.void,
        applyAction: (request) =>
            Effect.gen(function* () {
                yield* source.apply;
                const edits = request.parameters.edits as Edit[];
                for (const { objectType, value } of edits) rows[objectType]!.set(value.id, value);
                return {
                    operationId: request.id,
                    outcome: "committed" as const,
                    affected: edits.map(({ objectType, value }) => ({ objectType, keys: [value.id] })),
                };
            }),
        execute: (document, settings) => {
            const grouped = aggregateRead(document);
            if (!grouped)
                return objectExecutor((request) =>
                    Effect.gen(function* () {
                        const subset = yield* compileObjectSubset(ir, request);
                        const load = { objectType: subset.objectType, limit: subset.query?.limit };
                        loads.push(load);
                        scans.push(subset);
                        yield* source.load(load).pipe(
                            Effect.onInterrupt(() =>
                                Effect.sync(() => {
                                    source.cancelled++;
                                })
                            )
                        );
                        return {
                            complete: true,
                            rows: evaluateQuery(
                                [...rows[subset.objectType]!.values()].map((value) => ({
                                    key: value.id,
                                    value: { ...value } as Record<string, unknown>,
                                })),
                                subset.query ?? {}
                            ),
                        };
                    })
                )(document, settings);
            const request = grouped.query;
            return Effect.sync(() => {
                const projects = [...rows.Task!.values()].map((row) => (row as Task).projectId);
                return {
                    rows: [...new Set(projects)].map((key) => ({
                        [request.keys[0]!.name]: key,
                        ...Object.fromEntries(
                            request.measures.map(({ name }) => [
                                name,
                                projects.filter((k) => k === key).length,
                            ])
                        ),
                    })),
                    approximate: false,
                    truncated: false,
                };
            }).pipe(Effect.flatMap((result) => aggregateResult(grouped.query, result)));
        },
        watch: watchObjects((request) =>
            Effect.gen(function* () {
                const { objectType, query } = yield* compileObjectSubset(ir, request);
                const watch = {
                    objectType,
                    matches: (value: Task | Project | undefined) =>
                        value !== undefined &&
                        evaluateQuery([{ key: value.id, value }], { where: query?.where }).length > 0,
                    events: yield* Queue.unbounded<SubsetWatchEvent, BackendError>(),
                };
                yield* Effect.acquireRelease(
                    Effect.sync(() => watches.add(watch)),
                    () => Effect.sync(() => watches.delete(watch))
                );
                return Stream.fromQueue(watch.events);
            })
        ),
    });
    const live = await createOntologyReplica({
        ir,
        backend: {
            ...backend,
            execute: (requestDocument, requestSettings) => {
                if (requestSettings?.coverage) return backend.execute(requestDocument, requestSettings);
                return (() => {
                    const args = [requestDocument, requestSettings] as const;
                    return Effect.suspend(() => {
                        source.queries++;
                        return queryData(backend, ...args);
                    });
                })().pipe(Effect.map((data) => ({ data })));
            },
        },
        platform: runtime,
        ...limits,
        demand: { idleRetentionMs: 0 },
        writes: {
            defaultVisibility: "optimistic",
            mutators: {
                save: async ({ tx, args }) => {
                    for (const { objectType, value, create } of args.edits as Edit[])
                        if (create) await tx.mutate[objectType]!.create(value);
                        else await tx.mutate[objectType]!.update(value.id, value);
                },
            },
        },
    });
    return {
        live,
        loads,
        scans,
        watches,
        source,
        /** Change the source, and report it to the watches whose filter the row passes or passed. */
        change: ({ objectType, value }: Edit) => {
            const previous = rows[objectType]!.get(value.id);
            rows[objectType]!.set(value.id, value);
            for (const watch of watches) {
                if (watch.objectType !== objectType) continue;
                if (watch.matches(value))
                    Queue.offerUnsafe(watch.events, {
                        changes: [{ kind: "put", key: value.id, value: { ...value } }],
                    });
                else if (watch.matches(previous))
                    Queue.offerUnsafe(watch.events, { changes: [{ kind: "exit", key: value.id }] });
            }
        },
        /** Edit optimistically. Rejects only when the view closes first. */
        save: (...edits: Edit[]) => void live.actions.save!({ edits }).catch(() => undefined),
    };
};
/** Records what a subscription reports. */
const record = <Result>() => {
    const results: Result[] = [];
    const errors: BackendError[] = [];
    return {
        results,
        errors,
        onData: (result: Result) => void results.push(result),
        onError: (error: BackendError) => void errors.push(error),
    } satisfies LiveQueryListener<Result> & Record<string, unknown>;
};
const task = (id: string, projectId?: string, title = id): Edit & { objectType: "Task" } => ({
    objectType: "Task",
    value: { id, title, ...(projectId ? { projectId } : {}) },
});
const project = (id: string, region: string): Edit & { objectType: "Project" } => ({
    objectType: "Project",
    value: { id, region },
});
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const tasks = query
    .from({ task: "Task" })
    .orderBy(({ task }) => task.title)
    .select(({ task }) => ({
        id: task.id,
        title: task.title,
        project: query
            .from({ project: related(task, "project") })
            .select(({ project }) => ({ region: project.region }))
            .first(),
    }));
const inputs = query({ inputs: { region: Type.string({}) } });
/** The first two tasks, by title, whose project is in a region. */
const inRegion = inputs
    .from({ task: "Task" })
    .where(({ task, $inputs }) =>
        exists(
            inputs
                .from({ project: related(task, "project") })
                .where(({ project }) => eq(project.region, $inputs.region))
        )
    )
    .orderBy(({ task }) => task.title)
    .limit(2)
    .select(({ task }) => ({ id: task.id }));

test("a finite replica query loads missing linked rows, shares predictions and releases its demand", async () => {
    const f = await open([task("a", "p"), project("p", "West")]);
    const inputs = { region: "West" };
    try {
        expect(await f.live.query(tasks, { readFrom: "local" })).toEqual([]);
        expect([f.loads.length, f.source.queries]).toEqual([0, 0]);
        expect(await f.live.query(inRegion, { readFrom: "replica", inputs })).toEqual([{ id: "a" }]);
        await expect.poll(() => f.watches.size).toBe(0);
        const loaded = f.loads.length;
        expect(loaded).toBeGreaterThan(0);
        expect(await f.live.query(inRegion, { readFrom: "local", inputs })).toEqual([{ id: "a" }]);
        expect(f.loads).toHaveLength(loaded);

        const seen = record();
        const stop = f.live.liveQuery(tasks).subscribe(seen);
        await expect.poll(() => seen.results.length).toBe(1);
        const held = f.watches.size;
        const reads = f.loads.length;
        f.source.apply = Effect.never;
        f.save(task("a", "p", "edited"));
        await expect.poll(() => seen.results.length).toBe(2);
        expect(await f.live.query(tasks, { readFrom: "replica" })).toEqual(seen.results.at(-1));
        expect(f.loads).toHaveLength(reads);
        expect(f.watches.size).toBe(held);
        expect(await f.live.query(tasks)).toMatchObject([{ id: "a", title: "a" }]);
        stop();
        await expect.poll(() => f.watches.size).toBe(0);
    } finally {
        await f.live.cleanup();
    }
});

test("native computed windows keep their budget across query, pull-through and live refresh", async () => {
    // A computed order cannot be forwarded. It has to examine every candidate
    // to choose the first two rows, so the fourth is an overflow sentinel.
    const document = {
        select: [
            q.sub("tasks", {
                from: { binding: "t", source: { objectType: "Task" } },
                orderBy: [{ expression: q.concat(q.field("t", "title"), q.literal("!")), direction: "asc" }],
                page: { limit: 2 },
                select: [q.selectField("id", q.field("t", "id"))],
            }),
        ],
    };
    const start = (n: number) =>
        open(
            Array.from({ length: n }, (_, i) => task(String(i))),
            undefined,
            { maxOverfetchFactor: 1.5 }
        );
    const f = await start(8);
    try {
        for (const readFrom of ["committed", "replica"] as const) {
            await expect(f.live.query(document, { readFrom })).rejects.toMatchObject({
                kind: "NotImplemented",
                retryable: false,
            });
        }
        expect(f.scans.map((scan) => scan.query?.limit)).toEqual([4, 4]);
        const seen = record();
        const stop = f.live.liveQuery(document).subscribe(seen);
        await expect.poll(() => seen.errors.length).toBe(1);
        expect(seen.results).toEqual([]);
        stop();
        expect(f.scans.every((scan) => scan.query?.limit === 4)).toBe(true);
    } finally {
        await f.live.cleanup();
    }
    const fits = await start(3);
    try {
        const seen = record();
        const stop = fits.live.liveQuery(document).subscribe(seen);
        await expect.poll(() => seen.results).toEqual([{ tasks: [{ id: "0" }, { id: "1" }] }]);
        expect(fits.scans.map((scan) => scan.query?.limit)).toEqual([4]);
        fits.change(task("3"));
        await expect.poll(() => seen.errors).toMatchObject([{ kind: "NotImplemented" }]);
        expect(seen.results).toHaveLength(1);
        stop();
    } finally {
        await fits.live.cleanup();
    }
});

test("aborting a finite replica query releases dependencies still loading", async () => {
    const f = await open([task("a", "p"), project("p", "West")]);
    try {
        f.source.load = ({ objectType }) => (objectType === "Project" ? Effect.never : Effect.void);
        const abort = new AbortController();
        const reading = f.live.query(tasks, { readFrom: "replica", signal: abort.signal });
        await expect.poll(() => f.loads.length).toBe(2);
        abort.abort();
        await expect(reading).rejects.toBeDefined();
        await expect.poll(() => [f.source.cancelled, f.watches.size]).toEqual([1, 0]);
    } finally {
        await f.live.cleanup();
    }
});

test("interrupting an Effect read or closing its owner releases a blocked load", async () => {
    for (const interrupt of ["reader", "owner"]) {
        const f = await open([task("a", "p"), project("p", "West")]);
        try {
            f.source.load = ({ objectType }) => (objectType === "Project" ? Effect.never : Effect.void);
            const reading = f.live.effect.query(tasks, { readFrom: "replica" });
            expect(f.loads).toHaveLength(0);
            const reader = Effect.runFork(reading);
            await expect.poll(() => f.loads.length).toBe(2);
            if (interrupt === "reader") await Effect.runPromise(Fiber.interrupt(reader));
            else await f.live.cleanup();
            expect((await Effect.runPromise(Fiber.await(reader)))._tag).toBe("Failure");
            await expect.poll(() => [f.source.cancelled, f.watches.size]).toEqual([1, 0]);
            await f.live.cleanup();
            expect((await Effect.runPromiseExit(reading))._tag).toBe("Failure");
            expect(f.loads).toHaveLength(2);
        } finally {
            await f.live.cleanup();
        }
    }
});

test("optimistic edits to either side of a link update an ordered, limited result at once", async () => {
    const f = await open([
        task("a", "west"),
        task("b", "east"),
        task("c", "west"),
        task("d", "west"),
        task("e"),
        project("west", "West"),
        project("east", "East"),
    ]);
    const seen = record<{ id: string }[]>();
    const ids = () => seen.results.map((rows) => rows.map((row) => row.id).join(""));
    try {
        f.live.liveQuery(inRegion, { inputs: { region: "West" } }).subscribe(seen);
        await expect.poll(ids).toEqual(["ac"]);
        // Membership follows bounded reads; the type is never read whole.
        expect(f.loads.every((load) => load.limit !== undefined)).toBe(true);
        expect(f.loads.length).toBeLessThan(5);
        // Another screen holds the rows the edits below change.
        const others = record();
        f.live.liveQuery({ tasks, projects: query.from({ project: "Project" }) }).subscribe(others);
        await expect.poll(() => others.results.length).toBe(1);
        // The source never confirms: every result below is the prediction.
        f.source.apply = Effect.never;
        f.save(task("b", "west"));
        await expect.poll(ids).toEqual(["ac", "ab"]);
        f.save(task("a", "west", "z"));
        await expect.poll(ids).toEqual(["ac", "ab", "bc"]);
        // Reordering nothing it shows publishes nothing.
        f.save(task("b", "west", "bb"));
        await pause(50);
        f.save(project("west", "North"));
        await expect.poll(ids).toEqual(["ac", "ab", "bc", ""]);
        f.save(task("e", "east"), project("east", "West"));
        await expect.poll(ids).toEqual(["ac", "ab", "bc", "", "e"]);
        // A task can name a project that does not exist until later.
        f.save(task("d", "new"));
        f.save({ ...project("new", "West"), create: true });
        await expect.poll(ids).toEqual(["ac", "ab", "bc", "", "e", "de"]);
        expect(seen.errors).toEqual([]);
    } finally {
        await f.live.cleanup();
    }
});

test("a new foreign key shows its row once loaded, and drops the demand it replaced", async () => {
    const f = await open([task("a", "p"), project("p", "West"), project("q", "East")]);
    const seen = record<{ id: string; title: string; project: { region: string } | undefined }[]>();
    try {
        f.live.liveQuery(tasks).subscribe(seen);
        await expect.poll(() => seen.results.length).toBe(1);
        const held = f.watches.size;
        f.source.load = () => Effect.sleep(400);
        f.change(task("a", "q"));
        await expect.poll(() => seen.results.length, { timeout: 3_000 }).toBe(2);
        // Never published without the row it was still loading.
        expect(seen.results.map(([row]) => row!.project?.region)).toEqual(["West", "East"]);
        await expect.poll(() => f.watches.size).toBe(held);
        // An edit that leaves the result as it was publishes nothing.
        f.change(project("p", "North"));
        await pause(50);
        expect(seen.results).toHaveLength(2);
    } finally {
        await f.live.cleanup();
    }
});

test.each([30, 450])("an edit after %i ms stops waiting for rows it no longer needs", async (delay) => {
    const f = await open([task("a", "p"), project("p", "West"), project("q", "East")]);
    const seen = record<{ id: string; title: string; project: { region: string } | undefined }[]>();
    try {
        f.live.liveQuery(tasks).subscribe(seen);
        await expect.poll(() => seen.results.length).toBe(1);
        f.source.load = () => Effect.never;
        f.change(task("a", "q"));
        // Exercise edits on both sides of the initial grace period.
        await pause(delay);
        f.change(task("a", "p", "renamed"));
        await expect.poll(() => seen.results.at(-1)![0]!.title).toBe("renamed");
        expect(seen.results.map(([row]) => row!.project?.region)).toEqual(["West", "West"]);
        expect(f.source.cancelled).toBe(1);
    } finally {
        await f.live.cleanup();
    }
});

test("a list reads the objects its rows link to together", async () => {
    const links = Array.from({ length: 30 }, (_, index) => `p${index}`);
    const f = await open(links.flatMap((id) => [task(id, id), project(id, "West")]));
    const seen = record<{ id: string; title: string; project: { region: string } | undefined }[]>();
    try {
        f.live.liveQuery(tasks).subscribe(seen);
        await expect.poll(() => seen.results.length).toBe(1);
        expect(seen.results[0]!.map((row) => row.project?.region)).toEqual(links.map(() => "West"));
        expect(f.loads.map((load) => load.objectType)).toEqual(["Task", "Project"]);
    } finally {
        await f.live.cleanup();
    }
});

test("a commit that changes several subsets is never shown halfway", async () => {
    const f = await open([
        ...Array.from({ length: 20 }, (_, index) => task(`t${index}`, "p", "0")),
        project("p", "0"),
    ]);
    const seen = record<{ id: string; title: string; project: { region: string } | undefined }[]>();
    try {
        f.live.liveQuery(tasks).subscribe(seen);
        await expect.poll(() => seen.results.length).toBe(1);
        for (let version = 1; version <= 10; version++) {
            f.save(project("p", String(version)), task("t3", "p", String(version)));
            await pause(version % 3);
        }
        await expect.poll(() => seen.results.at(-1)![0]!.project?.region).toBe("10");
        for (const rows of seen.results) {
            const row = rows.find(({ id }) => id === "t3")!;
            expect(row.project?.region).toBe(row.title);
        }
    } finally {
        await f.live.cleanup();
    }
});

test("edits that keep arriving faster than the rows they need do not starve the result", async () => {
    const f = await open([task("t0", "p0"), project("p0", "West")]);
    const seen = record<{ id: string; title: string; project: { region: string } | undefined }[]>();
    try {
        f.live.liveQuery(tasks).subscribe(seen);
        await expect.poll(() => seen.results.length).toBe(1);
        f.source.load = () => Effect.sleep(60);
        for (let index = 1; index <= 60; index++) {
            f.change(project(`p${index}`, "West"));
            f.change(task(`t${index}`, `p${index}`));
            await pause(25);
        }
        // Checked before the edits stop: it followed them, with every project loaded.
        expect(seen.results.length).toBeGreaterThan(2);
        expect(seen.results.flat().every((row) => row.project?.region === "West")).toBe(true);
        await expect.poll(() => seen.results.at(-1)!.length, { timeout: 5_000 }).toBe(61);
    } finally {
        await f.live.cleanup();
    }
});

test("unsubscribing cancels loads, releases demand and silences callbacks", async () => {
    const f = await open([task("a", "p"), project("p", "West")]);
    try {
        f.source.load = ({ objectType }) => (objectType === "Project" ? Effect.never : Effect.void);
        const loading = record();
        const stopLoading = f.live.liveQuery(tasks).subscribe(loading);
        await expect.poll(() => f.loads.length).toBe(2);
        stopLoading();
        stopLoading();
        await expect.poll(() => [f.source.cancelled, f.watches.size]).toEqual([1, 0]);
        expect([loading.results, loading.errors]).toEqual([[], []]);

        // From within a callback, which is never called before the subscription is returned.
        f.source.load = () => Effect.void;
        let calls = 0;
        const stop = f.live.liveQuery(tasks).subscribe({
            onData: () => {
                calls++;
                stop();
            },
            onError: () => calls++,
        });
        await expect.poll(() => calls).toBe(1);
        f.change(task("a", "p", "renamed"));
        await expect.poll(() => f.watches.size).toBe(0);
        expect(calls).toBe(1);

        const unstarted = record();
        f.live.liveQuery(tasks).subscribe(unstarted)();
        await pause(20);
        expect([unstarted.results, unstarted.errors, f.watches.size]).toEqual([[], [], 0]);
    } finally {
        await f.live.cleanup();
    }
});

test("closing one view releases only its subscriptions on a shared replica", async () => {
    const f = await open([task("a", "p"), project("p", "West")]);
    const first = record<Task[]>();
    const second = record();
    const watched = () => [...f.watches].map((watch) => watch.objectType).sort();
    try {
        f.live.liveQuery(query.from({ task: "Task" }).orderBy(({ task }) => task.title)).subscribe(first);
        await expect.poll(() => first.results.length).toBe(1);
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const runtime = yield* makeTestRuntime(memoryRuntimeFixture("test", "second-view"));
                    const view = yield* makeReplicaOntologyView({
                        ir,
                        context: {},
                        replica: f.live.replica,
                        attachments: f.live.attachments,
                    }).pipe(Effect.provideService(Runtime, runtime));
                    view.liveQuery(tasks).subscribe(second);
                    yield* Effect.promise(async () => {
                        await expect.poll(() => second.results.length).toBe(1);
                        await expect.poll(watched).toEqual(["Project", "Task"]);
                    });
                })
            )
        );
        await expect.poll(watched).toEqual(["Task"]);
        f.change(task("a", "p", "renamed"));
        await expect.poll(() => first.results.at(-1)?.[0]?.title).toBe("renamed");
        expect([second.results.length, second.errors, first.errors]).toEqual([1, [], []]);
    } finally {
        await f.live.cleanup();
    }
});

test("cleaning up the view ends its queries without a partial result or an error", async () => {
    const f = await open([task("a", "p"), project("p", "West")]);
    const current = record();
    f.live.liveQuery(query.from({ task: "Task" })).subscribe(current);
    await expect.poll(() => current.results.length).toBe(1);
    f.source.load = () => Effect.never;
    const loading = record();
    f.live.liveQuery(tasks).subscribe(loading);
    await expect.poll(() => f.loads.length).toBe(2);
    await f.live.cleanup();
    await pause(20);
    expect([loading.results, loading.errors]).toEqual([[], []]);
    expect([current.results.length, current.errors, f.watches.size]).toEqual([1, [], 0]);
});

test("pending actions are live system rows while committed results exclude predictions", async () => {
    const f = await open([task("a")]);
    try {
        const pending = record<Record<string, unknown>>();
        f.live.system
            .liveQuery({
                select: [
                    q.sub("actions", {
                        from: { source: { objectType: "PendingAction" }, binding: "row" },
                        select: [q.selectField("value", q.local("row"))],
                    }),
                ],
            })
            .subscribe(pending);
        const committed = record();
        f.live.liveQuery(tasks, { readFrom: "committed" }).subscribe(committed);
        await expect.poll(() => committed.results.length).toBe(1);
        await expect.poll(() => pending.results.at(-1)).toEqual({ actions: [] });
        f.source.apply = Effect.never;
        f.save({ ...task("b"), create: true });
        await expect
            .poll(() => pending.results.at(-1))
            .toMatchObject({ actions: [{ value: { actionType: "save" } }] });
        expect(JSON.stringify(pending.results)).not.toContain("parameters");
        expect(committed.results).toHaveLength(1);
        expect([pending.errors, committed.errors]).toEqual([[], []]);
    } finally {
        await f.live.cleanup();
    }
});

test("a confirmed empty answer advances completeness without invalidating the array", async () => {
    const f = await open([]);
    const release = Deferred.makeUnsafe<void>();
    try {
        f.source.load = () => Deferred.await(release);
        const matches = query
            .from({ task: "Task" })
            .orderBy(({ task }) => task.title)
            .limit(20);
        const handle = f.live.liveQuery(matches, { readFrom: "replica", waitFor: "local" });
        const seen = record();
        const stop = handle.subscribe(seen);
        await expect
            .poll(() => handle.getSnapshot())
            .toEqual({ status: "ready", data: [], completeness: "local" });
        const before = handle.getSnapshot();
        const wait = f.live.liveQuery(matches, { readFrom: "replica", waitFor: "complete" });
        const stopWaiting = wait.subscribe(() => {});
        await expect.poll(() => f.loads.length).toBe(1);
        expect(wait.getSnapshot()).toEqual({ status: "loading" });
        Effect.runSync(Deferred.succeed(release, undefined));
        await expect
            .poll(() => handle.getSnapshot())
            .toEqual({ status: "ready", data: [], completeness: "complete" });
        await expect
            .poll(() => wait.getSnapshot())
            .toEqual({ status: "ready", data: [], completeness: "complete" });
        const after = handle.getSnapshot();
        expect(before.status === "ready" && before.data).toBe(after.status === "ready" && after.data);
        expect(seen.results).toEqual([[]]);
        expect(f.loads.length).toBe(1);
        stop();
        stopWaiting();
    } finally {
        Effect.runSync(Deferred.succeed(release, undefined));
        await f.live.cleanup();
    }
});

test("a growing query can show a verified prefix alongside unrelated resident matches before its suffix loads", async () => {
    const f = await open(Array.from({ length: 45 }, (_, i) => task(String(i).padStart(2, "0"))));
    const release = Deferred.makeUnsafe<void>();
    try {
        const byTitle = query.from({ task: "Task" }).orderBy(({ task }) => task.title);
        await f.live.query(
            byTitle.where(({ task }) => eq(task.id, "36")),
            { readFrom: "replica" }
        );
        const original = f.live.liveQuery(byTitle.limit(5));
        const stopInitial = original.subscribe(() => {});
        await expect
            .poll(() => original.getSnapshot())
            .toMatchObject({ status: "ready", completeness: "complete" });
        const stored = await f.live.query(byTitle.limit(20), { readFrom: "local" });
        expect(stored.at(-1)?.id).toBe("36");
        expect(stored.length).toBeLessThan(20);
        f.source.load = () => Deferred.await(release);
        const handle = f.live.liveQuery(byTitle.limit(20), { waitFor: "prefix" });
        const stop = handle.subscribe(() => {});
        await expect
            .poll(() => handle.getSnapshot())
            .toMatchObject({ status: "ready", completeness: "prefix", prefixLength: stored.length - 1 });
        const before = handle.getSnapshot();
        expect(before.status === "ready" && before.data).toEqual(stored);
        const current = f.live.liveQuery(byTitle.limit(20), { waitFor: "complete" });
        const stopCurrent = current.subscribe(() => {});
        await expect.poll(() => f.scans.at(-1)?.query?.after?.key).toBe(stored.at(-2)?.id);
        expect(current.getSnapshot()).toEqual({ status: "loading" });
        Effect.runSync(Deferred.succeed(release, undefined));
        for (const page of [current, handle]) {
            await expect
                .poll(() => page.getSnapshot())
                .toMatchObject({ status: "ready", completeness: "complete" });
            const resolved = page.getSnapshot();
            expect(resolved.status === "ready" && resolved.data.map((r) => r.id)).toEqual(
                Array.from({ length: 20 }, (_, i) => String(i).padStart(2, "0"))
            );
        }
        stop();
        stopCurrent();
        stopInitial();
    } finally {
        Effect.runSync(Deferred.succeed(release, undefined));
        await f.live.cleanup();
    }
});

test("a local sort edit can weaken a complete visible window even with a resident row beyond the boundary", async () => {
    const f = await open(Array.from({ length: 28 }, (_, i) => task(String(i).padStart(2, "0"))));
    try {
        const ordered = query.from({ task: "Task" }).orderBy(({ task }) => task.title);
        await f.live.query(
            ordered.where(({ task }) => eq(task.id, "26")),
            { readFrom: "replica" }
        );
        const handle = f.live.liveQuery(ordered.limit(5), { waitFor: "complete" });
        const stop = handle.subscribe(() => {});
        await expect
            .poll(() => handle.getSnapshot())
            .toMatchObject({ status: "ready", completeness: "complete" });
        f.source.apply = Effect.never;
        f.save(...Array.from({ length: 5 }, (_, i) => task(String(i).padStart(2, "0"), undefined, "zzz")));
        await expect
            .poll(() => handle.getSnapshot())
            .toMatchObject({ status: "ready", completeness: "prefix", prefixLength: 4 });
        const next = handle.getSnapshot();
        expect(next.status === "ready" && next.data.map((r) => r.id)).toEqual(["05", "06", "07", "08", "26"]);
        stop();
    } finally {
        await f.live.cleanup();
    }
});

test("a contiguous prefix may be an empty verified result, but a local-only query cannot wait on the source", async () => {
    const f = await open([]);
    try {
        const page = query
            .from({ task: "Task" })
            .orderBy(({ task }) => task.title)
            .limit(5);
        await expect(f.live.query(page, { readFrom: "local", waitFor: "complete" })).rejects.toMatchObject({
            kind: "InvalidRequest",
        });
        expect(f.loads).toEqual([]);
        expect(await f.live.query(page, { readFrom: "replica", waitFor: "prefix" })).toEqual([]);
        expect(f.loads).toHaveLength(1);
    } finally {
        await f.live.cleanup();
    }
});

test("a delayed correlated dependency can confirm an unchanged result", async () => {
    const f = await open([task("a", "p"), project("p", "West")]);
    const release = Deferred.makeUnsafe<void>();
    try {
        f.source.load = ({ objectType }) =>
            objectType === "Project" ? Deferred.await(release) : Effect.void;
        const matches = f.live.liveQuery(inRegion, { inputs: { region: "South" }, waitFor: "local" });
        const stop = matches.subscribe(() => {});
        await expect
            .poll(() => matches.getSnapshot())
            .toEqual({ status: "ready", data: [], completeness: "local" });
        Effect.runSync(Deferred.succeed(release, undefined));
        await expect
            .poll(() => matches.getSnapshot())
            .toEqual({ status: "ready", data: [], completeness: "complete" });
        stop();
    } finally {
        Effect.runSync(Deferred.succeed(release, undefined));
        await f.live.cleanup();
    }
});

test("an exclusive typed cursor keeps ties on the next page in committed, pull-through and live reads", async () => {
    const f = await open([
        task("a", undefined, "Blue"),
        task("b", undefined, "Blue"),
        task("c", undefined, "Blue"),
        task("d", undefined, "Orange"),
    ]);
    const page = query
        .from({ task: "Task" })
        .orderBy(({ task }) => task.title)
        .limit(2);
    try {
        const [first, last] = await f.live.query(page);
        expect([first?.id, last?.id]).toEqual(["a", "b"]);
        const next = page.after(last!).select(({ task }) => ({ id: task.id }));
        const expected = [{ id: "c" }, { id: "d" }];
        expect(await f.live.query(next)).toEqual(expected);
        expect(await f.live.query(next, { readFrom: "replica" })).toEqual(expected);
        const seen = record();
        const stop = f.live.liveQuery(next).subscribe(seen);
        await expect.poll(() => seen.results.at(-1)).toEqual(expected);
        f.change(task("bb", undefined, "Blue"));
        await expect.poll(() => seen.results.at(-1)).toEqual([{ id: "bb" }, { id: "c" }]);
        expect(seen.errors).toEqual([]);
        stop();
    } finally {
        await f.live.cleanup();
    }
});

test("a filter picker orders and caps distinct choices with an ordinary grouped query", async () => {
    const f = await open([task("a", "z"), task("b", "p"), task("c", "p"), task("d", "q")]);
    const choices = query
        .from({ task: "Task" })
        .groupBy(({ task }) => ({ projectId: task.projectId }))
        .orderBy(({ projectId }) => projectId)
        .limit(2)
        .select(({ projectId }) => ({ projectId }));
    try {
        expect(await f.live.query(choices)).toEqual([{ projectId: "p" }, { projectId: "q" }]);
        const seen = record();
        const stop = f.live.liveQuery(choices).subscribe(seen);
        await expect.poll(() => seen.results.at(-1)).toEqual([{ projectId: "p" }, { projectId: "q" }]);
        f.change(task("e", "a"));
        await expect.poll(() => seen.results.at(-1)).toEqual([{ projectId: "a" }, { projectId: "p" }]);
        expect(f.loads).toEqual([]);
        stop();
    } finally {
        await f.live.cleanup();
    }
});

test("pull-through groups acquire every contributing row and maintain predictions and moves", async () => {
    const f = await open([task("a", "p"), task("b", "p"), task("c", "q")]);
    const byProject = query
        .from({ task: "Task" })
        .groupBy(({ task }) => ({ projectId: task.projectId }))
        .orderBy(({ projectId }) => projectId)
        .limit(1)
        .select(({ projectId }) => ({ projectId, n: count() }));
    try {
        f.source.apply = Effect.never;
        const seen = record();
        const stop = f.live
            .liveQuery(byProject, { readFrom: "replica", waitFor: "complete" })
            .subscribe(seen);
        await expect
            .poll(() => (seen.errors.length ? seen.errors : seen.results.at(-1)))
            .toEqual([{ projectId: "p", n: 2 }]);
        expect(await f.live.query(byProject, { readFrom: "replica" })).toEqual([{ projectId: "p", n: 2 }]);
        expect(await f.live.query(query.from({ task: "Task" }), { readFrom: "local" })).toHaveLength(3);
        f.change(task("b", "q"));
        await expect.poll(() => seen.results.at(-1)).toEqual([{ projectId: "p", n: 1 }]);
        f.save({ ...task("d", "p"), create: true });
        await expect.poll(() => seen.results.at(-1)).toEqual([{ projectId: "p", n: 2 }]);
        expect(f.source.queries).toBe(0);
        expect(seen.errors).toEqual([]);
        stop();
        await expect.poll(() => f.watches.size).toBe(0);
    } finally {
        await f.live.cleanup();
    }
});

test("a group output limit cannot silently truncate input demand", async () => {
    const f = await open([task("a", "p"), task("b", "p"), task("c", "p"), task("d", "q")], undefined, {
        maxUnboundedRows: 2,
    });
    const totals = query
        .from({ task: "Task" })
        .groupBy(({ task }) => ({ projectId: task.projectId }))
        .limit(1)
        .select(({ projectId }) => ({ projectId, n: count() }));
    try {
        await expect(f.live.query(totals, { readFrom: "replica" })).rejects.toMatchObject({
            kind: "NotImplemented",
            retryable: false,
        });
        expect(f.scans[0]?.query?.limit).toBe(3);
    } finally {
        await f.live.cleanup();
    }
});

test("groups refresh at the source without downloading rows or publishing unchanged results", async () => {
    const f = await open([task("a", "p"), task("b", "p")]);
    const byProject = query
        .from({ task: "Task" })
        .groupBy(({ task }) => ({ projectId: task.projectId }))
        .select(({ projectId }) => ({ projectId, count: count() }));
    try {
        expect(await f.live.query(byProject, { readFrom: "local" })).toEqual([]);
        expect(f.loads).toEqual([]);
        const grouped = record();
        const stop = f.live.liveQuery(byProject).subscribe(grouped);
        await expect
            .poll(() => (grouped.errors.length ? grouped.errors : grouped.results))
            .toEqual([[{ projectId: "p", count: 2 }]]);
        f.change(task("a", "p", "different title"));
        await expect.poll(() => f.source.queries).toBe(2);
        f.change(task("c", "p"));
        await expect
            .poll(() => grouped.results)
            .toEqual([[{ projectId: "p", count: 2 }], [{ projectId: "p", count: 3 }]]);
        expect([f.loads, grouped.errors]).toEqual([[], []]);
        stop();
        await expect.poll(() => f.watches.size).toBe(0);
    } finally {
        await f.live.cleanup();
    }
});

test("failures end the query once", async () => {
    const f = await open([task("a", "p"), task("b"), project("p", "West")]);
    try {
        const invalid = record();
        f.live.liveQuery(inRegion, { inputs: { region: 1 as never } }).subscribe(invalid);
        await expect.poll(() => invalid.errors[0]?.kind).toBe("InvalidRequest");
        expect(f.loads).toEqual([]);

        f.source.load = ({ objectType }) =>
            objectType === "Project"
                ? Effect.fail(
                      new BackendError({
                          operation: "loadSubset",
                          kind: "Forbidden",
                          retryable: false,
                          message: "Projects are private.",
                      })
                  )
                : Effect.void;
        const failed = record();
        f.live.liveQuery(tasks).subscribe(failed);
        await expect.poll(() => failed.errors.length).toBe(1);
        f.change(task("a", "p", "renamed"));
        await expect.poll(() => f.watches.size).toBe(0);
        expect(failed.errors[0]).toMatchObject({ kind: "Forbidden", message: "Projects are private." });
        expect([failed.results, failed.errors.length]).toEqual([[], 1]);
    } finally {
        await f.live.cleanup();
    }
});

test("localOnly reads the rows on this device, and groups them, without upstream demand", async () => {
    const f = await open([task("a", "p"), task("b", "p"), project("p", "West")]);
    const byProject = query
        .from({ task: "Task" })
        .groupBy(({ task }) => ({ projectId: task.projectId }))
        .select(({ projectId }) => ({ projectId, count: count() }));
    try {
        const seen = record<{ projectId: string | undefined; count: number }[]>();
        f.live.liveQuery(byProject, { readFrom: "local" }).subscribe(seen);
        await expect.poll(() => seen.results).toEqual([[]]);
        expect([f.loads, f.watches.size, f.source.queries]).toEqual([[], 0, 0]);
        f.live.liveQuery(query.from({ task: "Task" })).subscribe(record());
        await expect.poll(() => seen.results.at(-1)).toEqual([{ projectId: "p", count: 2 }]);
        f.source.apply = Effect.never;
        f.save({ ...task("c", "p"), create: true });
        await expect.poll(() => seen.results.at(-1)).toEqual([{ projectId: "p", count: 3 }]);
        expect(seen.errors).toEqual([]);
    } finally {
        await f.live.cleanup();
    }
});

test("parameterized local existence fills the next slot and reverses an optimistic relationship change", async () => {
    const f = await open(
        [],
        asPlatformLayer(() => ({
            owner: "user",
            namespace: "existence-rollback",
            blobBytes: new MemoryBlobBytesStore(),
            connectivity: { isConnected: false, subscribe: () => () => undefined },
        }))
    );
    try {
        const seen = record<{ id: string }[]>();
        const ids = () => seen.results.map((rows) => rows.map((r) => r.id).join(""));
        const entries = record<{ id: string; sequence: number }[]>();
        f.live.outbox.entries.subscribe(entries);
        f.live.liveQuery(inRegion, { readFrom: "local", inputs: { region: "West" } }).subscribe(seen);
        await expect.poll(ids).toEqual([""]);
        f.save(
            { ...project("x", "West"), create: true },
            { ...project("y", "West"), create: true },
            { ...task("a", "x"), create: true },
            { ...task("b", "x"), create: true },
            { ...task("c", "y"), create: true }
        );
        await expect.poll(ids).toEqual(["", "ab"]);
        f.save(project("x", "East"));
        await expect.poll(ids).toEqual(["", "ab", "c"]);
        await expect.poll(() => entries.results.at(-1)).toHaveLength(2);
        const rollback = entries.results.at(-1)!.reduce((a, b) => (a.sequence > b.sequence ? a : b));
        await f.live.outbox.remove(rollback.id);
        await expect.poll(ids).toEqual(["", "ab", "c", "ab"]);
        expect([f.loads, f.source.queries, f.watches.size, seen.errors]).toEqual([[], 0, 0, []]);
    } finally {
        await f.live.cleanup();
    }
});

test("an offline group window and singleton retract predictions together when the action is removed", async () => {
    const f = await open(
        [],
        asPlatformLayer(() => ({
            owner: "user",
            namespace: "group-rollback",
            blobBytes: new MemoryBlobBytesStore(),
            connectivity: { isConnected: false, subscribe: () => () => undefined },
        }))
    );
    const source = query.from({ task: "Task" });
    const totals = {
        top: source
            .groupBy(({ task }) => ({ projectId: task.projectId }))
            .orderBy(() => count(), "desc")
            .orderBy(({ projectId }) => projectId)
            .limit(1)
            .select(({ projectId }) => ({ projectId, n: count() })),
        all: source.aggregate(() => ({ n: count() })),
    };
    try {
        const seen = record();
        const entries = record<{ id: string; sequence: number }[]>();
        f.live.outbox.entries.subscribe(entries);
        f.live.liveQuery(totals, { readFrom: "local" }).subscribe(seen);
        const initial = { top: [], all: { n: 0 } };
        const first = { top: [{ projectId: "a", n: 1 }], all: { n: 2 } };
        const moved = { top: [{ projectId: "b", n: 2 }], all: { n: 2 } };
        await expect.poll(() => seen.results).toEqual([initial]);
        f.save({ ...task("1", "a"), create: true }, { ...task("2", "b"), create: true });
        await expect.poll(() => seen.results).toEqual([initial, first]);
        f.save(task("1", "b"));
        await expect.poll(() => seen.results).toEqual([initial, first, moved]);
        await expect.poll(() => entries.results.at(-1)).toHaveLength(2);
        const [create, edit] = [...entries.results.at(-1)!].sort((a, b) => a.sequence - b.sequence);
        await f.live.outbox.remove(edit!.id);
        await expect.poll(() => seen.results).toEqual([initial, first, moved, first]);
        await f.live.outbox.remove(create!.id);
        await expect.poll(() => seen.results).toEqual([initial, first, moved, first, initial]);
        expect([f.loads, f.source.queries, f.watches.size, seen.errors]).toEqual([[], 0, 0, []]);
    } finally {
        await f.live.cleanup();
    }
});

test("a lagging page cannot publish the same task twice while the next page catches up", async () => {
    const f = await open([]);
    try {
        // The first page still shows a task at its old position. The next page
        // already shows the same task after an edit moved it across the cursor.
        vi.spyOn(replicaController(f.live.replica), "observeRows").mockImplementation((type, scan) => {
            const projects = type === "Project";
            const first = !projects && !scan?.after;
            const edits = projects
                ? [project("west", "West")]
                : first
                  ? [
                        task("a", "west", "0"),
                        ...Array.from({ length: 16 }, (_, i) => task("x" + i, undefined, "1")),
                    ]
                  : [task("a", "west", "2"), task("b", "west", "3")];
            const rows = edits.map(({ value }) => ({ key: value.id, value: { ...value } }));
            return Stream.concat(
                Stream.make({ revision: first ? 1 : 2, reset: true, rows, removed: [] }),
                Stream.never
            );
        });
        const linked = query
            .from({ task: "Task" })
            .where(({ task }) => exists(query.from({ project: related(task, "project") }), { flip: false }))
            .orderBy(({ task }) => task.title)
            .limit(2)
            .select(({ task }) => ({ id: task.id }));
        const seen = record<{ id: string }[]>();
        const stop = f.live.liveQuery(linked, { readFrom: "local" }).subscribe(seen);
        await expect.poll(() => seen.results).toEqual([[{ id: "a" }, { id: "b" }]]);
        expect(seen.errors).toEqual([]);
        stop();
    } finally {
        vi.restoreAllMocks();
        await f.live.cleanup();
    }
});

test("a broad inverse link observes new witnesses without loading every project", async () => {
    const f = await open([
        ...Array.from({ length: 40 }, (_, i) => project("p" + String(i).padStart(2, "0"), "West")),
        ...Array.from({ length: 300 }, (_, i) => task("t" + i, "p02")),
        task("z", "p04"),
    ]);
    const seen = record<{ id: string }[]>();
    try {
        const active = query
            .from({ project: "Project" })
            .where(({ project }) => exists(query.from({ task: related(project, "tasks") })))
            .orderBy(({ project }) => project.id)
            .limit(2)
            .select(({ project }) => ({ id: project.id }));
        f.live.liveQuery(active).subscribe(seen);
        await expect.poll(() => seen.results.at(-1)).toEqual([{ id: "p02" }, { id: "p04" }]);
        expect(f.loads.length).toBeLessThanOrEqual(4);
        expect(f.loads.every(({ limit }) => (limit ?? Infinity) < 32)).toBe(true);
        f.change(task("new", "p00"));
        await expect.poll(() => seen.results.at(-1)).toEqual([{ id: "p00" }, { id: "p02" }]);
        f.change(task("new", "p05"));
        await expect.poll(() => seen.results.at(-1)).toEqual([{ id: "p02" }, { id: "p04" }]);
        expect(seen.errors).toEqual([]);
    } finally {
        await f.live.cleanup();
    }
});

test("a subscription re-plans when an edit changes which side of a link is selective", async () => {
    const projects = Array.from({ length: 30 }, (_, index) =>
        project(`p${index}`, index === 1 ? "West" : "East")
    );
    const f = await open([
        ...Array.from({ length: 40 }, (_, index) =>
            task(`t${String(index).padStart(2, "0")}`, `p${index % 30}`)
        ),
        ...projects,
    ]);
    const seen = record<{ id: string }[]>();
    try {
        f.live.liveQuery(inRegion, { inputs: { region: "West" } }).subscribe(seen);
        // One project in the region: its key narrows one ordered read of the tasks.
        await expect.poll(() => seen.results.at(-1)).toEqual([{ id: "t01" }, { id: "t31" }]);
        const reads = f.loads.filter((load) => load.objectType === "Task").map((load) => load.limit!);
        // The probe of tasks, then the window of the one project's tasks (each with headroom).
        expect(reads).toHaveLength(2);
        expect(reads[1]).toBeLessThan(reads[0]!);
        const watched = () => [...f.watches].filter((watch) => watch.objectType === "Task").length;
        expect(watched()).toBe(2);
        const before = f.loads.length;
        // Every project joins it: the tasks the probe already holds are read first, and only
        // their projects are checked. The narrower read of tasks is released.
        for (const { value } of projects) f.change(project(value.id, "West"));
        await expect.poll(() => seen.results.at(-1)).toEqual([{ id: "t00" }, { id: "t01" }]);
        await expect.poll(watched).toBe(1);
        expect(f.loads.slice(before).some((load) => load.objectType === "Task")).toBe(false);
        expect(seen.errors).toEqual([]);
    } finally {
        await f.live.cleanup();
    }
});

test("asks the source for reference keys once per subscription, and not at all offline", async () => {
    // More matching targets than a plan checks without knowing which of them are referenced, and
    // a first page of tasks that all belong to a project outside the region.
    const projects = Array.from({ length: 40 }, (_, index) =>
        project(`p${index}`, index === 4 || index === 5 ? "East" : "West")
    );
    const others = Array.from({ length: 20 }, (_, index) =>
        task(`f${index}`, "p5", `0-${String(index).padStart(2, "0")}`)
    );
    const f = await open([task("a", "p1"), task("b", "p2"), task("c", "p3"), ...others, ...projects]);
    const offline = await open(
        [],
        asPlatformLayer(() => ({
            owner: "user",
            namespace: "offline",
            blobBytes: new MemoryBlobBytesStore(),
            connectivity: { isConnected: false, subscribe: () => () => undefined },
        }))
    );
    try {
        const seen = record<{ id: string }[]>();
        f.live.liveQuery(inRegion, { inputs: { region: "West" } }).subscribe(seen);
        await expect.poll(() => seen.results.length).toBe(1);
        expect(f.loads.every((load) => (load.limit ?? Infinity) < 64)).toBe(true);
        f.change(task("a", "p4", "0"));
        await expect.poll(() => seen.results.at(-1)).toEqual([{ id: "b" }, { id: "c" }]);
        f.change(project("p4", "West"));
        await expect.poll(() => seen.results.at(-1)).toEqual([{ id: "a" }, { id: "b" }]);
        expect(f.source.queries).toBe(1);
        // A watch exit can look up the task by ID. Projects stay bounded throughout.
        expect(
            f.loads
                .filter((load) => load.objectType === "Project")
                .every((load) => (load.limit ?? Infinity) < 64)
        ).toBe(true);

        const local = record<{ id: string }[]>();
        offline.live.liveQuery(inRegion, { inputs: { region: "West" } }).subscribe(local);
        await expect.poll(() => local.results).toEqual([[]]);
        offline.save(...projects.map((edit) => ({ ...edit, create: true })), {
            ...task("b", "p2"),
            create: true,
        });
        await expect.poll(() => local.results.at(-1)).toEqual([{ id: "b" }]);
        expect(
            await offline.live.query(inRegion, {
                readFrom: "replica",
                inputs: { region: "West" },
            })
        ).toEqual([{ id: "b" }]);
        expect([offline.loads, offline.source.queries, local.errors]).toEqual([[], 0, []]);
    } finally {
        await f.live.cleanup();
        await offline.live.cleanup();
    }
});

test("results and inputs are typed for typed queries, and documents take plain inputs", async () => {
    const f = await open([task("a", "p"), task("b"), project("p", "West")]);
    const errors: BackendError[] = [];
    const onError = (error: BackendError) => void errors.push(error);
    try {
        let both: unknown;
        f.live
            .liveQuery(
                { inRegion, projects: query.from({ project: "Project" }) },
                { inputs: { region: "West" } }
            )
            .subscribe({
                onData: (result) => {
                    expectTypeOf(result).toEqualTypeOf<{ inRegion: { id: string }[]; projects: Project[] }>();
                    both = result;
                },
                onError,
            });
        // @ts-expect-error The query reads an input.
        const missing = () => f.live.liveQuery(inRegion);
        // @ts-expect-error The query reads none.
        const extra = () => f.live.liveQuery(tasks, { inputs: {} });
        expect([missing, extra]).toHaveLength(2);
        let document: unknown;
        f.live
            .liveQuery(
                {
                    inputs: [property("id", Type.string({}))],
                    select: [
                        q.sub("tasks", {
                            from: { source: { objectType: "Task" }, binding: "task" },
                            where: q.eq(q.field("task", "id"), q.input("id")),
                            select: [q.selectField("title", q.field("task", "title"))],
                        }),
                    ],
                },
                { inputs: { id: "b" } }
            )
            .subscribe({ onData: (result) => (document = result), onError });
        await expect
            .poll(() => [both, document])
            .toEqual([
                { inRegion: [{ id: "a" }], projects: [{ id: "p", region: "West" }] },
                { tasks: [{ title: "b" }] },
            ]);
        expect(errors).toEqual([]);
    } finally {
        await f.live.cleanup();
    }
});

test("equivalent inline queries share an active producer without mixing result shapes or read settings", async () => {
    const f = await open([task("a", "p")]);
    try {
        const list = () => query.from({ task: "Task" }).select(({ task }) => ({ id: task.id }));
        const first = f.live.liveQuery(list());
        const other = f.live.liveQuery(list()); // Both renders can happen before either subscribes.
        const recordView = f.live.liveQuery({ result: list() });
        const release = first.subscribe(() => {});
        const second = other.subscribe(() => {});
        const named = recordView.subscribe(() => {});
        await expect.poll(() => first.getSnapshot().status).toBe("ready");
        await expect.poll(() => recordView.getSnapshot().status).toBe("ready");
        expect(recordView.getSnapshot()).toMatchObject({ data: { result: [{ id: "a" }] } });
        expect(first.getSnapshot()).toMatchObject({ data: [{ id: "a" }] });
        const inspect = (result: object) => f.live.diagnostics!.queryPlan!(result)?.demands ?? [];
        const snapshot = first.getSnapshot();
        expect(other.getSnapshot()).toBe(snapshot);
        expect(inspect(snapshot)).toMatchObject([{ objectType: "Task" }]);
        expect(inspect({ ...snapshot })).toEqual([]);
        expect(f.live.liveQuery(list())).toBe(first);
        expect(f.live.liveQuery(list(), { readFrom: "local" })).not.toBe(first);
        expect(f.live.liveQuery(list(), { waitFor: "complete" })).not.toBe(first);
        expect(f.live.liveQuery(list(), { checkpoint: true })).not.toBe(first);
        release();
        named();
        expect(other.getSnapshot().status).toBe("ready");
        second();
        await expect.poll(() => inspect(snapshot)).toEqual([]);
        expect(first.getSnapshot().status).toBe("loading");
        expect(other.getSnapshot().status).toBe("loading");
        expect(f.live.liveQuery(list())).not.toBe(first);
    } finally {
        await f.live.cleanup();
    }
});

test("nested fragments reuse untouched projections and match a fresh query through edits and moves", async () => {
    const f = await open([task("a", "p", "a"), task("b", "q", "b")]);
    const menu = query.fragment("Task", (row) => ({ id: row.id, projectId: row.projectId, enabled: true }));
    const card = query.fragment("Task", (row) => ({ label: row.title, menu: menu(row) }));
    const list = query
        .from({ row: "Task" })
        .orderBy(({ row }) => row.title)
        .select(({ row }) => ({ card: card(row) }));
    const handle = f.live.liveQuery(list);
    const stop = handle.subscribe(() => {});
    const read = () => {
        const snapshot = handle.getSnapshot();
        if (snapshot.status === "error") throw snapshot.error;
        if (snapshot.status !== "ready") throw new Error("not yet ready");
        return snapshot.data;
    };
    try {
        await expect.poll(() => handle.getSnapshot().status).toBe("ready");
        const before = read();
        expect(before).toEqual(await f.live.query(list));
        expect(f.watches.size).toBe(1);
        const loads = f.loads.length;
        f.change(task("a", "p", "z"));
        await expect.poll(() => read()[1]?.card.label).toBe("z");
        const after = read();
        expect(after[0]).toBe(before[1]);
        expect(after[1]?.card).not.toBe(before[0]?.card);
        expect(after[1]?.card.menu).toBe(before[0]?.card.menu);
        expect(before[0]?.card.label).toBe("a");
        expect(after).toEqual(await f.live.query(list, { readFrom: "local" }));
        f.change(task("a", undefined, "z"));
        await expect.poll(() => read()[1]?.card.menu.projectId).toBeUndefined();
        expect(read()[1]?.card.menu).not.toBe(after[1]?.card.menu);
        expect(after[1]?.card.menu.projectId).toBe("p");
        expect(read()).toEqual(await f.live.query(list, { readFrom: "local" }));
        expect(f.loads.length).toBe(loads);
        expect(f.watches.size).toBe(1);
    } finally {
        stop();
        await f.live.cleanup();
    }
});

test("the diagnostic plan reports the actual canonical leases for unfiltered and shared queries", async () => {
    const f = await open([task("a", "p"), task("b", "p")]);
    const second = await open([]);
    try {
        const list = f.live.liveQuery(query.from({ task: "Task" }));
        const release = list.subscribe(() => {});
        await expect.poll(() => list.getSnapshot().status).toBe("ready");
        const snapshot = list.getSnapshot();
        expect(f.live.diagnostics!.queryPlan!(snapshot)?.demands).toEqual([
            { objectType: "Task", query: { limit: 10_001 } },
        ]);
        expect(second.live.diagnostics!.queryPlan!(snapshot)).toBeUndefined();
        const local = f.live.liveQuery(query.from({ task: "Task" }), { readFrom: "local" });
        const unsubscribe = local.subscribe(() => {});
        await expect.poll(() => local.getSnapshot().status).toBe("ready");
        expect(f.live.diagnostics!.queryPlan!(local.getSnapshot())?.demands).toEqual([]);
        unsubscribe();
        release();
        await expect.poll(() => f.live.diagnostics!.queryPlan!(snapshot)?.demands).toEqual([]);
    } finally {
        await f.live.cleanup();
        await second.live.cleanup();
    }
});

test("a live query shares demand, publishes stable snapshots, and releases the last subscriber", async () => {
    const f = await open([task("a", "p")]);
    try {
        const live = f.live.liveQuery(query.from({ task: "Task" }));
        const { getSnapshot, subscribe } = live;
        expect(getSnapshot()).toEqual({ status: "loading" });
        expect(f.watches.size).toBe(0);
        let calls = 0;
        const stop = subscribe(() => {
            calls++;
        });
        await expect.poll(() => getSnapshot().status).toBe("ready");
        const snapshot = getSnapshot();
        expect(getSnapshot()).toBe(snapshot);
        const other = record();
        const release = subscribe(other);
        await expect.poll(() => other.results.length).toBe(1);
        expect(f.loads).toHaveLength(1);
        stop();
        stop();
        f.change(task("a", "p", "edited"));
        await expect.poll(() => other.results.length).toBe(2);
        expect(getSnapshot()).not.toBe(snapshot);
        expect(calls).toBe(1);
        release();
        await expect.poll(() => f.watches.size).toBe(0);
        expect(getSnapshot()).toEqual({ status: "loading" });
        const again = subscribe(() => {});
        await expect.poll(() => getSnapshot().status).toBe("ready");
        again();
    } finally {
        await f.live.cleanup();
    }
});

test.each([false, true])(
    "expanding one project reuses its preview and leaves siblings alone (edit=%s)",
    async (edit) => {
        const names = (id: string) => Array.from({ length: 40 }, (_, i) => id + String(i).padStart(2, "0"));
        const children = names("a");
        const f = await open(
            ["a", "b"].flatMap((id): Edit[] => [project(id, id), ...names(id).map((key) => task(key, id))])
        );
        const previews = query
            .from({ project: "Project" })
            .orderBy(({ project }) => project.id)
            .select(({ project }) => ({
                id: project.id,
                tasks: query
                    .from({ task: related(project, "tasks") })
                    .orderBy(({ task }) => task.title)
                    .limit(5)
                    .select(({ task }) => ({ id: task.id })),
            }));
        const expanded = query
            .from({ task: "Task" })
            .where(({ task }) => eq(task.projectId, "a"))
            .orderBy(({ task }) => task.title)
            .limit(25)
            .select(({ task }) => ({ id: task.id }));
        const parent = record<{ id: string; tasks: { id: string }[] }[]>();
        const child = record<{ id: string }[]>();
        const release = Deferred.makeUnsafe<void>();
        const stop = f.live.liveQuery(previews).subscribe(parent);
        try {
            const page = () => parent.results.at(-1)?.map((p) => p.tasks.map((t) => t.id));
            const sibling = names("b").slice(0, 5);
            await expect.poll(page).toEqual([children.slice(0, 5), sibling]);
            const held = f.watches.size;
            f.scans.length = 0;
            f.source.load = () => Deferred.await(release);
            const collapse = f.live.liveQuery(expanded).subscribe(child);
            try {
                await expect.poll(() => f.scans.length).toBe(1);
                expect(f.scans[0]).toMatchObject({
                    objectType: "Task",
                    query: { limit: 20, after: { key: "a08" } },
                });
                if (edit) {
                    f.change(task("a07", "a", "0"));
                    children.unshift(...children.splice(7, 1));
                    await expect.poll(page).toEqual([children.slice(0, 5), sibling]);
                }
                expect(child.results).toEqual([]);
                Effect.runSync(Deferred.succeed(release, undefined));
                await expect
                    .poll(() => child.results.at(-1)?.map((t) => t.id))
                    .toEqual(children.slice(0, 25));
                expect(page()).toEqual([children.slice(0, 5), sibling]);
                for (const scan of f.scans) {
                    expect(scan.objectType).toBe("Task");
                    expect(JSON.stringify(scan.query?.where)).toContain('"a"');
                    expect(JSON.stringify(scan.query?.where)).not.toContain('"b"');
                }
                if (!edit) expect(f.scans).toHaveLength(1);
                expect([...parent.errors, ...child.errors]).toEqual([]);
            } finally {
                Effect.runSync(Deferred.succeed(release, undefined));
                collapse();
            }
            await expect.poll(() => f.watches.size).toBe(held);
            expect(page()).toEqual([children.slice(0, 5), sibling]);
        } finally {
            Effect.runSync(Deferred.succeed(release, undefined));
            stop();
            await f.live.cleanup();
        }
    }
);

test("a masked edit wakes just its field without moving the list, even without a projected key", async () => {
    const f = await open([task("a", "p"), task("b", "q")]);
    const preview = query.fragment("Task", (row) => ({ title: row.title }));
    const cards = query
        .from({ task: "Task" })
        .select(({ task }) => ({ preview: preview(task), lane: task.projectId }));
    const handle = f.live.liveQuery(cards, { fragments: ["preview"] });
    const listener = vi.fn();
    const stop = handle.subscribe(listener);
    try {
        await expect.poll(() => handle.getSnapshot().status).toBe("ready");
        const initial = handle.getSnapshot();
        if (initial.status !== "ready") throw Error("Expected rows");
        const [a, b] = initial.data;
        const first = a!.preview;
        const old = first.getSnapshot();
        expectTypeOf(old.data.title).toEqualTypeOf<string>();
        expectTypeOf(a!.lane).toEqualTypeOf<string | undefined>();
        const renderA = vi.fn(),
            renderB = vi.fn();
        const detach = [first.subscribe(renderA), b!.preview.subscribe(renderB)];
        const calls = listener.mock.calls.length;
        const reads = f.loads.length;
        f.change(task("a", "p", "edited"));
        await expect.poll(() => first.getSnapshot().data.title).toBe("edited");
        expect(old.data.title).not.toBe("edited");
        expect(handle.getSnapshot()).toBe(initial);
        expect(listener).toHaveBeenCalledTimes(calls);
        expect(renderA).toHaveBeenCalledTimes(1);
        expect(renderB).not.toHaveBeenCalled();
        expect(f.loads).toHaveLength(reads);
        f.change(task("a", "q", "edited"));
        await expect.poll(() => handle.getSnapshot()).not.toBe(initial);
        const next = handle.getSnapshot();
        if (next.status !== "ready") throw Error("Expected rows");
        expect(next.data[0]!.lane).toBe("q");
        expect(next.data[0]!.preview).toBe(first);
        expect(next.data[1]).toBe(b);
        expect(renderA).toHaveBeenCalledTimes(1);
        detach.forEach((release) => release());
        // @ts-expect-error only fields in this projection can be masked
        if (false) f.live.liveQuery(cards, { fragments: ["missing"] });
    } finally {
        stop();
        await f.live.cleanup();
    }
});

test("a list fragment widens the included query with its filter and only loads the missing suffix for that parent", async () => {
    const names = (id: string) => Array.from({ length: 40 }, (_, i) => id + String(i).padStart(2, "0"));
    const f = await open(
        ["a", "b"].flatMap((id): Edit[] => [project(id, id), ...names(id).map((k) => task(k, id))])
    );
    const projects = query.from({ project: "Project" }).select(({ project }) => ({
        tasks: query
            .from({ task: related(project, "tasks") })
            .where(({ task }) => ne(task.title, "a39"))
            .orderBy(({ task }) => task.title)
            .limit(5)
            .select(({ task }) => ({ label: task.title })),
    }));
    const handle = f.live.liveQuery(projects, { fragments: ["tasks"] });
    const stop = handle.subscribe(() => {});
    try {
        await expect.poll(() => handle.getSnapshot().status).toBe("ready");
        const ready = handle.getSnapshot();
        if (ready.status !== "ready") throw Error("Expected ready");
        const [a, b] = ready.data;
        const initial = b!.tasks.getSnapshot();
        expect(initial.data.map((r) => r.label)).toEqual(names("b").slice(0, 5));
        expect(a!.tasks.initialLimit).toBe(5);
        f.scans.length = 0;
        const child = a!.tasks.withLimit(25);
        const childStop = child.subscribe(() => {});
        try {
            await expect.poll(() => child.getSnapshot().status).toBe("ready");
            const result = child.getSnapshot();
            if (result.status !== "ready") throw Error("Expected ready");
            expect(result.data.map((r) => r.label)).toEqual(names("a").slice(0, 25));
            expect(b!.tasks.getSnapshot()).toBe(initial);
            expect(f.scans).toHaveLength(1);
            expect(f.scans[0]).toMatchObject({
                objectType: "Task",
                query: { limit: 20, after: { key: "a08" } },
            });
            expect(JSON.stringify(f.scans[0]?.query?.where)).not.toContain('"b"');
        } finally {
            childStop();
        }
    } finally {
        stop();
        await f.live.cleanup();
    }
});

test("Effect streams and UI subscribers share one producer until the last consumer leaves", async () => {
    const f = await open([task("a", "p"), project("p", "West")]);
    try {
        const ui = f.live.liveQuery(tasks);
        const seen = record();
        const stop = ui.subscribe(seen);
        await expect.poll(() => seen.results.length).toBe(1);
        const held = f.watches.size;
        const reads = f.loads.length;
        const values: unknown[] = [];
        const stream = f.live.effect.liveQuery(tasks);
        const fiber = Effect.runFork(
            Stream.runForEach(stream, (rows) =>
                Effect.sync(() => {
                    values.push(rows);
                })
            )
        );
        await expect.poll(() => values.length).toBe(1);
        expect(values[0]).toBe(seen.results[0]);
        expect(f.watches.size).toBe(held);
        expect(f.loads.length).toBe(reads);
        stop();
        f.change(task("a", "p", "edited"));
        await expect.poll(() => values.at(-1)).toMatchObject([{ id: "a", title: "edited" }]);
        expect(await Effect.runPromise(f.live.effect.query(tasks, { readFrom: "local" }))).toEqual(
            values.at(-1)
        );
        await Effect.runPromise(Fiber.interrupt(fiber));
        await expect.poll(() => f.watches.size).toBe(0);
        expect(ui.getSnapshot().status).toBe("loading");
    } finally {
        await f.live.cleanup();
    }
});

test("closing a view ends active and future Effect streams even outside its scope", async () => {
    const f = await open([task("a", "p"), project("p", "West")]);
    const stream = f.live.effect.liveQuery(tasks);
    const reader = Effect.runPromise(Stream.runDrain(stream));
    await expect.poll(() => f.watches.size).toBeGreaterThan(0);
    await f.live.cleanup();
    await reader;
    expect(await Effect.runPromise(Stream.runCollect(stream))).toEqual([]);
    expect(f.watches.size).toBe(0);
});

test("named reads join visible snapshots and let each replica advance on its own clock", async () => {
    const a = await open([task("a", "p"), task("b", "q"), project("p", "Wrong")]);
    const b = await open([project("p", "West"), project("q", "East")]);
    const c = await open([project("p", "Other")]);
    const named = queryBuilder<Tracker>("directory");
    const linked = query.from({ t: "Task" }).select(({ t }) => ({
        id: t.id,
        region: named
            .from({ p: "Project" })
            .where(({ p }) => eq(p.id, t.projectId))
            .select(({ p }) => ({ label: p.region }))
            .first(),
    }));
    const bound = { sources: { directory: b.live } };
    const start = [
        { id: "a", region: { label: "West" } },
        { id: "b", region: { label: "East" } },
    ];
    try {
        expect(await a.live.query(linked, bound)).toEqual(start);
        expect(await a.live.query(linked, { ...bound, readFrom: "local" })).toEqual([]);
        expect(a.watches.size + b.watches.size).toBe(0);
        const handle = a.live.liveQuery(linked, { ...bound, waitFor: "complete" });
        const other = a.live.liveQuery(linked, { sources: { directory: c.live }, waitFor: "complete" });
        const stop = handle.subscribe(() => {});
        const stopOther = other.subscribe(() => {});
        // All three source IDs, object types and entity keys can collide.
        expect(a.live.liveQuery(linked, { ...bound, waitFor: "complete" })).toBe(handle);
        expect(a.live.liveQuery(linked, { sources: { directory: c.live }, waitFor: "complete" })).toBe(other);
        expect(handle).not.toBe(other);
        await expect
            .poll(() => handle.getSnapshot())
            .toEqual({ status: "ready", data: start, completeness: "complete" });
        await expect
            .poll(() => other.getSnapshot())
            .toMatchObject({
                status: "ready",
                data: [
                    { id: "a", region: { label: "Other" } },
                    { id: "b", region: undefined },
                ],
            });
        expect(await a.live.query(linked, { ...bound, readFrom: "local" })).toEqual(start);
        b.change(project("p", "Updated"));
        await expect
            .poll(() => handle.getSnapshot())
            .toMatchObject({ data: [{ id: "a", region: { label: "Updated" } }, start[1]] });
        expect(other.getSnapshot()).toMatchObject({
            data: [{ id: "a", region: { label: "Other" } }, { id: "b" }],
        });
        a.source.apply = Effect.never;
        a.save(task("b", "p"));
        await expect
            .poll(() => handle.getSnapshot())
            .toMatchObject({
                data: [
                    { id: "a", region: { label: "Updated" } },
                    { id: "b", region: { label: "Updated" } },
                ],
            });
        stopOther();
        await expect.poll(() => c.watches.size).toBe(0);
        expect(b.watches.size).toBeGreaterThan(0);
        stop();
        await expect.poll(() => a.watches.size + b.watches.size).toBe(0);
    } finally {
        await Promise.all([a.live.cleanup(), b.live.cleanup(), c.live.cleanup()]);
    }
});

test("cross-replica EXISTS derives a bounded remote key demand and releases it on exit", async () => {
    const remote = await open(Array.from({ length: 1000 }, (_, i) => project("p" + i, "North")));
    const local = await open([task("t", "p1"), task("u", "p1")]);
    const choices = queryBuilder<Tracker>("choices");
    const selected = query
        .from({ p: "Project" })
        .where(({ p }) =>
            exists(
                choices.from({ t: "Task" }).where(({ t }) => eq(p.id, t.projectId)),
                { flip: true }
            )
        )
        .select(({ p }) => ({ selected: p.id }));
    try {
        const bound = { sources: { choices: local.live }, waitFor: "complete" as const };
        const handle = remote.live.liveQuery(selected, bound);
        const stop = handle.subscribe(() => {});
        await expect
            .poll(() => handle.getSnapshot())
            .toMatchObject({ status: "ready", data: [{ selected: "p1" }] });
        expect(remote.scans).toHaveLength(1);
        expect(remote.scans[0]!.query?.where).toBeDefined();
        local.change(task("u", "p9"));
        await expect
            .poll(() => handle.getSnapshot())
            .toMatchObject({ data: [{ selected: "p1" }, { selected: "p9" }] });
        local.change(task("u"));
        local.change(task("t"));
        await expect.poll(() => handle.getSnapshot()).toMatchObject({ data: [] });
        await expect.poll(() => remote.watches.size).toBe(0);
        expect(local.watches.size).toBeGreaterThan(0);
        stop();
        await expect.poll(() => local.watches.size).toBe(0);
        await expect(remote.live.query(selected, { readFrom: "replica" })).rejects.toMatchObject({
            kind: "InvalidRequest",
        });
    } finally {
        await remote.live.cleanup();
        await local.live.cleanup();
    }
});
