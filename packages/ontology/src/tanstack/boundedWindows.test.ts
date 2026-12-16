import { BackendError, makeOntologyBackend } from "@party-stack/ontology-backend";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { o } from "@party-stack/ontology-spec";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { MemoryRuntime, Runtimes } from "@party-stack/runtime";
import { createLiveQueryCollection, eq, inArray, queryOnce, upper } from "@tanstack/db";
import { Effect, Exit, Layer, Scope } from "effect";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { createOntologyClient } from "../client.js";
import { createLiveOntology, type LiveOntology, type LiveOntologyOptions } from "../live/LiveOntology.js";
import { localClient } from "../local.js";
import { makeReplicatedCollection } from "./collections.js";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { InitialQueryBuilder, QueryBuilder } from "@tanstack/db";

// From a live query to the source. The source counts the rows of every read, so a test can say
// that a refused list read nothing and that an allowed one read about its own window.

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
                property("id", o.string({})),
                property("title", o.string({})),
                property("status", o.string({})),
                property("ownerId", o.string({})),
            ],
        },
        {
            name: "Person",
            displayName: "Person",
            pluralDisplayName: "People",
            primaryKey: "id",
            properties: [property("id", o.string({})), property("name", o.string({}))],
        },
    ],
};
const size = 500;
const pad = (index: number) => String(index).padStart(4, "0");
const source = (options: { readonly strict?: boolean } = {}) => {
    const rows: Record<string, { id: string; [name: string]: string }[]> = {
        Task: Array.from({ length: size }, (_, index) => ({
            id: `t${pad(index)}`,
            title: `Title ${pad(index)}`,
            status: index % 2 ? "open" : "done",
            ownerId: `p${pad(index % 10)}`,
        })),
        Person: Array.from({ length: 10 }, (_, index) => ({ id: `p${pad(index)}`, name: `Person ${index}` })),
    };
    const reads: { readonly type: string; readonly limit: number | undefined; readonly rows: number }[] = [];
    const failures: BackendError[] = [];
    const backend = makeOntologyBackend({
        ir,
        name: "counting",
        sourceId: "counting",
        supportsIdempotency: true,
        requireBoundedWindows: options.strict,
        executeFunction: () => Effect.void,
        applyAction: (request) => Effect.succeed({ operationId: request.id, outcome: "committed" as const }),
        loadSubset: (request) =>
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
            }),
    });
    return { backend, rows, reads, failures };
};
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    vi.restoreAllMocks();
});
beforeEach(() => void vi.spyOn(console, "warn").mockImplementation(() => undefined));
const open = async (
    options: { readonly strict?: boolean } & Pick<LiveOntologyOptions, "requireBoundedWindows"> = {}
) => {
    const s = source(options);
    const live = await createLiveOntology({
        ir,
        backend: s.backend,
        ...("requireBoundedWindows" in options
            ? { requireBoundedWindows: options.requireBoundedWindows }
            : {}),
    });
    cleanups.push(() => live.cleanup());
    return { ...s, live };
};

const lexical = { direction: "asc", nulls: "last", stringSort: "lexical" } as const;
const locale = { direction: "asc", nulls: "last", stringSort: "locale" } as const;
type Build = (q: InitialQueryBuilder, live: LiveOntology) => QueryBuilder<never>;
const list = (build: (q: InitialQueryBuilder, live: LiveOntology) => unknown) => build as Build;
const run = (live: LiveOntology, build: Build) =>
    queryOnce((q) => build(q, live)) as Promise<readonly { id: string }[]>;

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

/** Limited lists the analyzer cannot send a limit for, with what the error says about each. */
const unsendable = [
    [
        "a locale sort",
        list((q, live) =>
            q
                .from({ task: live.objects.Task! })
                .orderBy(({ task }) => task.title, locale)
                .limit(5)
        ),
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
        "computes a value with upper()",
    ],
    [
        "a computed filter beside an exact one",
        list((q, live) =>
            q
                .from({ task: live.objects.Task! })
                .where(({ task }) => eq(task.status, "open"))
                .where(({ task }) => eq(upper(task.title), "TITLE 0001"))
                .orderBy(({ task }) => task.title, lexical)
                .limit(5)
        ),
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
        'filter on "status"',
    ],
] as const;

test.each(unsendable)(
    "%s loads every row by default, and nothing when the source is strict",
    async (_, build, reason) => {
        const permissive = await open();
        const shown = await run(permissive.live, build);
        expect(shown.length).toBeLessThanOrEqual(5);
        expect(permissive.reads.every((read) => read.limit === undefined)).toBe(true);
        expect(Math.max(...permissive.reads.map((read) => read.rows))).toBeGreaterThan(5);

        const strict = await open({ strict: true });
        const failure = await run(strict.live, build).then(
            () => undefined,
            (error: unknown) => error
        );
        expect(failure).toMatchObject({
            operation: "ontology.collection",
            kind: "NotImplemented",
            retryable: false,
        });
        expect(String(failure)).toContain(reason);
        expect(String(failure)).not.toContain("TITLE 0001");
        expect(strict.reads).toEqual([]);
    }
);

test("a strict view still loads and grows a list it can bound", async () => {
    const { live, reads } = await open({ strict: true });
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
    await tasks.utils.setWindow({ offset: 0, limit: 20 });
    expect(tasks.toArray).toHaveLength(20);
    expect(reads.every((read) => read.limit !== undefined && read.rows <= 25)).toBe(true);
});

test("a limit of 0 and a short list of primary keys are bounded whatever the sort", async () => {
    const { live, reads } = await open({ strict: true });
    const named = (ids: string[]) =>
        list((q) =>
            q
                .from({ task: live.objects.Task! })
                .where(({ task }) => inArray(task.id, ids))
                .orderBy(({ task }) => task.title, locale)
                .limit(5)
        );
    expect((await run(live, named(["t0007", "t0003", "t0003"]))).map((task) => task.id)).toEqual([
        "t0003",
        "t0007",
    ]);
    expect(reads.map((read) => read.rows)).toEqual([2]);
    // Six keys for five rows: the source would have to sort them.
    await expect(
        run(live, named(Array.from({ length: 6 }, (_, index) => `t${pad(index)}`)))
    ).rejects.toMatchObject({ kind: "NotImplemented" });
    // A subscriber can ask for nothing with a sort that cannot be sent; no demand is acquired.
    const subscription = live.objects.Task!.subscribeChanges(() => undefined, {
        includeInitialState: true,
        orderBy: [{ expression: eq(1, 1) as never, compareOptions: locale }],
        limit: 0,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(subscription.lastError).toBeUndefined();
    subscription.unsubscribe();
    expect(reads).toHaveLength(1);
});

test("a refused list fails alone: other lists of its type keep working", async () => {
    const { live } = await open({ strict: true });
    // Every row is held, so the refused list could be answered from the cache. It still fails, the
    // same as it would without them, rather than working only while this query is on screen.
    const everything = createLiveQueryCollection((q) => q.from({ task: live.objects.Task! }));
    cleanups.push(() => everything.cleanup());
    await everything.preload();
    await expect(run(live, unsendable[0][1])).rejects.toMatchObject({ kind: "NotImplemented" });
    // Refused only once its rows are counted, half of the type tying on its status.
    await expect(run(live, joined("status"))).rejects.toMatchObject({ kind: "NotImplemented" });
    expect(everything.status).toBe("ready");
    expect(live.objects.Task!.status).toBe("ready");
    expect(
        await run(
            live,
            list((q) => q.from({ task: live.objects.Task! }))
        )
    ).toHaveLength(size);
});

test("a view's own setting wins over its source, for one object type or all of them", async () => {
    const people = list((q, live) =>
        q
            .from({ person: live.objects.Person! })
            .orderBy(({ person }) => person.name, locale)
            .limit(5)
    );
    const tasks = unsendable[0][1];
    const relaxed = await open({ strict: true, requireBoundedWindows: { Person: false } });
    expect(await run(relaxed.live, people)).toHaveLength(5);
    await expect(run(relaxed.live, tasks)).rejects.toMatchObject({ kind: "NotImplemented" });
    const strict = await open({ requireBoundedWindows: { Task: true } });
    expect(await run(strict.live, people)).toHaveLength(5);
    await expect(run(strict.live, tasks)).rejects.toMatchObject({ kind: "NotImplemented" });
    const off = await open({ strict: true, requireBoundedWindows: false });
    expect(await run(off.live, tasks)).toHaveLength(5);
});

test("one query can opt out through a second collection over the same replica", async () => {
    const { live } = await open({ strict: true });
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
                requireBoundedWindows: false,
            }),
            scope
        )
    );
    const shown = await queryOnce((q) =>
        q
            .from({ task: all })
            .orderBy(({ task }) => task.title, locale)
            .limit(5)
    );
    expect(shown).toHaveLength(5);
});

test("a client learns from the server that its source is strict", async () => {
    const s = source({ strict: true });
    const server = Effect.gen(function* () {
        const platform = yield* Layer.build(Runtimes.layer(MemoryRuntime.layer));
        return yield* makeOntologyServer({
            enableRealtime: true,
            replicas: {},
            routes: {
                tasks: {
                    kind: "replica",
                    definition: { kind: "static", ir },
                    backend: s.backend,
                    dangerouslyAllowInternalAccess: true,
                },
            },
        }).pipe(Effect.provideContext(platform));
    });
    const client = await createOntologyClient(localClient(server));
    cleanups.push(() => client.cleanup());
    const live = await createLiveOntology({ client, ontology: "tasks" });
    cleanups.push(() => live.cleanup());
    await expect(run(live, unsendable[0][1])).rejects.toMatchObject({ kind: "NotImplemented" });
    expect(s.reads).toEqual([]);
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
test.each(removed)("%s is refused only where every read must be bounded", async (_, build) => {
    const limited = await open({ requireBoundedWindows: true });
    await run(limited.live, build);
    expect(limited.reads).toContainEqual({ type: "Task", limit: undefined, rows: size });
    const all = await open({ requireBoundedWindows: "all-reads" });
    await expect(run(all.live, build)).rejects.toMatchObject({ kind: "NotImplemented", retryable: false });
    expect(all.reads).toEqual([]);
});

test("where every read must be bounded, primary keys and windows load and unlimited lists do not", async () => {
    const { live, reads } = await open({ requireBoundedWindows: { Task: "all-reads", Person: "all-reads" } });
    expect(
        await run(
            live,
            list((q) => q.from({ task: live.objects.Task! }).where(({ task }) => eq(task.id, "t0004")))
        )
    ).toHaveLength(1);
    // The owner of each row is read by primary key.
    expect(await run(live, joined("title"))).toHaveLength(5);
    expect(Math.max(...reads.map((read) => read.rows))).toBeLessThanOrEqual(10);
    await expect(
        run(
            live,
            list((q) => q.from({ task: live.objects.Task! }))
        )
    ).rejects.toMatchObject({
        kind: "NotImplemented",
    });
});

test("a joined list reads the rows that tie with its last one only up to its own limit", async () => {
    const { live, reads } = await open({ strict: true });
    expect((await run(live, joined("title"))).map((task) => task.id)).toEqual(
        Array.from({ length: 5 }, (_, index) => `t${pad(index)}`)
    );
    // Half of the type ties on its status.
    await expect(run(live, joined("status"))).rejects.toThrow('tie with its last row on "status"');
    expect(Math.max(...reads.map((read) => read.rows))).toBeLessThanOrEqual(12);
});

const growJoined = async (strict: boolean) => {
    const { live, reads } = await open({ strict });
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

test("strict joined lists refuse growth before an unbounded read", async () => {
    const { tasks, reads, grown } = await growJoined(true);
    await expect(grown).rejects.toThrow("Open it with a larger limit");
    expect(reads).toEqual([]);
    expect(tasks.toArray).toHaveLength(5);
});

test("default joined lists load the remaining rows on growth", async () => {
    const { tasks, reads, grown } = await growJoined(false);
    await grown;
    expect(tasks.toArray).toHaveLength(20);
    expect(reads.some((read) => read.limit === undefined && read.rows > 400)).toBe(true);
});

const interrupted = () =>
    new BackendError({
        operation: "foundry.loadSubset",
        kind: "Unavailable",
        retryable: true,
        message: "Interrupted.",
    });
const openTasks = (live: LiveOntology) => {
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
    const { live, reads, failures } = await open({ strict: true });
    failures.push(interrupted());
    await expect(openTasks(live).preload()).rejects.toMatchObject({ kind: "Unavailable", retryable: true });
    const again = openTasks(live);
    await again.preload();
    expect(again.toArray).toHaveLength(5);
    expect(reads.map((read) => read.rows)).toEqual([9]);
});

test("a list that fails while it grows never falls back to every row", async () => {
    const { live, reads, failures } = await open({ strict: true });
    const tasks = openTasks(live);
    await tasks.preload();
    failures.push(interrupted());
    await expect(Promise.resolve(tasks.utils.setWindow({ offset: 0, limit: 50 }))).rejects.toBeDefined();
    // The rows it had stay. Retried in place, the loader asks for the whole type.
    expect(tasks.toArray).toHaveLength(5);
    await Promise.resolve(tasks.utils.setWindow({ offset: 0, limit: 50 })).catch(() => undefined);
    expect(reads.every((read) => read.limit !== undefined && read.rows < 80)).toBe(true);
});
