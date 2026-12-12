import { it } from "@effect/vitest";
import { LookupLivenessScenario, LookupScenario, asScenario, run } from "./oracle.js";

// Force a previously confirmed exact key and a later covering collection into the
// same history. A direct lookup may miss or be stale while the collection is fresh.
// Exercise both admission and readCovered before the generated interference.
const overlap = (value: unknown) => {
    const scenario = asScenario(value);
    return run({
        ...scenario,
        operations: [
            { kind: "read", subset: "point" },
            { kind: "advance", ms: 8_000 },
            { kind: "drop", subset: "point", collect: false },
            { kind: "edit", id: "i0", value: 7, group: "b" },
            { kind: "advance", ms: 8_000 },
            { kind: "read", subset: "whole" },
            { kind: "advance", ms: scenario.latencyMs ? 3_000 : 0 },
            { kind: "read", subset: "point" },
            { kind: "lookup", subset: "point" },
            ...scenario.operations,
        ],
    });
};

it.effect.prop(
    "an expired point lookup stays bounded while a broader confirmation is replaced",
    [LookupScenario],
    ([value]) => overlap(value),
    { arbitrary: { runs: 50, size: 24, seed: "coverage-overlap-v1" }, timeout: 120_000 }
);

it.effect.prop(
    "reacquiring a point and reading its coverage make progress while polls overtake broader loads",
    [LookupLivenessScenario],
    ([value]) => overlap(value),
    { arbitrary: { runs: 50, size: 24, seed: "coverage-overlap-polls-v1" }, timeout: 120_000 }
);
