import { it } from "@effect/vitest";
import { schema as s } from "@party-stack/ontology-spec";
import { updateObject } from "@party-stack/ontology-spec/program";
import { actionEffects, actionWaves, compileActionDependencies } from "@party-stack/ontology-storage/module";
import { Effect, Schema } from "effect";
import { expect } from "vitest";
import { ActionScenario, EditsScenario, asScenario, run } from "./oracle.js";
it.effect.prop(
    "parallel receipts and retries preserve source versions and never duplicate predictions",
    [ActionScenario, Schema.Literals([1, 2, 3, 6])],
    ([value, capacity]) => run({ ...asScenario(value), capacity, concurrent: true, idempotent: true }),
    { arbitrary: { runs: 180, size: 24, seed: "parallel-actions-v1" }, timeout: 120000 }
);
it.effect.prop(
    "reads finish while independent actions on different keys are admitted together",
    [EditsScenario, Schema.Literals([1, 2, 3, 6])],
    ([value, capacity]) => run({ ...asScenario(value), capacity, concurrent: true, idempotent: true }),
    { arbitrary: { runs: 60, size: 24, seed: "parallel-progress-v1" }, timeout: 120000 }
);

// The authority validates the nested reference before updating the target,
// even though no expression in the program mentions that parameter. Compare
// the planner with all pairwise source-order constraints at every admission.
const linked = s.ontology({
    objectTypes: {
        Item: s.objectType({ primaryKey: "id", properties: { id: s.string(), flag: s.boolean() } }),
    },
    actionTypes: ({ objectReference }) => ({
        flag: s.actionType({
            parameters: {
                target: objectReference("Item"),
                witness: s.struct({ id: objectReference("Item") }),
            },
            program: ({ target }) => [updateObject(target, { flag: true })],
        }),
    }),
});
const capability = actionEffects(linked, linked.actionTypes[0]!);
const resolve = compileActionDependencies({ supportsIdempotency: true, access: capability.access });
const key = Schema.Literals(["a", "b", "c", "d", "e", "f"]);
it.effect.prop(
    "nested validation reads preserve dependency order and admit every ready item in the bounded prefix",
    [
        Schema.Array(Schema.Struct({ target: key, witness: Schema.Struct({ id: key }) })).check(
            Schema.isMaxLength(48)
        ),
        Schema.Literals([1, 2, 3, 6]),
    ],
    ([actions, capacity]) =>
        Effect.sync(() => {
            if (!resolve) throw new Error("Missing authority proof");
            const remaining = new Set(actions.keys());
            for (const group of actionWaves(actions.length, (i) => resolve(actions[i]!), capacity)) {
                const prior = [...remaining].slice(0, 4 * capacity);
                const ready = prior.filter((index, position) => {
                    const current = actions[index]!;
                    return !prior.slice(0, position).some((before) => {
                        const earlier = actions[before]!;
                        return (
                            current.target === earlier.target ||
                            current.target === earlier.witness.id ||
                            current.witness.id === earlier.target
                        );
                    });
                });
                expect(group).toEqual(ready.slice(0, capacity));
                for (const i of group) remaining.delete(i);
            }
            expect(remaining.size).toBe(0);
        }),
    { arbitrary: { runs: 200, size: 40, seed: "nested-references-v1" } }
);
