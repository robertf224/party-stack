import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { Type, type OntologyIR } from "@party-stack/ontology-spec";
import { eq, field } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Effect } from "effect";
import { expect, test } from "vitest";
import { makeReplica, replicaStateSource } from "./testing.js";

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Item",
            displayName: "Item",
            pluralDisplayName: "Items",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "group", displayName: "Group", type: Type.string({}) },
                { name: "shelf", displayName: "Shelf", type: Type.string({}) },
            ],
        },
    ],
    actionTypes: [
        {
            name: "remove",
            displayName: "Remove",
            parameters: [{ name: "id", displayName: "ID", type: Type.string({}) }],
            logic: [],
        },
    ],
};
const execute: Parameters<typeof makeReplica>[0]["execute"] = (tx, action) =>
    tx.delete("Item", String(action.parameters.id));
const shelf = { objectType: "Item", query: { where: eq(field("shelf"), "front") } };
const group = { objectType: "Item", query: { where: eq(field("group"), "g1") } };

test.each(["committed", "speculative"] as const)(
    "a %s view that newly selects a cached row the source deleted drops it, without the old view having delivered the delete",
    async (kind) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const owned = yield* ownedFixture({
                        namespace: `view-repair-${kind}`,
                        ir,
                        tables: yield* Memory.make(),
                        mutators: { remove: (tx, action) => tx.delete("Item", String(action.parameters.id)) },
                    });
                    yield* owned.storage.transaction((tx) =>
                        Effect.forEach(
                            [
                                { id: "kept", group: "g1", shelf: "front" },
                                { id: "stale", group: "g1", shelf: "front" },
                                { id: "other", group: "g2", shelf: "front" },
                            ],
                            (row) => tx.put("Item", row),
                            { discard: true }
                        )
                    );
                    const parent =
                        kind === "speculative"
                            ? yield* makeReplica({
                                  namespace: "parent",
                                  ir,
                                  tables: yield* Memory.make(),
                                  backend: owned,
                                  execute,
                              })
                            : undefined;
                    const child = yield* makeReplica({
                        namespace: "child",
                        ir,
                        tables: yield* Memory.make(),
                        ...(parent ? { source: replicaStateSource(parent) } : { backend: owned }),
                        execute,
                        objectCacheGc: false,
                        demand: { idleRetentionMs: 0 },
                    });
                    // An earlier screen caches the rows; leaving it keeps them cached but out of the view.
                    yield* Effect.scoped(child.demand(shelf).pipe(Effect.andThen(child.syncSubset(shelf))));
                    expect(yield* child.confirmed.get("Item", "stale")).toBeDefined();
                    yield* child.syncOnce;
                    // The source deletes a row the view no longer selects, so no delivery removes it.
                    yield* owned.applyAction({
                        id: "remove-stale",
                        name: "remove",
                        parameters: { id: "stale" },
                    });
                    if (parent) yield* parent.syncOnce;
                    yield* Effect.scoped(
                        Effect.gen(function* () {
                            yield* child.demand(group);
                            yield* child.syncSubset(group);
                            const rows = yield* child.loadSubset("Item", group.query);
                            expect(rows.map((row) => row.key)).toEqual(["kept"]);
                            expect(yield* child.confirmed.get("Item", "stale")).toBeUndefined();
                            // A row outside the new view keeps its cached copy.
                            expect(yield* child.confirmed.get("Item", "other")).toBeDefined();
                        })
                    );
                })
            )
        );
    }
);
