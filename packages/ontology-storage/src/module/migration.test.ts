import { it } from "@effect/vitest";
import { schema as s } from "@party-stack/ontology-spec";
import { cast, queryBuilder, compileQuery } from "@party-stack/ontology-spec/query";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { applyQuery } from "../query/evaluate.js";
import { executeQuery } from "../query/execute.js";
import { decodeValue, encodeValue } from "../storage/values.js";
import {
    generateMigration,
    compileUpgradePlan,
    previewMigration,
    revisionOf,
    suggestMigration,
} from "./index.js";
import type { OntologyMigration } from "@party-stack/ontology-spec";

const before = s.ontology({
    objectTypes: {
        Task: s.objectType({
            properties: {
                id: s.string(),
                rank: s.string(),
                when: s.string(),
                temporary: s.optional(s.string()),
            },
            primaryKey: "id",
        }),
        Old: s.objectType({ properties: { id: s.string() }, primaryKey: "id" }),
    },
    actionTypes: { edit: s.actionType({ parameters: { id: s.string(), rank: s.string() } }) },
});
const after = s.ontology({
    objectTypes: {
        Task: s.objectType({
            properties: { id: s.string(), rank: s.integer(), day: s.date(), pinned: s.boolean() },
            primaryKey: "id",
        }),
    },
    actionTypes: { edit: s.actionType({ parameters: { id: s.string(), rank: s.integer() } }) },
});
const project = queryBuilder<typeof before.Type>().fragment("Task", (t) => ({
    id: t.id,
    rank: cast(t.rank, "integer"),
    day: cast(t.when, "date"),
    pinned: false,
}));
const make = () =>
    generateMigration(before, after, {
        objects: { Task: project, Old: false },
        actions: { edit: (a) => ({ ...a, rank: cast(a.rank, "integer") }) },
    });
const plan = (migration: OntologyMigration) =>
    compileUpgradePlan({ ...revisionOf(after), migrations: [migration] }, revisionOf(before));

it.effect(
    "query preview reads the source definition and agrees with the installed projection after serialization",
    () =>
        Effect.gen(function* () {
            const edge = make();
            expect(make()).toEqual(edge);
            const upgrade = plan(decodeValue(encodeValue(edge)) as OntologyMigration);
            expect(upgrade.steps[0]!.removed).toEqual(["Old"]);
            expect(upgrade.migrateObject("Old", { id: "trash" })).toBeUndefined();
            expect(upgrade.previousView("Task")).toBeUndefined();
            expect(upgrade.migrateAction("edit", { id: "a", rank: "23" })).toEqual({
                actionType: "edit",
                parameters: { id: "a", rank: 23 },
                explicit: true,
            });
            const rows = ["a", "b"].map((key) => ({
                key,
                value: { id: key, rank: "023", when: "2024-02-29", temporary: "gone" },
            }));
            const preview = previewMigration(upgrade.steps[0]!, "Task", { limit: 1 });
            const result = yield* executeQuery(preview, {
                reader: { ir: before, loadSubset: (_, scan = {}) => Effect.succeed(applyQuery(rows, scan)) },
                error: (failure) => new Error(failure.message),
            });
            const stored = upgrade.migrateObject("Task", rows[0]!.value)!.value;
            expect(stored).toMatchObject({ id: "a", rank: 23, pinned: false });
            expect(stored).not.toHaveProperty("temporary");
            expect(result.value).toEqual({ Task: [stored] });
            expect(() => previewMigration(upgrade.steps[0]!, "Old")).toThrow("retired");
        })
);

test("definition drift, implicit deletion, captures, and impossible outputs fail before data moves", () => {
    const edge = make();
    expect(() =>
        compileUpgradePlan(
            { ...revisionOf({ ...after, displayName: "Edited" }), migrations: [edge] },
            edge.from
        )
    ).toThrow("drift");
    expect(() => generateMigration(before, after, { objects: { Task: project } })).toThrow("discarded");
    const query = queryBuilder<typeof before.Type>()({ inputs: { n: s.integer() } });
    expect(() =>
        compileQuery(
            query.from({ t: "Task" }).select(({ t, $inputs }) => {
                generateMigration(before, after, {
                    // @ts-expect-error no additional inputs at migration time
                    objects: { Task: (x) => ({ ...project(x), rank: $inputs.n }), Old: false },
                });
                return { id: t.id };
            })
        )
    ).toThrow("external query inputs");
    expect(() =>
        generateMigration(before, after, {
            // @ts-expect-error rank must be an integer on the new schema
            objects: { Task: (t) => ({ ...project(t), rank: t.rank }), Old: false },
        })
    ).toThrow("Incompatible conversion");
    expect(() =>
        generateMigration(before, after, {
            objects: { Task: project, Old: false },
            // @ts-expect-error a newly required action parameter cannot be omitted
            actions: { edit: (p) => ({ id: p.id }) },
        })
    ).toThrow("Missing value");
});

test("stable IDs need no explicit projections and cannot infer a drop", () => {
    const a = s.ontology({
        objectTypes: {
            Task: s.objectType({
                properties: { id: s.string(), name: { type: s.string(), id: "label" } },
                primaryKey: "id",
            }),
        },
    });
    const b = s.ontology({
        objectTypes: {
            Task: s.objectType({
                properties: { id: s.string(), title: { type: s.string(), id: "label" } },
                primaryKey: "id",
            }),
        },
    });
    const c = s.ontology({
        objectTypes: { Task: s.objectType({ properties: { id: s.string() }, primaryKey: "id" }) },
    });
    const migration = generateMigration(a, b);
    expect(migration.objects).toBeUndefined();
    const upgrade = compileUpgradePlan({ ...revisionOf(b), migrations: [migration] }, migration.from);
    expect(upgrade.previousView("Task")!.read({ id: "a", title: "Hello" })).toEqual({
        id: "a",
        name: "Hello",
    });
    expect(() => generateMigration(b, c)).toThrow("discarded");
    const trim = generateMigration(b, c, { objects: { Task: (t) => ({ id: t.id }) } });
    const trimmed = compileUpgradePlan({ ...revisionOf(c), migrations: [trim] }, trim.from);
    expect(trimmed.steps[0]!.rewrites).toEqual(["Task"]);
    expect(trimmed.migrateObject("Task", { id: "a", title: "Hello" })?.value).toEqual({ id: "a" });
    expect(trimmed.previousView("Task")).toBeUndefined();
});

test("migration drafts distinguish plain renames from casts, loss, new required fields and action reviews", () => {
    const draft = suggestMigration(revisionOf(before), after);
    expect(draft.review).toEqual(
        expect.arrayContaining([
            expect.stringContaining("Old"),
            expect.stringContaining("Task.temporary"),
            expect.stringContaining("edit"),
        ])
    );
    expect(draft.missing).toEqual(["Task.day", "Task.pinned"]);
    expect(draft.objects.Old).toBe(false);
    expect(draft.objects.Task).toMatchObject({
        value: {
            fields: expect.arrayContaining([
                {
                    name: "rank",
                    value: {
                        kind: "cast",
                        value: {
                            target: "integer",
                            expression: { kind: "inputReference", value: { name: "rank" } },
                        },
                    },
                },
            ]),
        },
    });
    expect(draft.actions.edit).toMatchObject({
        value: {
            fields: expect.arrayContaining([
                {
                    name: "rank",
                    value: {
                        kind: "cast",
                        value: {
                            target: "integer",
                            expression: { kind: "inputReference", value: { name: "rank" } },
                        },
                    },
                },
            ]),
        },
    });
    const renamed = s.ontology({
        objectTypes: {
            Task: s.objectType({
                properties: { id: s.string(), title: { type: s.string(), id: "text" } },
                primaryKey: "id",
            }),
        },
    });
    const saved = s.ontology({
        objectTypes: {
            Task: s.objectType({ properties: { id: s.string(), text: s.string() }, primaryKey: "id" }),
        },
    });
    expect(suggestMigration(revisionOf(saved), renamed)).toEqual({
        review: [],
        missing: [],
        objects: {},
        actions: {},
    });
    const changed = s.ontology({
        actionTypes: {
            edit: s.actionType({
                parameters: { id: s.string(), rank: s.integer() },
                returnType: s.boolean(),
            }),
        },
    });
    expect(suggestMigration(revisionOf(after), changed).actions.edit).toBe(false);
});
