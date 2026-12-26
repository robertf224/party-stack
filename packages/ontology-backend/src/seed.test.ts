import { it } from "@effect/vitest";
import { seedOntology, type SeedDescription } from "@party-stack/ontology-seed";
import { Type, type OntologyIR, type TypeDef } from "@party-stack/ontology-spec";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect, Stream } from "effect";
import { expect, test, vi } from "vitest";
import { objectDocument } from "./query.js";
import { objectSubset } from "./subset.js";
import { ownedFixture } from "./testing.js";

const field = (name: string, type: TypeDef = Type.string({})) => ({ name, displayName: name, type });
const ir: OntologyIR = {
    types: [],
    functions: [],
    actionTypes: [],
    objectTypes: [
        {
            name: "Team",
            displayName: "Team",
            pluralDisplayName: "Teams",
            primaryKey: "id",
            properties: [field("id", Type.integer({})), field("label")],
        },
        {
            name: "Person",
            displayName: "Person",
            pluralDisplayName: "People",
            primaryKey: "key",
            properties: [field("key"), field("team", Type.integer({})), field("joined", Type.timestamp({}))],
        },
    ],
    linkTypes: [
        {
            source: { objectType: "Person", name: "members", displayName: "Members" },
            target: { objectType: "Team", name: "teamOf", displayName: "Team" },
            foreignKey: "team",
            cardinality: "many",
        },
    ],
};
const description: SeedDescription = {
    version: 1,
    seed: 42,
    objects: {
        Person: { count: 1000, properties: { joined: { kind: "timestamp", startMs: 0, stepMs: 1000 } } },
        Team: { count: 100 },
    },
};

it.effect("a generated linked dataset can be written through owned storage and read back", () =>
    Effect.gen(function* () {
        const backend = yield* ownedFixture({
            ir,
            tables: yield* Memory.make(),
            namespace: "seed",
            mutators: {},
        });
        const data = seedOntology(ir, {
            ...description,
            objects: { Team: { count: 10 }, Person: { count: 40 } },
        });
        yield* backend.storage.transaction((tx) =>
            Effect.gen(function* () {
                for (const type of ["Team", "Person"])
                    for (const row of data.rows(type)) yield* tx.put(type, row);
            })
        );
        yield* backend.storage.read((tx) =>
            Effect.gen(function* () {
                const people = yield* tx.loadSubset("Person");
                expect(people).toHaveLength(40);
                for (const { value } of people) {
                    expect(yield* tx.get("Team", Number(value.team))).toEqual(
                        data.row("Team", Number(value.team) - 1)
                    );
                }
            })
        );
    })
);

test.each(["document", "subscription"])(
    "a repeated ordered %s decodes the window without a prior subset read",
    async (path) => {
        const namespace = "seed-window-" + path;
        const name = JSON.stringify(["ontology", namespace, "object", "Person"]);
        let decodes = 0;
        const make = Table.make;
        const tables = vi.spyOn(Table, "make").mockImplementation((options) => {
            const original = make(options);
            return options.name === name
                ? {
                      ...original,
                      decode: (encoded: string) => {
                          decodes++;
                          return original.decode(encoded);
                      },
                  }
                : original;
        });
        try {
            await Effect.runPromise(
                Effect.scoped(
                    Effect.gen(function* () {
                        const owner = yield* ownedFixture({
                            ir,
                            tables: yield* Memory.make(),
                            namespace,
                            mutators: {},
                        });
                        const seed = seedOntology(ir, description);
                        yield* owner.storage.transaction((tx) =>
                            Effect.gen(function* () {
                                for (const row of seed.rows("Person")) yield* tx.put("Person", row);
                            })
                        );
                        const selection = objectDocument(
                            objectSubset("Person", {
                                orderBy: [{ field: { _tag: "Field", path: ["joined"] }, direction: "desc" }],
                                limit: 10,
                            })
                        );
                        const read =
                            path === "document"
                                ? owner
                                      .query(selection)
                                      .pipe(
                                          Effect.map((result) =>
                                              (result.rows as { value: Record<string, unknown> }[]).map(
                                                  (r) => r.value
                                              )
                                          )
                                      )
                                : Effect.scoped(
                                      Effect.gen(function* () {
                                          const delivery = yield* owner.liveQuery!(selection, {
                                              delivery: {},
                                          });
                                          const frames = yield* delivery.frames.pipe(
                                              Stream.takeUntil((f) => f.end),
                                              Stream.runCollect
                                          );
                                          return frames.flatMap((f) =>
                                              f.changes.flatMap((c) =>
                                                  c.kind === "put" && c.record.kind === "base"
                                                      ? [c.record.value]
                                                      : []
                                              )
                                          );
                                      })
                                  );
                        const expected = Array.from({ length: 10 }, (_, i) => seed.key("Person", 999 - i));
                        expect((yield* read).map((r) => r.key)).toEqual(expected);
                        decodes = 0;
                        expect((yield* read).map((r) => r.key)).toEqual(expected);
                        expect(decodes).toBeGreaterThanOrEqual(10);
                        expect(decodes).toBeLessThanOrEqual(11);
                    })
                )
            );
        } finally {
            tables.mockRestore();
        }
    }
);
