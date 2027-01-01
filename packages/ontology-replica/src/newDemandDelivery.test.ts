import { objectResult, coverageSelection, readObjects } from "@party-stack/ontology-backend";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { Type, type OntologyIR } from "@party-stack/ontology-spec";
import { eq, field, like } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Effect } from "effect";
import { expect, test } from "vitest";
import { makeReplica, replicaStateSource } from "./testing.js";

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    functions: [],
    actionTypes: [],
    objectTypes: [
        {
            name: "Facility",
            displayName: "Facility",
            pluralDisplayName: "Facilities",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "title", displayName: "Title", type: Type.string({}) },
            ],
        },
    ],
};
const execute: Parameters<typeof makeReplica>[0]["execute"] = () => Effect.void;

for (const shape of ["equality", "ordered prefix window"] as const)
    test(`a child's new ${shape} demand is delivered once its parent loads it from a backend without a feed`, async () => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const owned = yield* ownedFixture({
                        namespace: "upstream",
                        ir,
                        tables: yield* Memory.make(),
                        mutators: {},
                    });
                    yield* owned.storage.transaction((tx) =>
                        Effect.forEach(
                            ["Sandpoint", "Santa Fe", "Boise"],
                            (title, index) => tx.put("Facility", { id: `f${index}`, title }),
                            { discard: true }
                        )
                    );
                    // Like Foundry: snapshots only, no change feed or selected delivery, and loads take time.
                    const backend = {
                        ...owned,
                        changes: undefined,
                        liveQuery: undefined,

                        watch: undefined,
                        execute: (
                            ...[requestDocument, requestSettings]: Parameters<typeof owned.execute>
                        ) => {
                            if (requestSettings?.coverage)
                                return coverageSelection(requestDocument, requestSettings).pipe(
                                    Effect.flatMap((subset) => {
                                        return Effect.delay(readObjects(owned, subset), 300);
                                    }),
                                    Effect.map((snapshot) => objectResult(snapshot))
                                );
                            return owned.execute(requestDocument, requestSettings);
                        },
                    };
                    const parent = yield* makeReplica({
                        namespace: "worker",
                        ir,
                        tables: yield* Memory.make(),
                        backend,
                        execute,
                    });
                    const child = yield* makeReplica({
                        namespace: "ui",
                        ir,
                        tables: yield* Memory.make(),
                        source: replicaStateSource(parent),
                        execute,
                    });
                    yield* Effect.sleep(500);
                    const subset =
                        shape === "equality"
                            ? { objectType: "Facility", query: { where: eq(field("title"), "Santa Fe") } }
                            : {
                                  objectType: "Facility",
                                  query: {
                                      where: like(field("title"), "San%"),
                                      orderBy: [{ field: field("title"), direction: "asc" as const }],
                                      limit: 101,
                                  },
                              };
                    const started = Date.now();
                    yield* Effect.scoped(
                        Effect.gen(function* () {
                            yield* child.demand(subset);
                            yield* child.syncSubset(subset);
                        })
                    ).pipe(Effect.timeout("20 seconds"));
                    const elapsed = Date.now() - started;
                    expect(elapsed).toBeLessThan(3_000);
                })
            )
        );
    }, 30_000);
