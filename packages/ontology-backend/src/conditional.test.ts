import { it } from "@effect/vitest";
import { schema as s, ObjectEdit, inputPath, type OntologyIR } from "@party-stack/ontology-spec";
import {
    deleteObject,
    lookup,
    updateObject,
    caseWhen as chooseEdits,
} from "@party-stack/ontology-spec/program";
import * as q from "@party-stack/ontology-spec/query/ir";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { actionEffects } from "@party-stack/ontology-storage/module";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { executeAction } from "./actions.js";
import { ownedFixture } from "./testing.js";

const ir = s.ontology({
    objectTypes: {
        Task: s.objectType({ primaryKey: "id", properties: { id: s.string(), done: s.boolean() } }),
    },
    actionTypes: ({ objectReference, createObject }) => ({
        advance: s.actionType({
            parameters: { task: objectReference("Task"), next: s.string(), prune: s.boolean() },
            program: ({ task, next, prune }) => [
                chooseEdits(
                    {
                        when: lookup(task).done,
                        then: () => [chooseEdits({ when: prune, then: () => [deleteObject(task)] })],
                    },
                    {
                        else: () => [
                            updateObject(task, { done: true }),
                            createObject("Task", { id: next, done: false }),
                        ],
                    }
                ),
            ],
        }),
    }),
});

it.effect("evaluates the guard once and commits or rolls back the whole chosen arm", () =>
    Effect.gen(function* () {
        const backend = yield* ownedFixture({ ir, namespace: "atomic", tables: yield* Memory.make() });
        yield* backend.storage.transaction((tx) => tx.put("Task", { id: "first", done: false }));
        const run = (id: string, next: string, prune = false) =>
            backend.applyAction({
                id,
                name: "advance",
                parameters: { task: "first", next, prune },
            });
        const read = (key: string) => backend.storage.read((tx) => tx.get("Task", key));
        expect(yield* Effect.result(run("conflict", "first"))).toMatchObject({
            _tag: "Failure",
            failure: { kind: "Conflict" },
        });
        expect(yield* read("first")).toMatchObject({ done: false });
        yield* run("finish", "second");
        expect(yield* read("first")).toMatchObject({ done: true });
        expect(yield* read("second")).toMatchObject({ done: false });
        // Creating "second" again would fail if the unused arm ran.
        yield* run("noop", "second");
        expect(yield* read("first")).toMatchObject({ done: true });
        yield* run("prune", "second", true);
        expect(yield* read("first")).toBeUndefined();
        expect(yield* read("second")).toMatchObject({ done: false });
    })
);

test("a guard must be local and every possible write must be reserved", () => {
    const action = ir.actionTypes[0]!;
    expect(actionEffects(ir, action).access).toEqual({
        reads: [],
        writes: [
            { objectType: "Task", key: inputPath("task") },
            { objectType: "Task", key: inputPath("next") },
        ],
    });
    const indirect = ObjectEdit.if({
        condition: q.eq(q.lookup(q.literal("untracked")), q.literal(true)),
        then: action.program!.edits,
        else: [],
    });
    expect(
        actionEffects(ir, { ...action, program: { kind: "atomic", edits: [indirect] } }).access
    ).toBeUndefined();
});

it.effect("replays only the chosen prediction with stable, distinct identities at each nested position", () =>
    Effect.gen(function* () {
        const create = ObjectEdit.createObject({
            objectType: "Task",
            values: [{ property: ["done"], value: q.literal(false) }],
        });
        const step = ObjectEdit.if({ condition: q.input("prune"), then: [create], else: [create] });
        const prediction: OntologyIR = {
            ...ir,
            actionTypes: [
                { ...ir.actionTypes[0]!, prediction: { kind: "atomic", edits: [create, step, step] } },
            ],
        };
        const predict = Effect.fnUntraced(function* (prune: boolean) {
            const created: unknown[] = [];
            yield* executeAction({
                ir: prediction,
                prediction: true,
                request: {
                    id: "offline",
                    name: "advance",
                    parameters: { task: "first", next: "second", prune },
                },
                tx: {
                    get: () => Effect.succeed(undefined),
                    put: (_, value) =>
                        Effect.sync(() => {
                            created.push(value.id);
                        }),
                    patch: () => Effect.die("unexpected update"),
                    loadSubset: () => Effect.die("unexpected load"),
                    delete: () => Effect.die("unexpected delete"),
                },
            });
            return created;
        });
        const yes = yield* predict(true);
        const no = yield* predict(false);
        expect(yield* predict(true)).toEqual(yes);
        expect(yes[0]).toBe("optimistic:offline:Task:0");
        expect(no[0]).toBe(yes[0]);
        expect(new Set([...yes, ...no]).size).toBe(5);
    })
);
