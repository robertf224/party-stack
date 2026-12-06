import { it } from "@effect/vitest";
import { ActionScenario, BlockedScenario, OrderScenario, asScenario, run } from "./oracle.js";

// Action waits settle, snapshots never apply an action twice, and confirmed versions never regress. See ./oracle.ts.
it.effect.prop(
    "a wait at or behind a blocked action ends at once while dispatches keep crashing, timing out and hanging",
    [BlockedScenario],
    ([value]) => run(asScenario(value)),
    { arbitrary: { runs: 200, size: 24, seed: "stale-coverage-blocked-v1" }, timeout: 120_000 }
);

it.effect.prop(
    "snapshots never apply an action twice while its commit awaits confirmation",
    [ActionScenario],
    ([value]) => run(asScenario(value)),
    { arbitrary: { runs: 200, size: 24, seed: "stale-coverage-actions-v1" }, timeout: 120_000 }
);

it.effect.prop(
    "a row's confirmed version never regresses when overlapping loads finish out of order",
    [OrderScenario],
    ([value]) => run(asScenario(value)),
    { arbitrary: { runs: 200, size: 24, seed: "stale-coverage-order-v1" }, timeout: 120_000 }
);
