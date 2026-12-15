import { BackendError, projectBackendError } from "@party-stack/ontology-backend";
import { executeQuery } from "@party-stack/ontology-backend/query";
import { o } from "@party-stack/ontology-spec";
import { eq, queryBuilder } from "@party-stack/ontology-spec/query";
import { field } from "@party-stack/ontology-spec/query/ir";
import { Effect } from "effect";
import { expect, expectTypeOf, test, vi } from "vite-plus/test";
import { makeLiveQuery } from "./runtime/query.js";
import type { OntologyIR, OntologyDefinition, QueryDocument } from "@party-stack/ontology-spec";

const ir: OntologyIR = {
    objectTypes: [
        {
            name: "Task",
            displayName: "Task",
            pluralDisplayName: "Tasks",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "Id", type: o.string({}) },
                { name: "status", displayName: "Status", type: o.string({}) },
                { name: "points", displayName: "Points", type: o.optional({ type: o.double({}) }) },
                { name: "open", displayName: "Open", type: o.boolean({}) },
                { name: "tags", displayName: "Tags", type: o.list({ elementType: o.string({}) }) },
            ],
        },
    ],
    linkTypes: [],
    types: [],
    actionTypes: [],
    functions: [],
};
const { from } = queryBuilder<{
    objectTypes: { Task: { status: string; points?: number; open: boolean; tags: string[] } };
    actionTypes: {};
    functions: {};
}>();
const tasks = from({ task: "Task" });
const statuses = tasks.distinct(({ task }) => task.status);

test("requests exact groups once and distinguishes a lookahead group from a provider estimate", async () => {
    const loadSubset = vi.fn(() => Effect.die("unexpected object load"));
    const aggregateSubset = vi.fn(() =>
        Effect.succeed({
            rows: [{ value: "open" }, { value: "done" }, { value: "active" }],
            approximate: false,
            truncated: false,
        })
    );
    const query = vi.fn(
        async (document: QueryDocument) =>
            (
                await Effect.runPromise(
                    executeQuery(document, {
                        reader: { ir, loadSubset, aggregateSubset },
                        aggregation: "pushdown",
                    })
                )
            ).value
    );
    const run = makeLiveQuery(ir, query);
    const request = (limit: number) =>
        tasks
            .where(({ task }) => eq(task.open, true))
            .limit(limit)
            .distinct(({ task }) => task.status, { direction: "desc" });
    expect(await run(request(2))).toEqual({
        status: "exact",
        values: ["open", "done"],
        complete: false,
    });
    expect(query.mock.calls[0]![0]).toMatchObject({ select: [{ value: { query: { page: { limit: 3 } } } }] });
    expect(loadSubset).not.toHaveBeenCalled();
    expect(aggregateSubset).toHaveBeenCalledExactlyOnceWith(
        "Task",
        expect.objectContaining({
            accuracy: "exact",
            where: expect.anything(),
            keys: [{ name: "value", expression: field("row", "status") }],
        })
    );
    expect(await run(request(3))).toEqual({
        status: "exact",
        values: ["open", "done", "active"],
        complete: true,
    });
});

test("maps null and omitted scalar groups to a single missing key, preserving zero and false", async () => {
    const read = makeLiveQuery(ir, async () => ({ result: [{ value: 0 }, { value: null }, {}] }));
    const result = await read(tasks.distinct(({ task }) => task.points));
    expect(result).toEqual({
        status: "exact",
        values: [0, undefined],
        complete: true,
    });
    if (result.status === "exact")
        expectTypeOf<(typeof result.values)[number]>().toEqualTypeOf<number | undefined>();
    const flags = makeLiveQuery(ir, async () => ({ result: [{ value: false }] }));
    expect(await flags(tasks.distinct(({ task }) => task.open))).toEqual({
        status: "exact",
        values: [false],
        complete: true,
    });
});

test("never returns values from incomplete provider results, including after error projection", async () => {
    for (const approximate of [true, false]) {
        const read = makeLiveQuery(
            ir,
            async (document) =>
                (
                    await Effect.runPromise(
                        executeQuery(document, {
                            reader: {
                                ir,
                                loadSubset: () => Effect.die("unexpected object load"),
                                aggregateSubset: () =>
                                    Effect.succeed({
                                        rows: [{ value: "open" }],
                                        approximate,
                                        truncated: !approximate,
                                    }),
                            },
                        }).pipe(Effect.mapError((e) => projectBackendError(e)))
                    )
                ).value
        );
        expect(await read(statuses)).toEqual({ status: "unsupported", reason: "inexact" });
    }
});

test("distinguishes unsupported operations from invalid requests, auth and availability failures", async () => {
    const query = vi.fn(async () => ({ result: [] }));
    const read = makeLiveQuery(ir, query);
    // A dynamic ontology doesn't know the column type until execution.
    const dynamic = (type: string, property: string) =>
        queryBuilder<OntologyDefinition>()
            .from({ row: type })
            .distinct(({ row }) => row[property]!);
    expect(await read(dynamic("Task", "tags"))).toMatchObject({ status: "unsupported" });
    for (const request of [dynamic("Task", "unknown"), dynamic("Unknown", "status")])
        await expect(read(request)).rejects.toMatchObject({ kind: "InvalidRequest" });
    expect(query).not.toHaveBeenCalled();
    for (const kind of [
        "InvalidRequest",
        "Forbidden",
        "Unauthenticated",
        "Unavailable",
        "InvalidResponse",
    ] as const) {
        const failure = new BackendError({
            kind,
            operation: "query",
            message: "provider error",
            retryable: false,
        });
        query.mockRejectedValueOnce(failure);
        await expect(read(statuses)).rejects.toBe(failure);
    }
    const invalid = new BackendError({
        operation: "foundry.aggregateSubset",
        kind: "InvalidRequest",
        message: "invalid filter",
        retryable: false,
    });
    query.mockRejectedValueOnce(invalid);
    await expect(read(statuses)).rejects.toBe(invalid);
    const unsupported = new BackendError({
        operation: "query",
        kind: "NotImplemented",
        message: "unsupported",
        retryable: false,
    });
    query.mockRejectedValue(unsupported);
    expect(await read(statuses)).toMatchObject({ status: "unsupported", reason: "unsupported" });
    await expect(read({ statuses, tasks })).rejects.toBe(unsupported);
});

test("rejects malformed groups without interpreting them as a missing choice", async () => {
    for (const groups of [null, [null], [{ unexpected: "x" }], [{ value: 42 }], [{ value: [] }]]) {
        const read = makeLiveQuery(ir, async () => ({ result: groups }));
        await expect(read(statuses)).rejects.toMatchObject({ kind: "InvalidResponse" });
    }
});

test("forwards cancellation and drops a response from a superseded request", async () => {
    const controller = new AbortController();
    const { signal } = controller;
    const query = vi.fn(async (_: QueryDocument, settings?: { signal?: AbortSignal }) => {
        expect(settings?.signal).toBe(signal);
        controller.abort(new Error("cancelled"));
        return { result: [] };
    });
    const read = makeLiveQuery(ir, query);
    await expect(read(statuses, { signal })).rejects.toThrow("cancelled");
    await expect(read(statuses, { signal })).rejects.toThrow("cancelled");
    expect(query).toHaveBeenCalledTimes(1);
});
