import { it } from "@effect/vitest";
import { ActionScenario, EditsScenario, asScenario, run } from "./oracle.js";
it.effect.prop(
    "parallel receipts and retries preserve source versions and never duplicate predictions",
    [ActionScenario],
    ([value]) => run({ ...asScenario(value), concurrent: true, idempotent: true }),
    { arbitrary: { runs: 180, size: 24, seed: "parallel-actions-v1" }, timeout: 120000 }
);
it.effect.prop(
    "reads finish while independent actions on different keys are admitted together",
    [EditsScenario],
    ([value]) => run({ ...asScenario(value), concurrent: true, idempotent: true }),
    { arbitrary: { runs: 60, size: 24, seed: "parallel-progress-v1" }, timeout: 120000 }
);
