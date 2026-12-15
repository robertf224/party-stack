import {
    BasicIndex,
    createCollection,
    createLiveQueryCollection,
    createTransaction,
    eq,
    localOnlyCollectionOptions,
    Query,
    type LoadSubsetOptions,
} from "@tanstack/db";
import { expect, it, vi } from "vite-plus/test";

type Choice = { id: number; label?: string | null; active: boolean };
const ascending = { direction: "asc", nulls: "last", stringSort: "lexical" } as const;
const indexed = { autoIndex: "eager", defaultIndexType: BasicIndex } as const;
const choices = () =>
    createCollection(
        localOnlyCollectionOptions({
            ...indexed,
            getKey: (row: Choice) => row.id,
            initialData: [
                { id: 1, label: "A", active: true },
                { id: 2, label: "A", active: true },
                { id: 3, label: "B", active: false },
                { id: 4, label: "Z", active: true },
                { id: 5, active: true },
                { id: 6, label: null, active: true },
                { id: 7, label: "a", active: true },
            ],
        })
    );

it.each([
    { direction: "asc", nulls: "last", label: "A", id: 1, expected: [2, 4, 7, 5, 6] },
    { direction: "asc", nulls: "last", label: undefined, id: 5, expected: [6] },
    { direction: "desc", nulls: "first", label: null, id: 5, expected: [6, 7, 4, 1, 2] },
    { direction: "desc", nulls: "last", label: "Z", id: 4, expected: [1, 2, 5, 6] },
] as const)("seeks past ($label, $id) with $direction order and missing values $nulls", async (example) => {
    const items = choices();
    const { direction, nulls, label, id, expected } = example;
    const result = createLiveQueryCollection({
        query: (q) =>
            q
                .from({ item: items })
                .where(({ item }) => eq(item.active, true))
                .orderBy(({ item }) => item.label, { ...ascending, direction, nulls })
                .orderBy(({ item }) => item.id, ascending)
                .after([label, id])
                .select(({ item }) => ({ id: item.id }))
                .limit(5),
    });
    try {
        await result.preload();
        expect(result.toArray.map((row) => row.id)).toEqual(expected);
    } finally {
        await result.cleanup();
        await items.cleanup();
    }
});

it("seeks by key alone and rejects ambiguous or unsupported cursor shapes", async () => {
    const items = choices();
    const query = new Query().from({ item: items });
    const byKey = query.orderBy(({ item }) => item.id, "desc");
    const result = createLiveQueryCollection({ query: byKey.after([5]).limit(2) });
    try {
        await result.preload();
        expect(result.toArray.map((row) => row.id)).toEqual([4, 3]);
        expect(() => query.after([1])).toThrow(RangeError);
        expect(() => byKey.after([1, 2])).toThrow(RangeError);
        expect(() => byKey.after([null])).toThrow(TypeError);
        expect(() => byKey.after([Infinity])).toThrow(TypeError);
        expect(() =>
            query
                .orderBy(({ item }) => item.label, { stringSort: "locale" })
                .orderBy(({ item }) => item.id, ascending)
                .after(["A", 1])
        ).toThrow(TypeError);
    } finally {
        await result.cleanup();
        await items.cleanup();
    }
});

it("repairs only the bounded window if a cached row moves before the first request settles", async () => {
    const requests: LoadSubsetOptions[] = [];
    let move!: () => void;
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
        finish = resolve;
    });
    const items = createCollection<Choice, number>({
        ...indexed,
        getKey: (row) => row.id,
        syncMode: "on-demand",
        sync: {
            supportsOrderedWindow: () => true,
            sync({ begin, write, commit, markReady }) {
                begin();
                write({ type: "insert", value: { id: 1, label: "E", active: true } });
                void commit();
                markReady();
                move = () => {
                    begin();
                    write({ type: "update", value: { id: 1, label: "G", active: true } });
                    write({ type: "insert", value: { id: 2, label: "F", active: true } });
                    void commit();
                };
                return {
                    loadSubset(request) {
                        requests.push(request);
                        return pending;
                    },
                };
            },
        },
    });
    const result = createLiveQueryCollection({
        query: (q) =>
            q
                .from({ item: items })
                .orderBy(({ item }) => item.label, ascending)
                .orderBy(({ item }) => item.id, ascending)
                .after(["E", 0])
                .limit(2),
    });
    const subscription = result.subscribeChanges(() => {});
    try {
        await vi.waitFor(() => expect(requests).toHaveLength(1));
        expect(result.isReady()).toBe(false);
        move();
        await vi.waitFor(() => expect(requests).toHaveLength(2));
        expect(requests.map((request) => request.limit)).toEqual([2, 2]);
        expect(requests[1]).toMatchObject({
            refetch: true,
            where: {
                name: "after",
                args: [
                    expect.anything(),
                    { path: ["label"] },
                    { value: "E" },
                    { value: "asc:last" },
                    { path: ["id"] },
                    { value: 0 },
                    { value: "asc:last" },
                ],
            },
        });
        finish();
        await vi.waitFor(() => expect(result.isReady()).toBe(true));
        expect(result.toArray.map((row) => row.id)).toEqual([2, 1]);
        expect(requests).toHaveLength(2);
    } finally {
        finish();
        subscription.unsubscribe();
        await result.cleanup();
        await items.cleanup();
    }
});

function exactList(count: number, firstRead?: Promise<void>) {
    const rows = Array.from({ length: count }, (_, id) => ({ id, label: "A", active: true }));
    const limits: (number | undefined)[] = [];
    const items = createCollection<Choice, number>({
        ...indexed,
        getKey: (row) => row.id,
        syncMode: "on-demand",
        sync: {
            supportsOrderedWindow: () => true,
            sync({ begin, write, commit, markReady, collection }) {
                markReady();
                return {
                    async loadSubset({ limit }) {
                        limits.push(limit);
                        begin();
                        for (const value of rows.slice(0, limit))
                            write({ type: collection.has(value.id) ? "update" : "insert", value });
                        await commit();
                        if (limits.length === 1) await firstRead;
                    },
                };
            },
        },
    });
    const list = createLiveQueryCollection({
        query: (q) =>
            q
                .from({ item: items })
                .orderBy(({ item }) => item.label, ascending)
                .orderBy(({ item }) => item.id, ascending)
                .limit(3),
    });
    const subscription = list.subscribeChanges(() => {});
    return {
        items,
        list,
        limits,
        keys: () => list.toArray.map((row) => row.id),
        close: async () => {
            subscription.unsubscribe();
            await list.cleanup();
            await items.cleanup();
        },
    };
}

it.each([0, 1, 4])(
    "accepts a short exact window over %i rows without doubling the request",
    async (count) => {
        const { list, limits, keys, close } = exactList(count);
        try {
            await list.preload();
            expect(limits).toEqual([3]);
            if (count > 3) await list.utils.setWindow({ offset: 0, limit: 6 });
            expect(limits).toEqual(count > 3 ? [3, 6] : [3]);
            expect(keys()).toEqual(Array.from({ length: count }, (_, i) => i));
        } finally {
            await close();
        }
    }
);

it("refills an optimistic departure during a pending read and still grows the visible window", async () => {
    let finish!: () => void;
    const first = new Promise<void>((resolve) => {
        finish = resolve;
    });
    const { list, items, keys, limits, close } = exactList(9, first);
    const tx = createTransaction({ autoCommit: false, mutationFn: async () => {} });
    try {
        await vi.waitFor(() => expect(items.size).toBe(3));
        tx.mutate(() => items.delete([0, 1]));
        finish();
        await list.preload();
        expect(keys()).toEqual([2, 3, 4]);
        await list.utils.setWindow({ offset: 0, limit: 4 });
        expect(keys()).toEqual([2, 3, 4, 5]);
        expect(limits).toEqual([3, 5, 6]);
    } finally {
        finish();
        tx.rollback();
        await close();
    }
});
