import { BackendError, projectBackendError } from "@party-stack/ontology-backend";
import { executeQuery } from "@party-stack/ontology-backend/query";
import { o } from "@party-stack/ontology-spec";
import { eq, field, literal } from "@party-stack/ontology-spec/query/ir";
import { Effect } from "effect";
import { expect, expectTypeOf, test, vi } from "vite-plus/test";
import { distinctValues } from "./distinctValues.js";
import type { LiveOntology, LiveOntologyQueryOptions } from "./live/LiveOntology.js";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";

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
const options = { objectType: "Task", property: "status" } as const;
const live = (
    query: (document: QueryDocument, options?: LiveOntologyQueryOptions) => Promise<Record<string, unknown>>
) => ({ ir, query }) as LiveOntology;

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
    const source = live(query);
    const request = {
        ...options,
        direction: "desc" as const,
        where: eq(field("object", "open"), literal(true)),
        limit: 2,
    };
    expect(await distinctValues(source, request)).toEqual({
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
    expect(await distinctValues(source, { ...request, limit: 3 })).toEqual({
        status: "exact",
        values: ["open", "done", "active"],
        complete: true,
    });
});

test("maps null and omitted scalar groups to a single missing key, preserving zero and false", async () => {
    const source = live(async () => ({ groups: [{ value: 0 }, { value: null }, {}] }));
    expect(await distinctValues(source, { ...options, property: "points" })).toEqual({
        status: "exact",
        values: [0, undefined],
        complete: true,
    });
    expect(
        await distinctValues(
            live(async () => ({ groups: [{ value: false }] })),
            { ...options, property: "open" }
        )
    ).toEqual({ status: "exact", values: [false], complete: true });
    type Tasks = LiveOntology<{
        objectTypes: { Task: { status: string; points?: number } };
        actionTypes: {};
        functions: {};
    }>;
    const read = (tasks: Tasks) => distinctValues(tasks, { ...options, property: "points" });
    type Exact = Extract<Awaited<ReturnType<typeof read>>, { status: "exact" }>;
    expectTypeOf<Exact["values"][number]>().toEqualTypeOf<number | undefined>();
});

test("never returns values from incomplete provider results, including after error projection", async () => {
    for (const approximate of [true, false]) {
        const source = live(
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
        expect(await distinctValues(source, options)).toEqual({ status: "unsupported", reason: "inexact" });
    }
});

test("distinguishes unsupported operations from invalid requests, auth and availability failures", async () => {
    const query = vi.fn(async () => ({ groups: [] }));
    const source = live(query);
    expect(await distinctValues(source, { ...options, property: "tags" })).toMatchObject({
        status: "unsupported",
    });
    for (const request of [{ property: "unknown" }, { objectType: "Unknown" }, { limit: 0 }, { limit: 1.1 }])
        await expect(distinctValues(source, { ...options, ...request })).rejects.toMatchObject({
            kind: "InvalidRequest",
        });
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
        await expect(distinctValues(source, options)).rejects.toBe(failure);
    }
    for (const [operation, kind] of [
        ["query", "NotImplemented"],
        ["foundry.aggregateSubset", "InvalidRequest"],
    ] as const) {
        query.mockRejectedValueOnce(
            new BackendError({ operation, kind, message: "provider error", retryable: false })
        );
        expect(await distinctValues(source, options)).toMatchObject({ status: "unsupported" });
    }
});

test("rejects malformed groups without interpreting them as a missing choice", async () => {
    for (const groups of [null, [null], [{ unexpected: "x" }], [{ value: 42 }], [{ value: [] }]]) {
        await expect(
            distinctValues(
                live(async () => ({ groups })),
                options
            )
        ).rejects.toMatchObject({ kind: "InvalidResponse" });
    }
});

test("forwards cancellation and drops a response from a superseded request", async () => {
    const controller = new AbortController();
    const { signal } = controller;
    const query = vi.fn(async (_: QueryDocument, settings?: LiveOntologyQueryOptions) => {
        expect(settings?.signal).toBe(signal);
        controller.abort(new Error("cancelled"));
        return { groups: [] };
    });
    const source = live(query);
    await expect(distinctValues(source, { ...options, signal })).rejects.toThrow("cancelled");
    await expect(distinctValues(source, { ...options, signal })).rejects.toThrow("cancelled");
    expect(query).toHaveBeenCalledTimes(1);
});
