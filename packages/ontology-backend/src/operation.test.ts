import { it } from "@effect/vitest";
import { implementOntology, schema as s } from "@party-stack/ontology-spec";
import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
import { eq, field, literal, selectField, sub, user } from "@party-stack/ontology-spec/query/ir";
import { build, guestAction } from "@party-stack/ontology-storage/module";
import { Runtime } from "@party-stack/runtime";
import { makeTestRuntime, memoryRuntimeFixture } from "@party-stack/runtime/testing";
import { Effect } from "effect";
import { deploy } from "./owned.js";
import { CurrentActionAuthorization, CurrentUser, policyView } from "./policy.js";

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
                implementOntology(ir, {
                    actionTypes: {
                        deliver: {
                            javascript: "entry",
                            mode: "effect",
                            runAs: actor,
                        },
                    },
                })
            );
            const runtime = yield* makeTestRuntime(memoryRuntimeFixture("test", "relay"));
            let executions = 0;
            const installation = yield* deploy(Object.values(graph.releases)[0]!, {
                loadJavaScript: () =>
                    Effect.succeed({
                        deliver: guestAction(async () => {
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

it.effect("an external policy cannot silently redact a required handler property", ({ expect }) =>
    Effect.gen(function* () {
        const ir = s.ontology({
            id: "notes",
            objectTypes: {
                Note: s.objectType({
                    primaryKey: "id",
                    properties: { id: s.string(), title: s.string(), extra: s.optional(s.string()) },
                }),
            },
            actionTypes: { inspect: s.actionType({ parameters: { single: s.boolean() } }) },
        });
        const graph = build(
            implementOntology(ir, {
                actionTypes: { inspect: { javascript: "entry", mode: "atomic" } },
            })
        );
        const runtime = yield* makeTestRuntime(memoryRuntimeFixture("test", "notes"));
        const observed: unknown[] = [];
        const installation = yield* deploy(Object.values(graph.releases)[0]!, {
            loadJavaScript: () =>
                Effect.succeed({
                    inspect: guestAction(async ({ single }, ctx) => {
                        const result = await ctx.transaction(async (tx) =>
                            single ? tx.get("Note", "first") : (await tx.query("Note", {}))[0]
                        );
                        observed.push(result);
                    }),
                }),
        }).pipe(Effect.provideService(Runtime, runtime));
        const owner = yield* installation.open;
        const note = { id: "first", title: "Required" };
        yield* owner.storage.transaction((tx) => tx.put("Note", note));
        const masked = {
            ...ir,
            policy: {
                objects: {
                    select: [
                        sub("notes", {
                            from: { source: { objectType: "Note" }, binding: "note" },
                            select: [selectField("id", field("note", "id"))],
                        }),
                    ],
                },
            },
        };
        for (const single of [true, false]) {
            const read = (id: string) => owner.applyAction({ name: "inspect", id, parameters: { single } });
            yield* read("visible-" + single);
            const result = yield* read("hidden-" + single).pipe(
                Effect.provideService(CurrentActionAuthorization, {
                    scope: "limited",
                    parameterSchemas: compileEffectSchemas(ir).actionParameterSchemas,
                    apply: (tx, request) =>
                        Effect.map(
                            policyView(
                                { ir: masked, loadSubset: (name, query) => tx.loadSubset(name, query) },
                                {}
                            ),
                            ({ tx }) => ({
                                read: tx,
                                parameters: request.parameters,
                            })
                        ),
                }),
                Effect.result
            );
            expect(result).toMatchObject({ _tag: "Failure", failure: { kind: "Forbidden" } });
        }
        expect(observed).toEqual([note, note]);
    })
);
