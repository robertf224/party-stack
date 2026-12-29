import { it } from "@effect/vitest";
import { implementation, operation, schema as s } from "@party-stack/ontology-spec";
import { eq, literal, user } from "@party-stack/ontology-spec/query/ir";
import { build, operationHandler } from "@party-stack/ontology-storage/module";
import { Runtime } from "@party-stack/runtime";
import { makeTestRuntime, memoryRuntimeFixture } from "@party-stack/runtime/testing";
import { Effect } from "effect";
import { deploy } from "./owned.js";
import { CurrentUser } from "./policy.js";

it.effect(
    "raw ownership or an ambient username cannot stand in for the caller's action grant",
    ({ expect }) =>
        Effect.gen(function* () {
            const actor = "worker";
            const ir = s.ontology({
                id: "relay",
                user: s.string(),
                objectTypes: {},
                actionTypes: { deliver: s.actionType({ parameters: {} }) },
                policy: {
                    objects: { select: [] },
                    actions: [{ actionType: "deliver", check: eq(user(), literal(actor)) }],
                },
            });
            const graph = build(
                implementation({
                    ontology: ir,
                    actions: {
                        deliver: operation({
                            javascript: "entry",
                            mode: "effect",
                            runAs: actor,
                        }),
                    },
                })
            );
            const runtime = yield* makeTestRuntime(memoryRuntimeFixture("test", "relay"));
            let executions = 0;
            const installation = yield* deploy(Object.values(graph.releases)[0]!, {
                loadJavaScript: () =>
                    Effect.succeed({
                        deliver: operationHandler(async () => {
                            executions++;
                        }),
                    }),
            }).pipe(Effect.provideService(Runtime, runtime));
            const backend = yield* installation.open;
            const result = yield* Effect.result(
                backend
                    .applyAction({ name: "deliver", id: "d", parameters: {} })
                    .pipe(Effect.provideService(CurrentUser, "untrusted"))
            );
            expect(executions).toBe(0);
            expect(result._tag).toBe("Failure");
        })
);
