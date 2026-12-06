import { it } from "@effect/vitest";
import { FreshnessScenario, LookupScenario, RestartScenario, asScenario, run } from "./oracle.js";

// Reads, covered or not, stay within their freshness bound, including after a restart with a corrected device clock. See ./oracle.ts.
it.effect.prop(
    "reads stay within their freshness bound under loads, polls and revalidation",
    [FreshnessScenario],
    ([value]) => run(asScenario(value)),
    { arbitrary: { runs: 200, size: 24, seed: "stale-coverage-freshness-v1" }, timeout: 120_000 }
);

it.effect.prop(
    "reads after a restart stay within their bound, even when the device clock was corrected",
    [RestartScenario],
    ([value]) => run(asScenario(value)),
    { arbitrary: { runs: 200, size: 24, seed: "stale-coverage-restart-v1" }, timeout: 120_000 }
);

it.effect.prop(
    "a covered read returns only rows within the fresh bound, or declines",
    [LookupScenario],
    ([value]) => run(asScenario(value)),
    { arbitrary: { runs: 200, size: 24, seed: "stale-coverage-lookup-v1" }, timeout: 120_000 }
);
