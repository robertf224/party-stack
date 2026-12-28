import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { RuntimeError, type MakeAlarm } from "@party-stack/runtime";
import { makeTestRuntime, memoryRuntimeFixture } from "@party-stack/runtime/testing";
import { Effect } from "effect";
export const fixture = Effect.fnUntraced(function* () {
    const tables = yield* Memory.make();
    const slot = { at: null as number | null, fail: false };
    const alarm: MakeAlarm = () =>
        Effect.succeed({
            guarantee: "at-least-once",
            get: Effect.sync(() => slot.at),
            set: (at) =>
                Effect.gen(function* () {
                    if (slot.fail) return yield* new RuntimeError({ operation: "set", cause: "unavailable" });
                    slot.at = at;
                }),
        });
    const open = makeTestRuntime({
        ...memoryRuntimeFixture("test", "jobs"),
        alarm,
        tables: Effect.succeed(tables),
    });
    return { open, slot };
});
