import { it } from "@effect/vitest";
import { LookupEditsScenario, asScenario, run } from "./oracle.js";

// Progress: covered reads answer at once while edits keep dispatching. See ./oracle.ts.
it.effect.prop(
    "covered reads answer at once while edits keep dispatching",
    [LookupEditsScenario],
    ([value]) => run(asScenario(value)),
    { arbitrary: { runs: 50, size: 24, seed: "stale-coverage-lookup-edits-v1" }, timeout: 120_000 }
);
