import { it } from "@effect/vitest";
import { BackendError, projectBackendError } from "@party-stack/ontology-backend";
import { executeQuery } from "@party-stack/ontology-backend/query";
import { o } from "@party-stack/ontology-spec";
import { eq, queryBuilder } from "@party-stack/ontology-spec/query";
import { field } from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery, type Query } from "@party-stack/ontology-storage";
import { inexactAggregateIssue } from "@party-stack/ontology-storage/query";
import { Effect, Schema } from "effect";
import { expect, expectTypeOf, test, vi } from "vite-plus/test";
import { makeLiveQuery } from "./runtime/query.js";
import type { QueryReader } from "@party-stack/ontology-backend/query";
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
    objectTypes: { Task: { id: string; status: string; points?: number; open: boolean; tags: string[] } };
    actionTypes: {};
    functions: {};
}>();
const tasks = from({ task: "Task" });
const statuses = tasks.distinct(({ task }) => task.status);
/** Runs documents through the backend's query engine, as a replica's source does. */
const executing = (
    reader: Omit<QueryReader, "ir">,
    options: { aggregation?: "evaluate" | "pushdown"; encoded?: boolean } = {}
) =>
    vi.fn(async (document: QueryDocument) => {
        const { value } = await Effect.runPromise(
            executeQuery(document, { reader: { ir, ...reader }, aggregation: options.aggregation })
        );
        // A transport drops undefined fields.
        return options.encoded ? (JSON.parse(JSON.stringify(value)) as typeof value) : value;
    });

test("requests exact groups once, reading one group past the limit", async () => {
    const loadSubset = vi.fn(() => Effect.die("unexpected object load"));
    const aggregateSubset = vi.fn(() =>
        Effect.succeed({
            rows: [{ value: "open" }, { value: "done" }, { value: "active" }],
            approximate: false,
            truncated: false,
        })
    );
    const query = executing({ loadSubset, aggregateSubset }, { aggregation: "pushdown" });
    const run = makeLiveQuery(ir, query);
    const request = (limit: number) =>
        tasks
            .where(({ task }) => eq(task.open, true))
            .distinct(({ task }) => task.status, { direction: "desc" })
            .limit(limit);
    expect(await run(request(2))).toEqual(["open", "done"]);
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
    // Asking for one more than it shows tells a caller whether more exist.
    expect(await run(request(3))).toEqual(["open", "done", "active"]);
    expect(await run(request(4))).toEqual(["open", "done", "active"]);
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
    "returns the first distinct values within the limit, whether the source or the replica groups them",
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
            const read = makeLiveQuery(
                ir,
                executing(
                    { loadSubset, ...(pushdown ? { aggregateSubset } : {}) },
                    { aggregation: pushdown ? "pushdown" : "evaluate", encoded }
                )
            );
            const choices = (source = tasks) => {
                const values = source.distinct(({ task }) => task.points, { direction, nulls });
                return limit === "all" ? values : values.limit(limit);
            };
            const expected = (matching: typeof rows) => {
                const present = [0, 1, 2].filter((n) => matching.some((row) => row.value.points === n));
                if (direction === "desc") present.reverse();
                const missing = matching.some((row) => row.value.points == null) ? [undefined] : [];
                const values = nulls === "first" ? [...missing, ...present] : [...present, ...missing];
                return limit === "all" ? values : values.slice(0, limit);
            };
            const single = yield* Effect.promise(() => read(choices()));
            expect(single).toEqual(expected(rows));
            // A caller that shows one fewer than its limit learns exactly whether more exist.
            if (limit !== "all") {
                const all = new Set(rows.map((row) => row.value.points ?? undefined));
                expect(single.length > limit - 1).toBe(all.size > limit - 1);
            }
            const both = yield* Effect.promise(() =>
                read({
                    choices: choices(),
                    parents: from({ parent: "Task" }).select(({ parent }) => ({
                        id: parent.id,
                        choices: choices(tasks.where(({ task }) => eq(task.status, parent.status))),
                    })),
                })
            );
            expectTypeOf(both.choices).toEqualTypeOf<(number | undefined)[]>();
            expectTypeOf<(typeof both.parents)[number]["choices"]>().toEqualTypeOf<(number | undefined)[]>();
            expect(both).toEqual({
                choices: expected(rows),
                parents: rows.map(({ value: { id, status } }) => ({
                    id,
                    choices: expected(rows.filter((row) => row.value.status === status)),
                })),
            });
        }),
    { arbitrary: { runs: 300, seed: "distinct-values-v2" } }
);

test("maps null and omitted groups to a single missing value, preserving zero and false", async () => {
    const read = makeLiveQuery(ir, async () => ({ result: [{ value: 0 }, { value: null }, {}] }));
    const points = await read(tasks.distinct(({ task }) => task.points));
    expect(points).toEqual([0, undefined]);
    expectTypeOf(points).toEqualTypeOf<(number | undefined)[]>();
    const flags = makeLiveQuery(ir, async () => ({ result: [{ value: false }] }));
    const open = await flags(tasks.distinct(({ task }) => task.open));
    expect(open).toEqual([false]);
    expectTypeOf(open).toEqualTypeOf<boolean[]>();
});

test("fails single, batched and nested reads when a provider estimates or drops groups, also after RPC projection", async () => {
    for (const approximate of [true, false]) {
        const read = makeLiveQuery(
            ir,
            async (document) =>
                (
                    await Effect.runPromise(
                        executeQuery(document, {
                            reader: {
                                ir,
                                // Parent rows for the nested read; groups come only from aggregation.
                                loadSubset: () =>
                                    Effect.succeed([
                                        {
                                            key: "t1",
                                            value: { id: "t1", status: "open", open: true, tags: [] },
                                        },
                                    ]),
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
        const nested = from({ parent: "Task" }).select(({ parent }) => ({
            id: parent.id,
            statuses: tasks
                .where(({ task }) => eq(task.status, parent.status))
                .distinct(({ task }) => task.status),
        }));
        const inexact = { kind: "InvalidResponse", issues: [{ code: inexactAggregateIssue }] };
        await expect(read(statuses)).rejects.toMatchObject(inexact);
        await expect(read(statuses.limit(1))).rejects.toMatchObject(inexact);
        await expect(read({ statuses })).rejects.toMatchObject(inexact);
        await expect(read({ nested })).rejects.toMatchObject(inexact);
    }
});

test("propagates unsupported grouping, invalid requests, auth and availability failures unchanged", async () => {
    // An ontology typed only at runtime names any property; the source validates it.
    const dynamic = (type: string, property: string) =>
        queryBuilder<OntologyDefinition>()
            .from({ row: type })
            .distinct(({ row }) => row[property]!);
    const reference = makeLiveQuery(ir, executing({ loadSubset: () => Effect.succeed([]) }));
    for (const request of [dynamic("Task", "tags"), dynamic("Task", "unknown"), dynamic("Unknown", "status")])
        await expect(reference(request)).rejects.toMatchObject({ kind: "InvalidRequest" });
    // A remote source without native grouping fails rather than reading every row.
    const remote = makeLiveQuery(
        ir,
        executing({ loadSubset: () => Effect.die("unexpected object load") }, { aggregation: "pushdown" })
    );
    for (const request of [statuses, { statuses }])
        await expect(remote(request)).rejects.toMatchObject({ kind: "NotImplemented" });
    const query = vi.fn(async () => ({ result: [] }));
    const read = makeLiveQuery(ir, query);
    for (const kind of [
        "InvalidRequest",
        "Forbidden",
        "Unauthenticated",
        "Unavailable",
        "InvalidResponse",
        "NotImplemented",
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
});

test("rejects malformed groups instead of reading them as a missing value", async () => {
    for (const groups of [
        null,
        [null],
        [{ unexpected: "x" }],
        [{ value: "open", count: 2 }],
        [{ value: 123 }],
        [{ value: "open" }, { value: false }],
        [{}],
        [{ value: [] }],
        [{ value: "open" }, { value: "open" }],
    ]) {
        const read = makeLiveQuery(ir, async () => ({ result: groups, batch: groups }));
        await expect(read(statuses)).rejects.toMatchObject({ kind: "InvalidResponse" });
        const error = await read({ batch: statuses }).catch((cause: unknown) => cause);
        expect(error).toBeInstanceOf(BackendError);
        expect(error).toMatchObject({ kind: "InvalidResponse", cause: expect.any(TypeError) });
    }
});

test("rejects a missing distinct list or wrong key type in any nested row", async () => {
    const nested = from({ parent: "Task" }).select(({ parent }) => ({
        id: parent.id,
        statuses: tasks
            .where(({ task }) => eq(task.status, parent.status))
            .distinct(({ task }) => task.status),
    }));
    for (const invalid of [{ id: "two" }, { id: "two", statuses: [{ value: 1 }] }]) {
        const read = makeLiveQuery(ir, async () => ({
            result: [{ id: "one", statuses: [{ value: "open" }] }, invalid],
        }));
        await expect(read(nested)).rejects.toMatchObject({
            kind: "InvalidResponse",
            cause: expect.any(TypeError),
        });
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
