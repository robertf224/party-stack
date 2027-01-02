import {
    createOntologyServerClient,
    createOntologyReplica,
    type OntologyReplicaOptions,
} from "@party-stack/ontology";
import {
    objectExecutor,
    BackendError,
    defaultReadLimits,
    makeOntologyBackend,
} from "@party-stack/ontology-backend";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { makeReplicaHost } from "@party-stack/ontology-host";
import { replicaResolver, makeOntologyServer } from "@party-stack/ontology-server";
import { Type } from "@party-stack/ontology-spec";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { localClient } from "@party-stack/ontology/local";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { createLiveQueryCollection, eq, inArray, queryOnce, upper } from "@tanstack/db";
import { Effect, Exit, Layer, Queue, Scope, Stream } from "effect";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { createTanStackDb } from "./client.js";
import { makeReplicatedCollection } from "./collections.js";
import { ontologyCollections } from "./descriptors.js";
import type { ReadLimits, SubsetWatchEvent } from "@party-stack/ontology-backend";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { InitialQueryBuilder, QueryBuilder } from "@tanstack/db";

// From a live query to the source, under read limits. The source counts the rows of every read,
// so a test can say how many rows a list read, and that a failed one read no more than its budget.

const property = (name: string, type: OntologyIR["objectTypes"][number]["properties"][number]["type"]) => ({
    name,
    displayName: name,
    type,
});
const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Task",
            displayName: "Task",
            pluralDisplayName: "Tasks",
            primaryKey: "id",
            properties: [
                property("id", Type.string({})),
                property("title", Type.string({})),
                property("status", Type.string({})),
                property("ownerId", Type.string({})),
                property("group", Type.string({})),
            ],
        },
        {
            name: "Person",
            displayName: "Person",
            pluralDisplayName: "People",
            primaryKey: "id",
            properties: [property("id", Type.string({})), property("name", Type.string({}))],
        },
    ],
};
const size = 500;
const pad = (index: number) => String(index).padStart(4, "0");
const source = (readLimits?: ReadLimits) => {
    const rows: Record<string, { id: string; [name: string]: string }[]> = {
        Task: Array.from({ length: size }, (_, index) => ({
            id: `t${pad(index)}`,
            title: `Title ${pad(index)}`,
            status: index % 2 ? "open" : "done",
            ownerId: `p${pad(index % 10)}`,
            // Five tasks a group.
            group: `g${pad(Math.floor(index / 5))}`,
        })),
        Person: Array.from({ length: 10 }, (_, index) => ({ id: `p${pad(index)}`, name: `Person ${index}` })),
    };
    const reads: { readonly type: string; readonly limit: number | undefined; readonly rows: number }[] = [];
    const failures: BackendError[] = [];
    const watches = new Set<Queue.Queue<SubsetWatchEvent>>();
    const backend = makeOntologyBackend({
        ir,
        name: "counting",
        networks: [],
        sourceId: "counting",
        supportsIdempotency: true,
        ...(readLimits ? { readLimits } : {}),
        executeFunction: () => Effect.void,
        applyAction: (request) => Effect.succeed({ operationId: request.id, outcome: "committed" as const }),
        watch: () =>
            Effect.acquireRelease(
                Effect.tap(Queue.unbounded<SubsetWatchEvent>(), (queue) =>
                    Effect.sync(() => watches.add(queue))
                ),
                (queue) => Effect.sync(() => watches.delete(queue))
            ).pipe(Effect.map((queue) => Stream.fromQueue(queue))),
        execute: objectExecutor((request) =>
            Effect.gen(function* () {
                const failure = failures.shift();
                if (failure) return yield* failure;
                const subset = yield* compileObjectSubset(ir, request);
                const found = evaluateQuery(
                    rows[subset.objectType]!.map((value) => ({ key: value.id, value: { ...value } })),
                    subset.query ?? {}
                );
                reads.push({ type: subset.objectType, limit: subset.query?.limit, rows: found.length });
                return { complete: true, rows: found };
            })
        ),
    });
    /** Tells every watch that its rows may have changed. */
    const changed = () => {
        for (const queue of watches) Queue.offerUnsafe(queue, undefined);
    };
    return { backend, rows, reads, failures, changed };
};
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    vi.restoreAllMocks();
});
beforeEach(() => void vi.spyOn(console, "warn").mockImplementation(() => undefined));
const { objects, cachedObjects } = ontologyCollections({ Task: "id", Person: "id" });
test("collections share the borrowed replica and closing the adapter leaves native reads alive", async () => {
    const s = source();
    const view = await createOntologyReplica({ ir, backend: s.backend });
    const adapter = createTanStackDb(view);
    cleanups.push(() => view.cleanup(), adapter.cleanup);
    const cached = adapter.client.collection(cachedObjects.Task!);
    const collection = adapter.client.collection(objects.Task!);
    expect(adapter.client.collection(objects.Task!)).toBe(collection);
    expect(await queryOnce((q) => q.from({ task: cached }))).toEqual([]);
    expect(s.reads).toEqual([]);
    const rows = await queryOnce((q) =>
        q.from({ task: collection }).where(({ task }) => eq(task.id, "t0001"))
    );
    expect(rows).toMatchObject([{ id: "t0001" }]);
    expect(await queryOnce((q) => q.from({ task: cached }))).toMatchObject([{ id: "t0001" }]);
    expect(s.reads).toHaveLength(1);
    await adapter.cleanup();
    const { queryBuilder } = await import("@party-stack/ontology/query");
    const item = queryBuilder().from({ task: "Task" });
    expect(await view.query(item, { readFrom: "local" })).toMatchObject([{ id: "t0001" }]);
    expect(await view.query(item.limit(3))).toHaveLength(3);
});

function bind(view: Awaited<ReturnType<typeof createOntologyReplica>>) {
    const adapter = createTanStackDb(view);
    cleanups.push(() => view.cleanup(), adapter.cleanup);
    return {
        replica: view.replica,
        objects: {
            Task: adapter.client.collection(objects.Task!),
            Person: adapter.client.collection(objects.Person!),
        },
    };
}
type OntologyReplica = ReturnType<typeof bind>;
type Limits = Pick<OntologyReplicaOptions, "maxOverfetchFactor" | "maxUnboundedRows">;
const open = async (options: Limits & { readonly source?: ReadLimits } = {}) => {
    const { source: declared, ...limits } = options;
    const s = source(declared);
    const live = bind(await createOntologyReplica({ ir, backend: s.backend, ...limits }));
    return { ...s, live };
};
const failure = (load: Promise<unknown>) =>
    load.then(
        () => undefined,
        (error: unknown) => error
    );
const lexical = { direction: "asc", nulls: "last", stringSort: "lexical" } as const;
const locale = { direction: "asc", nulls: "last", stringSort: "locale" } as const;
type Build = (q: InitialQueryBuilder, live: OntologyReplica) => QueryBuilder<never>;
const list = (build: (q: InitialQueryBuilder, live: OntologyReplica) => unknown) => build as Build;
const run = (live: OntologyReplica, build: Build) =>
    queryOnce((q) => build(q, live)) as Promise<readonly { id: string }[]>;
const ids = (rows: readonly { id: string }[]) => rows.map((row) => row.id);

/** A list with the owner of each row, whose sort decides how many rows tie with its last one. */
const joined = (sort: "title" | "status") =>
    list((q, live) =>
        q
            .from({ task: live.objects.Task! })
            .leftJoin({ owner: live.objects.Person! }, ({ task, owner }) => eq(task.ownerId, owner.id))
            .orderBy(({ task }) => task[sort], lexical)
            .orderBy(({ task }) => task.id, lexical)
            .limit(5)
            .select(({ task, owner }) => ({ id: task.id, owner: owner?.name }))
    );

/** Limited lists whose limit cannot be sent, the tasks each shows, and what its error says. */
const unsendable = [
    [
        "a locale sort",
        list((q, live) =>
            q
                .from({ task: live.objects.Task! })
                .orderBy(({ task }) => task.title, locale)
                .limit(5)
        ),
        ["t0000", "t0001", "t0002", "t0003", "t0004"],
        'sorts "title" by locale',
    ],
    [
        "a locale sort after a stored one",
        list((q, live) =>
            q
                .from({ task: live.objects.Task! })
                .orderBy(({ task }) => task.status, lexical)
                .orderBy(({ task }) => task.title, locale)
                .limit(5)
        ),
        ["t0000", "t0002", "t0004", "t0006", "t0008"],
        'sorts "title" by locale',
    ],
    [
        "a computed filter",
        list((q, live) =>
            q
                .from({ task: live.objects.Task! })
                .where(({ task }) => eq(upper(task.title), "TITLE 0001"))
                .orderBy(({ task }) => task.title, lexical)
                .limit(5)
        ),
        ["t0001"],
        "computes a value with upper()",
    ],
    [
        "a filter that compares different types",
        list((q, live) =>
            q
                .from({ task: live.objects.Task! })
                .where(({ task }) => eq(task.status, 1 as never))
                .orderBy(({ task }) => task.title, lexical)
                .limit(5)
        ),
        [],
        'filter on "status"',
    ],
] as const;

test.each(unsendable)(
    "%s loads within its budget and is answered locally, and fails past it without showing part",
    async (_, build, shown, reason) => {
        // With only the 10,000-row ceiling all 500 candidates fit.
        const fits = await open({ source: { ...defaultReadLimits, maxOverfetchFactor: Infinity } });
        expect(ids(await run(fits.live, build))).toEqual(shown);
        expect(fits.reads.every((read) => read.limit === 10_001 && read.rows === size)).toBe(true);

        const tight = await open({ maxUnboundedRows: 100 });
        const error = await failure(run(tight.live, build));
        expect(error).toMatchObject({
            operation: "ontology.collection",
            kind: "NotImplemented",
            retryable: false,
        });
        expect(String(error)).toContain("would fetch more than 100 rows");
        expect(String(error)).toContain(reason);
        // Names properties and functions, never the values compared.
        expect(String(error)).not.toContain("TITLE 0001");
        expect(tight.reads.length).toBeGreaterThan(0);
        expect(tight.reads.every((read) => read.limit === 101)).toBe(true);
    }
);

test("the overfetch factor sets the budget of a limited list, and maxUnboundedRows caps it", async () => {
    // Five tasks are in group g0001, ten in g0001 or g0002.
    const tasks = (live: OntologyReplica, groups: string[], limit: number) =>
        run(
            live,
            list((q) =>
                q
                    .from({ task: live.objects.Task! })
                    .where(({ task }) => inArray(task.group, groups))
                    .orderBy(({ task }) => task.title, locale)
                    .limit(limit)
            )
        );
    const half = await open({ maxOverfetchFactor: 1.5 });
    // 4 × 1.5: six rows may load, and five match.
    expect(await tasks(half.live, ["g0001"], 4)).toHaveLength(4);
    await expect(tasks(half.live, ["g0001", "g0002"], 4)).rejects.toThrow("would fetch more than 6 rows");
    expect(half.reads.every((read) => read.limit !== undefined && read.limit <= 7 && read.rows <= 7)).toBe(
        true
    );
    const exact = await open({ maxOverfetchFactor: 1 });
    await expect(tasks(exact.live, ["g0001"], 4)).rejects.toThrow("would fetch more than 4 rows");
    expect(await tasks(exact.live, ["g0001"], 5)).toHaveLength(5);
    // The factor allows 20 rows, but no list loads more than 8 it did not ask for.
    const capped = await open({ maxOverfetchFactor: 4, maxUnboundedRows: 8 });
    await expect(tasks(capped.live, ["g0001", "g0002"], 5)).rejects.toThrow("would fetch more than 8 rows");
    // A list that asks for more than maxUnboundedRows may still load what it asks for.
    expect(await tasks(capped.live, ["g0001", "g0002"], 10)).toHaveLength(10);
});

test("a list without a limit loads up to maxUnboundedRows, or the primary keys it names", async () => {
    const all = list((q, live) => q.from({ task: live.objects.Task! }));
    const fits = await open({ source: { ...defaultReadLimits, maxOverfetchFactor: Infinity } });
    expect(await run(fits.live, all)).toHaveLength(size);
    expect(fits.reads).toEqual([{ type: "Task", limit: 10_001, rows: size }]);

    const tight = await open({ maxUnboundedRows: 100 });
    const error = await failure(run(tight.live, all));
    expect(error).toMatchObject({ kind: "NotImplemented" });
    expect(String(error)).toContain("without a limit");
    expect(tight.reads.every((read) => read.rows <= 101)).toBe(true);
    // 150 primary keys ask for 150 rows themselves.
    const named = Array.from({ length: 150 }, (_, index) => `t${pad(index)}`);
    expect(
        await run(
            tight.live,
            list((q, live) =>
                q.from({ task: live.objects.Task! }).where(({ task }) => inArray(task.id, named))
            )
        )
    ).toHaveLength(150);
    // None may load: only an empty result fits.
    const none = await open({ maxUnboundedRows: 0 });
    expect(
        await run(
            none.live,
            list((q, live) =>
                q.from({ task: live.objects.Task! }).where(({ task }) => eq(task.status, "late"))
            )
        )
    ).toEqual([]);
    await expect(run(none.live, all)).rejects.toMatchObject({ kind: "NotImplemented" });
});

test("a window the source sorts and filters loads as asked, however large", async () => {
    const { live, reads } = await open({ maxOverfetchFactor: 1, maxUnboundedRows: 0 });
    const tasks = createLiveQueryCollection((q) =>
        q
            .from({ task: live.objects.Task! })
            .where(({ task }) => eq(task.status, "open"))
            .orderBy(({ task }) => task.title, lexical)
            .limit(5)
    );
    cleanups.push(() => tasks.cleanup());
    await tasks.preload();
    expect(tasks.toArray.map((task) => task.id)).toEqual(["t0001", "t0003", "t0005", "t0007", "t0009"]);
    await tasks.utils.setWindow({ offset: 0, limit: 200 });
    expect(tasks.toArray).toHaveLength(200);
    expect(reads.every((read) => read.limit !== undefined && read.limit <= 200)).toBe(true);
});

test("a limit of 0 and a short list of primary keys load whatever the sort", async () => {
    const { live, reads } = await open({ maxOverfetchFactor: 1, maxUnboundedRows: 0 });
    const named = (keys: string[]) =>
        list((q) =>
            q
                .from({ task: live.objects.Task! })
                .where(({ task }) => inArray(task.id, keys))
                .orderBy(({ task }) => task.title, locale)
                .limit(5)
        );
    expect(ids(await run(live, named(["t0007", "t0003", "t0003"])))).toEqual(["t0003", "t0007"]);
    expect(reads.map((read) => read.rows)).toEqual([2]);
    // Six keys for five rows: the source would have to sort them.
    await expect(
        run(live, named(Array.from({ length: 6 }, (_, index) => `t${pad(index)}`)))
    ).rejects.toMatchObject({ kind: "NotImplemented" });
    // A subscriber can ask for nothing with a sort that cannot be sent; no demand is acquired.
    reads.length = 0;
    const subscription = live.objects.Task!.subscribeChanges(() => undefined, {
        includeInitialState: true,
        orderBy: [{ expression: eq(1, 1) as never, compareOptions: locale }],
        limit: 0,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(subscription.lastError).toBeUndefined();
    subscription.unsubscribe();
    expect(reads).toEqual([]);
});

test("a list that fails for its size fails alone: other lists of its type keep working", async () => {
    const { live } = await open({ maxUnboundedRows: 100 });
    const open5 = createLiveQueryCollection((q) =>
        q
            .from({ task: live.objects.Task! })
            .orderBy(({ task }) => task.title, lexical)
            .limit(5)
    );
    cleanups.push(() => open5.cleanup());
    await open5.preload();
    await expect(run(live, unsendable[0][1])).rejects.toMatchObject({ kind: "NotImplemented" });
    expect(open5.status).toBe("ready");
    expect(live.objects.Task!.status).toBe("ready");
    expect(open5.toArray).toHaveLength(5);
});

test("a list that loaded within its budget reports its error while more rows match", async () => {
    const { live, rows, changed } = await open({ maxUnboundedRows: 300 });
    const opened = createLiveQueryCollection((q) =>
        q.from({ task: live.objects.Task! }).where(({ task }) => eq(task.status, "open"))
    );
    cleanups.push(() => opened.cleanup());
    await opened.preload();
    expect(opened.toArray).toHaveLength(250);
    expect(opened.health.hasErrors).toBe(false);
    // 310 match now. As for any sync problem after a first load, the rows stay.
    const reopened = rows.Task!.slice(0, 120).filter((task) => task.status === "done");
    for (const task of reopened) task.status = "open";
    changed();
    await vi.waitFor(() => expect(opened.health.hasErrors).toBe(true), { timeout: 2_000 });
    expect(JSON.stringify(opened.health)).toContain("would fetch more than 300 rows");
    expect(live.objects.Task!.status).toBe("ready");
    for (const task of reopened) task.status = "done";
    changed();
    await vi.waitFor(() => expect(opened.health.hasErrors).toBe(false), { timeout: 2_000 });
    expect(opened.toArray).toHaveLength(250);
});

test("a view may tighten each source limit, never raise it", async () => {
    const locales = unsendable[0][1];
    // A local setting cannot bypass a backend cap.
    const raised = await open({ source: { maxOverfetchFactor: Infinity, maxUnboundedRows: 100 } });
    await expect(run(raised.live, locales)).rejects.toThrow("would fetch more than 100 rows");
    const own = await open({
        source: { maxOverfetchFactor: Infinity, maxUnboundedRows: 100 },
        maxUnboundedRows: 1_000,
    });
    await expect(run(own.live, locales)).rejects.toThrow("would fetch more than 100 rows");
    // The view sets a factor, and keeps the source's cap.
    const factor = await open({
        source: { maxOverfetchFactor: Infinity, maxUnboundedRows: 100 },
        maxOverfetchFactor: 2,
    });
    await expect(run(factor.live, locales)).rejects.toThrow("would fetch more than 10 rows");
});

test("a source that holds its reads to no limits leaves its views unlimited, unless they set some", async () => {
    const free = await open();
    expect(await run(free.live, unsendable[0][1])).toHaveLength(5);
    expect(free.reads).toEqual([{ type: "Task", limit: undefined, rows: size }]);
    const own = await open({ maxOverfetchFactor: 2 });
    await expect(run(own.live, unsendable[0][1])).rejects.toThrow(
        "would fetch more than 10 rows (maxOverfetchFactor 2, maxUnboundedRows Infinity)"
    );
});

test("Infinity for both limits loads every matching row, as before", async () => {
    const { live, reads } = await open({ maxOverfetchFactor: Infinity, maxUnboundedRows: Infinity });
    expect(await run(live, unsendable[0][1])).toHaveLength(5);
    expect(reads).toEqual([{ type: "Task", limit: undefined, rows: size }]);
});

test.each([
    [{ maxOverfetchFactor: 0.5 }, "maxOverfetchFactor"],
    [{ maxOverfetchFactor: Number.NaN }, "maxOverfetchFactor"],
    [{ maxUnboundedRows: -1 }, "maxUnboundedRows"],
    [{ maxUnboundedRows: 1.5 }, "maxUnboundedRows"],
    [{ maxUnboundedRows: Number.NaN }, "maxUnboundedRows"],
] as const)("rejects invalid limits %o", async (limits, name) => {
    const s = source();
    const error = await failure(createOntologyReplica({ ir, backend: s.backend, ...limits }));
    expect(error).toMatchObject({ kind: "InvalidConfiguration", retryable: false });
    expect(String(error)).toContain(name);
});

test("a second collection cannot relax the underlying replica read limits", async () => {
    const { live } = await open({ maxUnboundedRows: 100 });
    await expect(run(live, unsendable[0][1])).rejects.toMatchObject({ kind: "NotImplemented" });
    const scope = Effect.runSync(Scope.make());
    cleanups.push(() => Effect.runPromise(Scope.close(scope, Exit.void)));
    const all = await Effect.runPromise(
        Scope.provide(
            makeReplicatedCollection<{ id: string; title: string }>({
                id: "all-tasks",
                replica: live.replica,
                objectType: "Task",
                getKey: (task) => task.id,
                maxUnboundedRows: Infinity,
            }),
            scope
        )
    );
    const shown = queryOnce((q) =>
        q
            .from({ task: all })
            .orderBy(({ task }) => task.title, locale)
            .limit(5)
    );
    await expect(shown).rejects.toThrow("would fetch more than 100 rows");
});

test("a client uses its own candidate budget independently of the server", async () => {
    const s = source({ maxOverfetchFactor: 1, maxUnboundedRows: 100 });
    const server = Effect.gen(function* () {
        const platform = yield* Layer.build(Platform.layer(MemoryRuntime.layer));
        const localReplicas = yield* makeReplicaHost({
            resolve: {
                tasks: {
                    definition: { kind: "static", ir },
                    backend: s.backend,
                },
            },
        }).pipe(Effect.provideContext(platform));
        return yield* makeOntologyServer({
            enableRealtime: true,
            resolve: replicaResolver(localReplicas, { dangerouslyAllowInternalAccess: true }),
        });
    });
    const client = await createOntologyServerClient(localClient(server));
    cleanups.push(() => client.cleanup());
    const live = bind(
        await createOntologyReplica({
            client,
            ontology: "tasks",
            maxOverfetchFactor: 2,
            maxUnboundedRows: 150,
        })
    );
    await expect(run(live, unsendable[0][1])).rejects.toThrow(
        "would fetch more than 10 rows (maxOverfetchFactor 2, maxUnboundedRows 150)"
    );
    expect(s.reads.some((read) => read.rows === 11)).toBe(true);
    await expect(
        run(
            live,
            list((q, live) => q.from({ task: live.objects.Task! }))
        )
    ).rejects.toThrow("would fetch more than 150 rows");
});

/** Limits TanStack DB removes before the collection sees the read. */
const removed = [
    [
        "fn.where",
        list((q, live) =>
            q
                .from({ task: live.objects.Task! })
                .fn.where((row) => row.task.status === "open")
                .orderBy(({ task }) => task.title, lexical)
                .limit(5)
        ),
    ],
    [
        "a computed sort",
        list((q, live) =>
            q
                .from({ task: live.objects.Task! })
                .orderBy(({ task }) => upper(task.title), lexical)
                .limit(5)
        ),
    ],
    [
        "a custom comparator",
        list((q, live) =>
            q
                .from({ task: live.objects.Task! })
                .orderBy(({ task }) => task.title, {
                    direction: "asc",
                    nulls: "last",
                    stringSort: "custom",
                    compare: (a: unknown, b: unknown) => String(a).localeCompare(String(b)),
                } as never)
                .limit(5)
        ),
    ],
    [
        "an inner join",
        list((q, live) =>
            q
                .from({ task: live.objects.Task! })
                .innerJoin({ owner: live.objects.Person! }, ({ task, owner }) => eq(task.ownerId, owner.id))
                .orderBy(({ task }) => task.title, lexical)
                .limit(5)
                .select(({ task }) => ({ id: task.id }))
        ),
    ],
    [
        "distinct",
        list((q, live) =>
            q
                .from({ task: live.objects.Task! })
                .select(({ task }) => ({ status: task.status }))
                .distinct()
                .orderBy(({ task }) => task.status, lexical)
                .limit(5)
        ),
    ],
] as const;
test.each(removed)("%s, whose limit TanStack DB removes, is held to maxUnboundedRows", async (_, build) => {
    const fits = await open({ source: { ...defaultReadLimits, maxOverfetchFactor: Infinity } });
    expect((await run(fits.live, build)).length).toBeGreaterThan(0);
    expect(fits.reads.every((read) => read.limit !== undefined)).toBe(true);
    const tight = await open({ maxUnboundedRows: 100 });
    await expect(run(tight.live, build)).rejects.toMatchObject({ kind: "NotImplemented", retryable: false });
    expect(tight.reads.every((read) => read.rows <= 101)).toBe(true);
});

test("a joined list reads the rows that tie with its last one within its budget", async () => {
    const { live, reads } = await open({ maxUnboundedRows: 100 });
    expect(ids(await run(live, joined("title")))).toEqual(
        Array.from({ length: 5 }, (_, index) => `t${pad(index)}`)
    );
    // Half of the type ties on its status.
    await expect(run(live, joined("status"))).rejects.toThrow('tie with its last row on "status"');
    expect(reads.every((read) => read.rows <= 101)).toBe(true);
    const fits = await open({ source: { ...defaultReadLimits, maxOverfetchFactor: Infinity } });
    expect(await run(fits.live, joined("status"))).toHaveLength(5);
});

const growJoined = async (limits: Parameters<typeof open>[0]) => {
    const { live, reads } = await open(limits);
    const tasks = createLiveQueryCollection((q) =>
        q
            .from({ task: live.objects.Task! })
            .leftJoin({ owner: live.objects.Person! }, ({ task, owner }) => eq(task.ownerId, owner.id))
            .orderBy(({ task }) => task.title, lexical)
            .limit(5)
    );
    cleanups.push(() => tasks.cleanup());
    await tasks.preload();
    reads.length = 0;
    const grown = Promise.resolve(tasks.utils.setWindow({ offset: 0, limit: 20 }));
    return { tasks, reads, grown };
};

test("a joined list grows within its budget, and fails without loading more past it", async () => {
    const fits = await growJoined({ source: { ...defaultReadLimits, maxOverfetchFactor: Infinity } });
    await fits.grown;
    expect(fits.tasks.toArray).toHaveLength(20);
    // People are read by primary key.
    expect(fits.reads.every((read) => read.type === "Person" || read.limit !== undefined)).toBe(true);
    const exact = await growJoined({ maxOverfetchFactor: 1 });
    await expect(exact.grown).rejects.toThrow("Open it with a larger limit");
    expect(exact.reads.every((read) => read.rows <= 21)).toBe(true);
    expect(exact.tasks.toArray).toHaveLength(5);
});

const interrupted = () =>
    new BackendError({
        operation: "foundry.loadSubset",
        kind: "Unavailable",
        retryable: true,
        message: "Interrupted.",
    });
const openTasks = (live: OntologyReplica) => {
    const tasks = createLiveQueryCollection((q) =>
        q
            .from({ task: live.objects.Task! })
            .orderBy(({ task }) => task.title, lexical)
            .limit(5)
    );
    cleanups.push(() => tasks.cleanup());
    return tasks;
};
test("a list whose read failed for now recovers when it is opened again, within its limit", async () => {
    const { live, reads, failures } = await open({ maxOverfetchFactor: 1 });
    failures.push(interrupted());
    await expect(openTasks(live).preload()).rejects.toMatchObject({ kind: "Unavailable", retryable: true });
    const again = openTasks(live);
    await again.preload();
    expect(again.toArray).toHaveLength(5);
    expect(reads.map((read) => read.rows)).toEqual([5]);
});

test("a list that fails while it grows falls back only within its budget", async () => {
    const { live, reads, failures } = await open({ maxOverfetchFactor: 1 });
    const tasks = openTasks(live);
    await tasks.preload();
    failures.push(interrupted());
    await expect(Promise.resolve(tasks.utils.setWindow({ offset: 0, limit: 50 }))).rejects.toBeDefined();
    // The rows it had stay. Retried in place, the loader asks for the whole type.
    expect(tasks.toArray).toHaveLength(5);
    await Promise.resolve(tasks.utils.setWindow({ offset: 0, limit: 50 })).catch(() => undefined);
    expect(reads.every((read) => read.limit !== undefined && read.rows <= 51)).toBe(true);
});
