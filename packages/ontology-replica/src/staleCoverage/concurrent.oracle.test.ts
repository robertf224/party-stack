import { it } from "@effect/vitest";
import { Schema } from "effect";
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
