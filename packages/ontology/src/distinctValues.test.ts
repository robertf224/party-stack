import { it } from "@effect/vitest";
import { BackendError, projectBackendError } from "@party-stack/ontology-backend";
import { executeQuery } from "@party-stack/ontology-backend/query";
import { o } from "@party-stack/ontology-spec";
import { eq, queryBuilder } from "@party-stack/ontology-spec/query";
import { field } from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery, type Query } from "@party-stack/ontology-storage";
import { Effect, Schema } from "effect";
import { expect, expectTypeOf, test, vi } from "vite-plus/test";
import { makeLiveQuery } from "./runtime/query.js";
import type { OntologyIR, OntologyDefinition, QueryDocument } from "@party-stack/ontology-spec";
import type { DistinctValues } from "@party-stack/ontology-spec/query";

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
    objectTypes: { Task: { id: string; status: string; points?: number; open: boolean; tags: string[] } };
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
    expect(query.mock.calls[0]![0]).toMatchObject({ select: [{ value: { query: { page: { limit: 4 } } } }] });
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

const Choices = Schema.Struct({
    tasks: Schema.Array(
        Schema.Struct({
            status: Schema.Literals(["todo", "done"]),
            points: Schema.Literals([0, 1, 2, "null", "missing"]),
        })
    ).check(Schema.isMaxLength(8)),
    limit: Schema.Literals([1, 2, 3, 4, "all"]),
    direction: Schema.Literals(["asc", "desc"]),
    nulls: Schema.Literals(["first", "last"]),
    pushdown: Schema.Boolean,
    /** Whether results cross a transport, which drops undefined fields. */
    encoded: Schema.Boolean,
});
it.effect.prop(
    "reports completeness over the values shown, whether the source or the replica groups them",
    [Choices],
    ([{ tasks: generated, limit, direction, nulls, pushdown, encoded }]) =>
        Effect.gen(function* () {
            const rows = generated.map((row, index) => {
                const id = `t${index}`;
                const points =
                    row.points === "null" ? null : row.points === "missing" ? undefined : row.points;
                return { key: id, value: { ...row, id, points, open: true, tags: [] } };
            });
            const loadSubset = (_type: string, scan?: Query) =>
                Effect.succeed(evaluateQuery(rows, scan ?? {}));
            // Native grouping keeps a missing value apart from null, as storage does.
            const aggregateSubset = (_type: string, { where }: Pick<Query, "where">) =>
                Effect.succeed({
                    rows: [...new Set(evaluateQuery(rows, { where }).map((row) => row.value.points))].map(
                        (value) => ({ value })
                    ),
                    approximate: false,
                    truncated: false,
                });
            const read = makeLiveQuery(ir, async (document) => {
                const { value } = await Effect.runPromise(
                    executeQuery(document, {
                        reader: { ir, loadSubset, ...(pushdown ? { aggregateSubset } : {}) },
                        aggregation: pushdown ? "pushdown" : "evaluate",
                    })
                );
                return encoded ? (JSON.parse(JSON.stringify(value)) as typeof value) : value;
            });
            const choices = (source = tasks) =>
                (limit === "all" ? source : source.limit(limit)).distinct(({ task }) => task.points, {
                    direction,
                    nulls,
                });
            const expected = (matching: typeof rows): DistinctValues<number> => {
                const present = [0, 1, 2].filter((n) => matching.some((row) => row.value.points === n));
                if (direction === "desc") present.reverse();
                const missing = matching.some((row) => row.value.points == null) ? [undefined] : [];
                const values = nulls === "first" ? [...missing, ...present] : [...present, ...missing];
                const shown = limit === "all" ? values : values.slice(0, limit);
                return { status: "exact", values: shown, complete: shown.length === values.length };
            };
            expect(yield* Effect.promise(() => read(choices()))).toEqual(expected(rows));
            const both = yield* Effect.promise(() =>
                read({
                    choices: choices(),
                    parents: from({ parent: "Task" }).select(({ parent }) => ({
                        id: parent.id,
                        choices: choices(tasks.where(({ task }) => eq(task.status, parent.status))),
                    })),
                })
            );
            // Neither needs a status check: a read that cannot give exact values rejects.
            expectTypeOf(both.choices).toEqualTypeOf<DistinctValues<number>>();
            expectTypeOf<(typeof both.parents)[number]["choices"]>().toEqualTypeOf<DistinctValues<number>>();
            expect(both).toEqual({
                choices: expected(rows),
                parents: rows.map(({ value: { id, status } }) => ({
                    id,
                    choices: expected(rows.filter((row) => row.value.status === status)),
                })),
            });
        }),
    { arbitrary: { runs: 300, seed: "distinct-completeness-v1" } }
);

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
