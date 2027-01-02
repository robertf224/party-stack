import { it } from "@effect/vitest";
import { schema as s } from "@party-stack/ontology-spec";
import { gt, metadata } from "@party-stack/ontology-spec/expression";
import { caseWhen, forEach } from "@party-stack/ontology-spec/program";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { executeAction } from "./actions.js";
import { ownedFixture } from "./testing.js";

const ir = s.ontology({
    objectTypes: {
        Item: s.objectType({ primaryKey: "id", properties: { id: s.string(), count: s.integer() } }),
    },
    actionTypes: ({ createObject }) => ({
        receive: s.actionType({
            parameters: { batches: s.list(s.struct({ ids: s.list(s.string()), count: s.integer() })) },
            program: ({ batches }) => [
                forEach({ batch: batches }, ({ batch }) => [
                    forEach({ id: batch.ids }, ({ id }) => [
                        caseWhen({
                            when: gt(batch.count, 0),
                            then: () => [createObject("Item", { id, count: batch.count })],
                        }),
                    ]),
                ]),
            ],
        }),
    }),
});

it.effect(
    "nested iteration retains its enclosing bindings and rolls back all preceding iterations on conflict",
    () =>
        Effect.gen(function* () {
            const backend = yield* ownedFixture({ ir, namespace: "iteration", tables: yield* Memory.make() });
            const receive = (id: string, ...batches: { ids: string[]; count: number }[]) =>
                backend.applyAction({ id, name: "receive", parameters: { batches } });
            const read = (key: string) => backend.storage.read((tx) => tx.get("Item", key));
            yield* receive("empty");
            yield* receive(
                "ok",
                { ids: ["a", "b"], count: 3 },
                { ids: ["c"], count: 0 },
                { ids: ["d"], count: 5 }
            );
            expect(yield* read("a")).toMatchObject({ count: 3 });
            expect(yield* read("b")).toMatchObject({ count: 3 });
            expect(yield* read("c")).toBeUndefined();
            expect(yield* read("d")).toMatchObject({ count: 5 });
            expect(
                yield* Effect.result(receive("fail", { ids: ["e"], count: 2 }, { ids: ["f", "a"], count: 1 }))
            ).toMatchObject({
                _tag: "Failure",
                failure: { kind: "Conflict" },
            });
            expect(yield* read("e")).toBeUndefined();
            expect(yield* read("f")).toBeUndefined();
            expect(yield* read("a")).toMatchObject({ count: 3 });
        })
);

test("a transaction cannot implicitly fetch metadata from an arbitrary argument", () => {
    expect(() =>
        s.ontology({
            objectTypes: {
                Item: s.objectType({
                    primaryKey: "id",
                    properties: { id: s.string(), size: s.optional(s.double()) },
                }),
            },
            actionTypes: ({ createObject }) => ({
                upload: s.actionType({
                    parameters: { file: s.attachment() },
                    program: ({ file }) => [createObject("Item", { id: "one", size: metadata(file).size })],
                }),
            }),
        })
    ).toThrow(/attachment metadata/);
});

it.effect(
    "a portable prediction replaces both a custom local handler and the server body, including opt-out",
    () =>
        Effect.gen(function* () {
            const action = ir.actionTypes[0]!;
            const request = {
                id: "example",
                name: "receive",
                parameters: { batches: [{ ids: ["a"], count: 1 }] },
            };
            for (const [prediction, expected] of [
                [undefined, ["custom"]],
                [{ kind: "atomic", edits: [] }, []],
                [action.program, ["a"]],
            ] as const) {
                const written: unknown[] = [];
                yield* executeAction({
                    ir: {
                        ...ir,
                        actionTypes: [
                            {
                                ...action,
                                prediction: prediction && { kind: "atomic", edits: [...prediction.edits] },
                            },
                        ],
                    },
                    request,
                    prediction: true,
                    mutators: {
                        receive: () =>
                            Effect.sync(() => {
                                written.push("custom");
                            }),
                    },
                    tx: {
                        get: () => Effect.succeed(undefined),
                        put: (_, row) =>
                            Effect.sync(() => {
                                written.push(row.id);
                            }),
                        delete: () => Effect.die("unexpected delete"),
                        loadSubset: () => Effect.die("unexpected load"),
                        patch: () => Effect.die("unexpected update"),
                    },
                });
                expect(written).toEqual(expected);
            }
        })
);
