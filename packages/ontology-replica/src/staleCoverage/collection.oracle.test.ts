import { it } from "@effect/vitest";
import { CollectionScenario, LifecycleScenario, asScenario, run } from "./oracle.js";

// Reads stay bounded and converge while consumers leave, the cache is collected and the app restarts. See ./oracle.ts.
it.effect.prop(
    "reads stay bounded and converge while consumers leave, the cache is collected, fetches fail and the app restarts",
    [LifecycleScenario],
    ([value]) => run(asScenario(value)),
    { arbitrary: { runs: 200, size: 24, seed: "stale-coverage-lifecycle-v1" }, timeout: 120_000 }
);

it.effect.prop(
    "a re-read after its consumers left and the cache was collected loads what was collected",
    [CollectionScenario],
    ([value]) => run(asScenario(value)),
    { arbitrary: { runs: 200, size: 24, seed: "stale-coverage-collection-v1" }, timeout: 120_000 }
);
