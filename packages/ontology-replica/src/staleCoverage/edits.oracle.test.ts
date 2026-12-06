import { it } from "@effect/vitest";
import { EditsScenario, asScenario, run } from "./oracle.js";

// Progress: demanded subsets are proven and reads finish while edits keep dispatching. See ./oracle.ts.
it.effect.prop(
    "demanded subsets are proven and reads finish while edits keep dispatching",
    [EditsScenario],
    ([value]) => run(asScenario(value)),
    { arbitrary: { runs: 50, size: 24, seed: "stale-coverage-edits-v1" }, timeout: 120_000 }
);
