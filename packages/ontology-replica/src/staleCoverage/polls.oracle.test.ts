import { it } from "@effect/vitest";
import { LivenessScenario, LookupLivenessScenario, asScenario, run } from "./oracle.js";

// Progress: reads finish while polls keep invalidating loads slower than the poll interval. See ./oracle.ts.
it.effect.prop(
    "reads finish while polls keep invalidating loads slower than the poll interval",
    [LivenessScenario],
    ([value]) => run(asScenario(value)),
    { arbitrary: { runs: 100, size: 24, seed: "stale-coverage-liveness-v1" }, timeout: 120_000 }
);

it.effect.prop(
    "covered reads answer at once while polls keep invalidating loads slower than the poll interval",
    [LookupLivenessScenario],
    ([value]) => run(asScenario(value)),
    { arbitrary: { runs: 100, size: 24, seed: "stale-coverage-lookup-liveness-v1" }, timeout: 120_000 }
);
