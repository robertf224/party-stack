import { it } from "@effect/vitest";
import { compose, implementation, owned, schema as s } from "@party-stack/ontology-spec";
import { cast } from "@party-stack/ontology-spec/query";
import { Effect, Exit } from "effect";
import { expect, test } from "vitest";
import * as Memory from "../memory/tables.js";
import { makeOntologyStorage } from "../ontology/storage.js";
import {
    build,
    compileUpgradePlan,
    decodeGraph,
    encodeGraph,
    generateMigration,
    installModule,
    moduleLineage,
    readModuleState,
    supportedRevision,
} from "./index.js";

const tasks = s.ontology({
    id: "tasks",
    objectTypes: {
        Task: s.objectType({ primaryKey: "id", properties: { id: s.string(), rank: s.string() } }),
    },
    actionTypes: { score: s.actionType({ parameters: { id: s.string(), rank: s.string() } }) },
});
const ranked = s.ontology({
    id: "tasks",
    objectTypes: {
        Task: s.objectType({ primaryKey: "id", properties: { id: s.string(), rank: s.integer() } }),
    },
    actionTypes: { score: s.actionType({ parameters: { id: s.string(), rank: s.integer() } }) },
});
const notes = s.ontology({
    id: "notes",
    objectTypes: {
        Note: s.objectType({ primaryKey: "id", properties: { id: s.string(), size: s.string() } }),
    },
});
const measured = s.ontology({
    id: "notes",
    objectTypes: {
        Note: s.objectType({ primaryKey: "id", properties: { id: s.string(), size: s.integer() } }),
    },
});
const oldTasks = implementation({ ontology: tasks, revision: "v1" });
const oldNotes = implementation({ ontology: notes, revision: "v1" });
// Local operation IDs, just like revision names, may coincide.
const newTasks = implementation({
    ontology: ranked,
    revision: "v2",
    migrations: [
        {
            ...generateMigration(oldTasks, ranked, {
                objects: { Task: (t) => ({ ...t, rank: cast(t.rank, "integer") }) },
                actions: { score: (t) => ({ ...t, rank: cast(t.rank, "integer") }) },
            }),
            id: "convert",
        },
    ],
});
const newNotes = implementation({
    ontology: measured,
    revision: "v2",
    migrations: [
        {
            ...generateMigration(oldNotes, measured, {
                objects: { Note: (t) => ({ ...t, size: cast(t.size, "integer") }) },
            }),
            id: "convert",
        },
    ],
});
function release(tasks: typeof oldTasks | typeof newTasks, notes?: typeof oldNotes | typeof newNotes) {
    const graph = notes
        ? build(owned(compose({ id: "workspace", imports: { notes, tasks } })))
        : build(owned(compose({ id: "workspace", imports: { tasks } })));
    const restored = decodeGraph(encodeGraph(graph));
    return Object.values(restored.releases)[0]!.manifest;
}
test("each installed component combination takes just the missing steps with no product of histories", () => {
    const current = release(newTasks, newNotes);
    expect(moduleLineage(current).size).toBeGreaterThanOrEqual(7);
    expect(current.migrations).toBeUndefined();
    for (const t of [oldTasks, newTasks])
        for (const n of [oldNotes, newNotes]) {
            const from = release(t, n);
            const plan = compileUpgradePlan(current, from);
            expect(plan.steps.length).toBe(Number(t === oldTasks) + Number(n === oldNotes));
            expect(supportedRevision(current, from.revision)?.ontology).toEqual(from.ontology);
            const params = { id: "t", rank: t === oldTasks ? "4" : 4 };
            expect(plan.migrateObject("Task", params)?.value).toEqual({ id: "t", rank: 4 });
            expect(plan.migrateAction("score", params).parameters).toEqual({ id: "t", rank: 4 });
            expect(plan.migrateObject("Note", { id: "n", size: n === oldNotes ? "8" : 8 })?.value).toEqual({
                id: "n",
                size: 8,
            });
        }
    const single = release(oldTasks);
    const installed = compileUpgradePlan(current, single);
    expect(installed.steps.at(-1)?.added).toEqual(["Note"]);
    expect(() => compileUpgradePlan(release(newTasks), current)).toThrow(/path/);
    expect(supportedRevision(current, single.revision + ".extra")).toBeUndefined();
    expect(() => compileUpgradePlan(current, { ...single, ontology: current.ontology })).toThrow(/drift/);
});
it.effect(
    "a failed conversion rolls back both components, and a corrected retry commits one generation",
    () =>
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const options = { tables, namespace: "workspace" };
            const original = yield* installModule({ ...options, module: release(oldTasks, oldNotes) });
            const prior = makeOntologyStorage(original.model, tables);
            const { Task, Note } = original.model.objects;
            yield* prior.put(Note!, { id: "n", size: "13" });
            yield* prior.put(Task!, { id: "t", rank: "invalid" });
            const module = release(newTasks, newNotes);
            const attempt = installModule({ ...options, module });
            expect(Exit.isFailure(yield* Effect.exit(attempt))).toBe(true);
            expect(yield* readModuleState(tables, options.namespace)).toEqual(original.state);
            expect(yield* prior.get(Note!, "n")).toEqual({ id: "n", size: "13" });
            yield* prior.put(Task!, { id: "t", rank: "2" });
            const next = yield* attempt;
            expect(next.state.layout.generation).toBe(original.state.layout.generation + 1);
            const current = makeOntologyStorage(next.model, tables);
            expect(yield* current.get(next.model.objects.Note!, "n")).toEqual({ id: "n", size: 13 });
            expect(yield* current.get(next.model.objects.Task!, "t")).toEqual({ id: "t", rank: 2 });
            expect((yield* attempt).state).toEqual(next.state);
        })
);
