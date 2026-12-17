import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { field } from "../model.js";
import { applyQuery } from "./evaluate.js";
import { readRelationships, type Target } from "./relationships.js";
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
