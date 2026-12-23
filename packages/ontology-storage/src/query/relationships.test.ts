import { it } from "@effect/vitest";
import { Type, type OntologyIR, type QueryDocument } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import { Effect, Schema } from "effect";
import { expect, test } from "vite-plus/test";
import { field } from "../model.js";
import { applyQuery } from "./evaluate.js";
import { executeQuery } from "./execute.js";
import { readRelationships, relationships, type Target } from "./relationships.js";
import type { Query, Row } from "../model.js";
import type { QueryReader } from "./execute.js";

const project = { objectType: "Project", primaryKey: "id" };
const task = { objectType: "Task", primaryKey: "id" };
const forward = { ...project, relatedKey: "id", rootKey: "projectId" };
const inverse = { ...task, relatedKey: "projectId", rootKey: "id" };
const projects = Array.from({ length: 300 }, (_, id) => ({ key: id, value: { id } }));
const row = (id: number, projectId: number, rank = id) => ({ key: id, value: { id, projectId, rank } });

/** A source that can change its tasks between independent subset snapshots. */
function source(tasks: (read: number) => readonly Row<Record<string, unknown>>[]) {
    const reads: { type: string; scan: Query }[] = [];
    let taskReads = 0;
    const reader: QueryReader<Error> = {
        ir: { types: [], objectTypes: [], linkTypes: [], functions: [], actionTypes: [] },
        loadSubset: (type, scan = {}) =>
            Effect.sync(() => {
                reads.push({ type, scan });
                return applyQuery(type === "Project" ? projects : tasks(taskReads++), scan);
            }),
    };
    return {
        reads,
        run: async (target: Target, scan: Query) => {
            const rows = await Effect.runPromise(
                readRelationships(
                    reader,
                    target.objectType === "Task" ? project : task,
                    scan,
                    [target],
                    (failure) => new Error(failure.message)
                )
            );
            return rows.map((r) => r.key);
        },
    };
}

test.each([undefined, false])(
    "a match moving past the cursor cannot fill the window twice or hide a later match (flip %s)",
    async (flip) => {
        const f = source((read) => [
            row(0, 0, read ? 17 : 0),
            ...Array.from({ length: 40 }, (_, i) => row(i + 1, -1)),
            row(41, 1),
        ]);
        const keys = await f.run({ ...forward, flip }, { orderBy: [{ field: field("rank") }], limit: 2 });
        expect(keys).toEqual([0, 41]);
        expect(f.reads.filter(({ type }) => type === "Task")).toHaveLength(3);
    }
);

test("moving across two key batches counts once before applying the offset and limit", async () => {
    const f = source((read) => [row(0, read ? 299 : 0), row(1, 299), row(2, 299)]);
    expect(await f.run({ ...forward, flip: true }, { offset: 1, limit: 2 })).toEqual([1, 2]);
});

test.each([undefined, false])(
    "an inverse link checks a bounded page together even when one project has many tasks (flip %s)",
    async (flip) => {
        const f = source(() => [
            ...Array.from({ length: 500 }, (_, i) => row(i, 1)),
            row(500, 4),
            row(501, 12),
        ]);
        expect(await f.run({ ...inverse, flip }, { offset: 1, limit: 2 })).toEqual([4, 12]);
        expect(f.reads.filter(({ type }) => type === "Project")).toHaveLength(1);
        expect(f.reads.every(({ scan }) => (scan.limit ?? Infinity) <= 17)).toBe(true);
        expect(f.reads.length).toBeLessThanOrEqual(4);
    }
);

test.each([undefined, false])(
    "a dense inverse link stops checking projects once the window is full (flip %s)",
    async (flip) => {
        const f = source(() => Array.from({ length: 600 }, (_, i) => row(i, Math.floor(i / 30))));
        expect(await f.run({ ...inverse, flip }, { limit: 1 })).toEqual([0]);
        expect(f.reads).toHaveLength(2);
    }
);

test.each([undefined, false, true])(
    "a sparse inverse link pages past a cursor to the first matching projects (flip %s)",
    async (flip) => {
        const f = source(() => Array.from({ length: 600 }, (_, i) => row(i, 280 + (i % 20))));
        const keys = await f.run({ ...inverse, flip }, { after: { values: [], key: 26 }, limit: 3 });
        expect(keys).toEqual([280, 281, 282]);
        expect(f.reads.every(({ scan }) => (scan.limit ?? Infinity) <= 257)).toBe(true);
        expect(f.reads.length).toBeLessThanOrEqual(8);
    }
);

const typed: OntologyIR = {
    types: [{ name: "Id", type: Type.integer({}) }],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    objectTypes: ["Task", "Project"].map((name) => ({
        name,
        displayName: name,
        pluralDisplayName: name + "s",
        primaryKey: "id",
        properties: [
            { name: "id", displayName: "ID", type: Type.reference({ name: "Id" }) },
            { name: "rank", displayName: "Rank", type: Type.integer({}) },
            ...(name === "Task"
                ? [
                      {
                          name: "projectId",
                          displayName: "Project",
                          type: Type.optional({ type: Type.integer({}) }),
                      },
                  ]
                : []),
        ],
    })),
};

const scalarQuery = (
    reverse: boolean,
    offset: number,
    limit: number,
    swapped: boolean,
    flip?: boolean
): QueryDocument => {
    const from = (name: string) => ({ source: { objectType: name }, binding: name });
    const root = reverse ? "Project" : "Task";
    const other = reverse ? "Task" : "Project";
    const a = q.field("Task", "projectId");
    const b = q.field("Project", "id");
    return {
        select: [
            q.sub("result", {
                from: from(root),
                where: q.exists(
                    {
                        from: from(other),
                        where: q.and(
                            swapped ? q.eq(b, a) : q.eq(a, b),
                            q.gt(q.field(other, "rank"), q.literal(0))
                        ),
                        select: [],
                    },
                    { flip }
                ),
                orderBy: [{ expression: q.field(root, "rank"), direction: "desc" }],
                page: { offset, limit },
                select: [q.selectField("id", q.field(root, "id"))],
            }),
        ],
    };
};

it.effect.prop(
    "explicit key equality agrees with nested EXISTS in either direction without a link definition",
    [
        Schema.Array(
            Schema.UndefinedOr(Schema.Int.check(Schema.isBetween({ minimum: -2, maximum: 12 })))
        ).check(Schema.isMinLength(2), Schema.isMaxLength(35)),
        Schema.Boolean,
        Schema.Boolean,
        Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })),
        Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 12 })),
    ],
    ([related, reverse, swapped, offset, limit]) =>
        Effect.gen(function* () {
            const data = {
                Project: Array.from({ length: 10 }, (_, id) => ({ key: id, value: { id, rank: id % 3 } })),
                Task: related.map((projectId, id) => ({
                    key: id,
                    value: { id, rank: id % 4, ...(projectId === undefined ? {} : { projectId }) },
                })),
            };
            const reader: QueryReader<Error> = {
                ir: typed,
                loadSubset: (type, scan = {}) =>
                    Effect.succeed(
                        applyQuery<Record<string, unknown>>(type === "Task" ? data.Task : data.Project, scan)
                    ),
            };
            const run = (doc: QueryDocument, reference = false) =>
                executeQuery(doc, {
                    reader,
                    ...(reference ? { strategy: "reference" as const } : {}),
                    error: (failure) => new Error(failure.message),
                });
            const expected = yield* run(scalarQuery(reverse, offset, limit, swapped), true);
            for (const flip of [true, false, undefined]) {
                const doc = scalarQuery(reverse, offset, limit, swapped, flip);
                expect((yield* run(doc)).value).toEqual(expected.value);
            }
        })
);

test("a scalar semijoin needs a compatible primary key on at least one side", () => {
    for (const reverse of [false, true]) {
        const root = scalarQuery(reverse, 0, 15, false).select[0]!;
        if (root.kind !== "sub") throw new Error("Expected subquery");
        expect(relationships(typed, root.value.query)?.links).toHaveLength(1);
        const different = structuredClone(typed);
        different.objectTypes[0]!.properties[2]!.type = Type.string({});
        expect(relationships(different, root.value.query)).toBeUndefined();
        const nonKey = structuredClone(typed);
        nonKey.objectTypes[1]!.primaryKey = "rank";
        expect(relationships(nonKey, root.value.query)).toBeUndefined();
    }
});
