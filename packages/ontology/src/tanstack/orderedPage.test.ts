import { makeOntologyBackend } from "@party-stack/ontology-backend";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { o, type OntologyIR } from "@party-stack/ontology-spec";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { createCollection, createTransaction, eq, IR, type LoadSubsetOptions } from "@tanstack/db";
import { Effect } from "effect";
import { expect, expectTypeOf, test, vi } from "vite-plus/test";
import { createLiveOntology } from "../live/LiveOntology.js";
import { ontologyCollections } from "./descriptors.js";
import { getCollectionDemands } from "./diagnostics.js";
import { orderedPage, type OrderedPageSnapshot } from "./orderedPage.js";

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (cause: unknown) => void;
    const promise = new Promise<T>((accept, fail) => {
        resolve = accept;
        reject = fail;
    });
    return { promise, resolve, reject };
}

const ir: OntologyIR = {
    types: [],
    actionTypes: [],
    functions: [],
    linkTypes: [],
    objectTypes: [
        {
            name: "Task",
            displayName: "Task",
            pluralDisplayName: "Tasks",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: o.integer({}) },
                { name: "name", displayName: "Name", type: o.optional({ type: o.string({}) }) },
                { name: "done", displayName: "Done", type: o.boolean({}) },
            ],
        },
    ],
};

type Task = { id: number; name?: string; done: boolean };
type Tasks = { objectTypes: { Task: Task }; actionTypes: {}; functions: {} };
const tasks: Task[] = [
    { id: 30, name: "a", done: false },
    { id: 2, name: "a", done: false },
    { id: 3, name: "a", done: false },
    { id: 4, name: "b", done: false },
    { id: 1, name: "a", done: true },
    { id: 8, done: false },
    { id: 7, done: false },
    { id: 9, done: false },
];

async function live(data: Task[] = tasks) {
    const reads: { limit?: number; keys: (string | number)[] }[] = [];
    const backend = makeOntologyBackend({
        name: "tasks",
        sourceId: "tasks",
        ir,
        supportsIdempotency: false,
        loadSubset: (subset) =>
            Effect.gen(function* () {
                const { query } = yield* compileObjectSubset(ir, subset);
                const rows = evaluateQuery(
                    data.map((value) => ({ key: value.id, value })),
                    query ?? {}
                );
                reads.push({ limit: query?.limit, keys: rows.map(({ key }) => key) });
                return { rows, complete: true, fulfilledSubset: subset };
            }),
        applyAction: () => Effect.die("unexpected action"),
        executeFunction: () => Effect.die("unexpected function"),
    });
    const host = await createLiveOntology<Tasks>({ ir, backend });
    return { host, reads };
}

test("page reuses live collections and keeps cached and live collection types interchangeable", async () => {
    const { host, reads } = await live();
    try {
        const descriptors = ontologyCollections<Tasks>({ Task: "id" });
        const resolved = host.dbClient.collection(descriptors.objects.Task);
        const collection = host.objects.Task;
        expect(collection).toBe(resolved);
        expect(collection).toBe(host.objects.Task);
        expectTypeOf(host.cachedObjects.Task).toEqualTypeOf<typeof collection>();
        expectTypeOf(host.page<"Task">)
            .parameter(0)
            .toHaveProperty("orderBy")
            .toEqualTypeOf<keyof Task | undefined>();
        const page = host.page({ objectType: "Task", orderBy: "name", limit: 2 })!;
        expectTypeOf(page.current()).toEqualTypeOf<OrderedPageSnapshot<Task>>();
        expect(page.current()).toMatchObject({ rows: [], settled: false });
        expect(getCollectionDemands(collection)).toEqual([]);
        expect(reads).toEqual([]);
    } finally {
        await host.cleanup();
    }
});

test("seeks past ties and missing values, preserving the predicate and a single row of lookahead", async () => {
    const { host, reads } = await live();
    const options = {
        orderBy: "name" as const,
        limit: 2,
        where: eq(new IR.PropRef<boolean>(["done"]), false),
    };
    const seen: unknown[] = [];
    const controller = new AbortController();
    try {
        let after;
        do {
            const source = host.page({ objectType: "Task", ...options, after });
            expect(source).toBeDefined();
            const ready = deferred<OrderedPageSnapshot<Task>>();
            const stop = source!.subscribe({
                signal: controller.signal,
                next: (page) => {
                    if (page.settled) ready.resolve(page);
                },
                error: ready.reject,
            });
            const page = await ready.promise;
            seen.push(...page.rows.map(({ value }) => value.id));
            expect(seen.length).toBeLessThanOrEqual(tasks.length);
            expect(getCollectionDemands(host.objects.Task)).toMatchObject([
                { exact: true, query: { limit: 3 } },
            ]);
            after = page.next;
            stop();
        } while (after);
        expect(seen).toEqual([2, 3, 30, 4, 7, 8, 9]);
        // The replica requests four spare rows for small windows. It can reuse an
        // earlier read when the remaining suffix fits in the cached range.
        expect(reads.length).toBeGreaterThan(0);
        expect(reads.every(({ limit }) => limit === 7)).toBe(true);
        expect(reads.map(({ keys }) => keys[0])).toEqual([2, 30, 7]);
    } finally {
        controller.abort();
        await host.cleanup();
    }
});

test("tracks live edits and replenishes lost lookahead after an optimistic removal", async () => {
    const { host, reads } = await live(
        Array.from({ length: 50 }, (_, id) => ({ id, name: "task", done: false }))
    );
    const collection = host.objects.Task;
    const source = host.page({ objectType: "Task", orderBy: "name", limit: 2 })!;
    const tx = createTransaction({ autoCommit: false, mutationFn: async () => {} });
    const errors = vi.fn();
    const pages: unknown[][] = [];
    const stop = source.subscribe({
        next: (page) => {
            if (page.settled && page.next) pages.push(page.rows.map(({ value }) => value.id));
        },
        error: errors,
    });
    try {
        await vi.waitFor(() => expect(pages.at(-1)).toEqual([0, 1]));
        tx.mutate(() => {
            collection.delete([0, 1, 2, 3, 4]);
            collection.update(6, (row) => {
                row.name = "A";
            });
        });
        await vi.waitFor(() => expect(pages.at(-1)).toEqual([6, 5]));
        tx.rollback();
        await vi.waitFor(() => expect(pages.at(-1)).toEqual([0, 1]));
        expect(reads.map(({ limit }) => limit)).toEqual([7, 13]);
        expect(getCollectionDemands(collection)).toHaveLength(1);
        expect(errors).not.toHaveBeenCalled();
    } finally {
        stop();
        await host.cleanup();
    }
});

function pendingSource() {
    const pending = deferred<void>();
    const release = vi.fn();
    const loads = vi.fn((_request: LoadSubsetOptions) => pending.promise);
    const collection = createCollection<Task, string | number>({
        getKey: (row) => row.id,
        syncMode: "on-demand",
        sync: {
            supportsOrderedWindow: () => true,
            sync({ begin, write, commit, markReady }) {
                begin();
                write({ type: "insert", value: tasks[0]! });
                void commit();
                markReady();
                return { loadSubset: loads, unloadSubset: release };
            },
        },
    });
    const host = { ir, objects: { Task: collection } };
    return { host, collection, loads, release, pending };
}

test("publishes provisional rows offline and reports settlement even if the rows did not change", async () => {
    const { host, collection, loads, release, pending } = pendingSource();
    const page = orderedPage(host, { objectType: "Task", limit: 5 })!;
    expect(loads).not.toHaveBeenCalled();
    expectTypeOf<ReturnType<typeof page.current>["rows"][number]["value"]>().toEqualTypeOf<Task>();
    const next = vi.fn();
    const error = vi.fn();
    const stop = page.subscribe({ next, error });
    try {
        await vi.waitFor(() =>
            expect(next).toHaveBeenCalledWith(
                expect.objectContaining({ settled: false, rows: [expect.objectContaining({ key: 30 })] })
            )
        );
        expect(page.current()).toMatchObject({ settled: false, rows: [{ key: 30 }] });
        pending.resolve();
        await vi.waitFor(() =>
            expect(next).toHaveBeenLastCalledWith(expect.objectContaining({ settled: true, next: undefined }))
        );
        expect(loads).toHaveBeenCalledTimes(1);
        expect(error).not.toHaveBeenCalled();
    } finally {
        stop();
        await collection.cleanup();
    }
    expect(release).toHaveBeenCalledTimes(1);
});

test("a cancelled reader releases its own demand and ignores late responses", async () => {
    const { host, collection, loads, release, pending } = pendingSource();
    const page = orderedPage(host, { objectType: "Task", limit: 1 })!;
    const controller = new AbortController();
    const stale = vi.fn();
    const current = vi.fn();
    const error = vi.fn();
    const stop = page.subscribe({ next: stale, error, signal: controller.signal });
    const stopCurrent = page.subscribe({ next: current, error });
    controller.abort();
    stop();
    page.subscribe({ next: stale, error, signal: controller.signal })();
    try {
        pending.resolve();
        await vi.waitFor(() =>
            expect(current).toHaveBeenLastCalledWith(expect.objectContaining({ settled: true }))
        );
        expect(stale).not.toHaveBeenCalled();
        expect(error).not.toHaveBeenCalled();
        expect(loads).toHaveBeenCalledTimes(2);
        expect(release).toHaveBeenCalledTimes(1);
    } finally {
        stopCurrent();
        await collection.cleanup();
    }
    expect(release).toHaveBeenCalledTimes(2);
});

test("reports a rejected receipt once and releases the subscription", async () => {
    const { host, collection, release, pending } = pendingSource();
    const error = vi.fn();
    const stop = orderedPage(host, { objectType: "Task", limit: 1 })!.subscribe({ next: vi.fn(), error });
    try {
        const failure = new Error("page failed");
        pending.reject(failure);
        await vi.waitFor(() => expect(error).toHaveBeenCalledExactlyOnceWith(failure));
        expect(release).toHaveBeenCalledTimes(1);
    } finally {
        stop();
        await collection.cleanup();
    }
});

test("declines unsupported windows without starting an unbounded read", async () => {
    const { host, collection, loads } = pendingSource();
    try {
        collection.config.sync.supportsOrderedWindow = () => false;
        expect(orderedPage(host, { objectType: "Task", limit: 5 })).toBeUndefined();
        for (const limit of [0, -1, 1.2, Infinity, Number.MAX_SAFE_INTEGER]) {
            expect(() => orderedPage(host, { objectType: "Task", limit })).toThrow(RangeError);
        }
        expect(loads).not.toHaveBeenCalled();
    } finally {
        await collection.cleanup();
    }
});

test("an early source exception closes demand, including a synchronous failure", async () => {
    const { host, collection, loads } = pendingSource();
    const source = orderedPage(host, { objectType: "Task", limit: 5 })!;
    const error = vi.fn();
    const next = vi.fn();
    const failure = new Error("start failed");
    loads.mockImplementationOnce(() => {
        throw failure;
    });
    const stop = source.subscribe({ next, error });
    try {
        await vi.waitFor(() => expect(error).toHaveBeenCalledExactlyOnceWith(failure));
        expect(next).not.toHaveBeenCalled();
        expect(collection.subscriberCount).toEqual(0);
    } finally {
        stop();
        await collection.cleanup();
    }
});

test("a primary key cursor fetches the next bounded page without its prefix", async () => {
    const { host, reads } = await live(Array.from({ length: 1000 }, (_, id) => ({ id, done: false })));
    const source = host.page({ objectType: "Task", limit: 50, after: { key: 910 } })!;
    const result = deferred<OrderedPageSnapshot<Task>>();
    const stop = source.subscribe({
        next: (page) => {
            if (page.settled) result.resolve(page);
        },
        error: result.reject,
    });
    try {
        const page = await result.promise;
        expect(page.rows.map(({ key }) => key)).toEqual(Array.from({ length: 50 }, (_, i) => 911 + i));
        expect(page.next?.key).toBe(960);
        expect(reads).toHaveLength(1);
        expect(reads[0]!.keys[0]).toBe(911);
        expect(reads[0]!.limit).toBeLessThan(70);
    } finally {
        stop();
        await host.cleanup();
    }
});
