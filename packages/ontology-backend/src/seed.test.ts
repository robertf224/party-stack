import { it } from "@effect/vitest";
import { o, type OntologyIR, type TypeDef } from "@party-stack/ontology-spec";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect, Schema, Stream } from "effect";
import { Temporal } from "temporal-polyfill";
import { expect, test, vi } from "vitest";
import { objectDocument } from "./query.js";
import { objectSubset } from "./subset.js";
import { ownedFixture, seedOntology, type SeedDescription } from "./testing.js";

const field = (name: string, type: TypeDef = o.string({})) => ({ name, displayName: name, type });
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
            properties: [field("id", o.integer({})), field("label")],
        },
        {
            name: "Person",
            displayName: "Person",
            pluralDisplayName: "People",
            primaryKey: "key",
            properties: [
                field("key"),
                field("name"),
                field("team", o.integer({})),
                field("joined", o.timestamp({})),
                field("phone", o.optional({ type: o.string({}) })),
                field("score", o.integer({})),
                field("active", o.boolean({})),
                field("tags", o.list({ elementType: o.string({}) })),
                field(
                    "state",
                    o.string({
                        constraint: o.StringConstraint.enum({
                            options: [
                                { value: "open", label: "Open" },
                                { value: "closed", label: "Closed" },
                            ],
                        }),
                    })
                ),
            ],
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
        Person: {
            count: 1000,
            properties: {
                name: { kind: "name" },
                phone: { kind: "phone" },
                team: { kind: "reference", target: "Team", hot: { count: 2, probability: 0.8 } },
                score: { kind: "integer", min: 2, max: 10 },
                joined: { kind: "timestamp", startMs: 0, stepMs: 1000 },
                state: { kind: "choice", values: ["closed", "open", "open"] },
            },
        },
        Team: { count: 100, properties: { label: { kind: "text", template: "Team {index} ({key})" } } },
    },
};

it.effect.prop(
    "seed, field and row address survive reordering, batching and unrelated additions",
    [
        Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffffffff })),
        Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 995 })),
    ],
    ([seed, offset]) =>
        Effect.sync(() => {
            const data = seedOntology(ir, { ...description, seed });
            const shuffled = structuredClone(ir);
            shuffled.objectTypes.reverse();
            shuffled.objectTypes[0]!.properties.unshift(field("added", o.double({})));
            const expanded = seedOntology(shuffled, JSON.parse(JSON.stringify({ ...description, seed })));
            const rows = [...data.rows("Person", offset, offset + 5)];
            for (let i = 4; i >= 0; i--) {
                const row = expanded.row("Person", offset + i);
                expect(row).toMatchObject(rows[i]!);
                expect(data.row("Person", offset + i)).toEqual(rows[i]);
                expect(row.team).toBeGreaterThanOrEqual(1);
                expect(row.team).toBeLessThanOrEqual(100);
                expect(row.joined).toEqual(Temporal.Instant.fromEpochMilliseconds((offset + i) * 1000));
            }
        }),
    { arbitrary: { runs: 35 } }
);

test("the version pins its values, skew and keys without retaining generated rows", () => {
    const data = seedOntology(ir, description);
    expect(data.row("Team", 5)).toEqual({ id: 6, label: "Team 5 (6)" });
    const row = data.row("Person", 42);
    expect(row).toMatchObject({
        key: "Person-43",
        name: "Mira Brooks",
        phone: "+1-202-555-0182",
        team: 1,
        score: 3,
        active: true,
        state: "open",
    });
    const people = [...data.rows("Person")];
    const hot = people.filter((person) => Number(person.team) <= 2).length;
    expect(hot).toBeGreaterThan(750);
    expect(hot).toBeLessThan(850);
    (row.tags as string[]).push("hello");
    expect(data.row("Person", 42).tags).toEqual([]);
    expect(() => data.row("Person", 1000)).toThrow(RangeError);
    const other = seedOntology(ir, { ...description, seed: 43 });
    expect([...other.rows("Person", 0, 4)]).not.toEqual(people.slice(0, 4));
    const large = seedOntology(ir, {
        ...description,
        objects: { ...description.objects, Person: { count: 1_000_000 } },
    });
    expect(large.row("Person", 999_999).key).toBe("Person-1000000");
});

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

test("wide text and photo references are stable across page boundaries and do not embed bytes", () => {
    const wide: OntologyIR = {
        ...ir,
        linkTypes: [],
        objectTypes: [
            {
                name: "Survey",
                displayName: "Survey",
                pluralDisplayName: "Surveys",
                primaryKey: "id",
                properties: [
                    field("id"),
                    field("notes"),
                    field("photo", o.attachment({})),
                    field("thumbnail", o.attachment({})),
                ],
            },
        ],
    };
    const properties = {
        notes: { kind: "paragraph", minLength: 11, maxLength: 8000 },
        photo: { kind: "attachment", mediaType: "image/png" },
        thumbnail: { kind: "attachment", mediaType: "image/png", poolSize: 4 },
    } as const;
    const generate = (overrides: Record<string, unknown> = {}) =>
        seedOntology(wide, {
            version: 1,
            seed: 9,
            objects: { Survey: { count: 100, properties: { ...properties, ...overrides } } },
        });
    const data = generate();
    const values = Array.from(data.rows("Survey"));
    const sizes = values.map((row) => String(row.notes).length);
    expect(Math.min(...sizes)).toBeGreaterThanOrEqual(11);
    expect(Math.min(...sizes)).toBeLessThan(500);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(8000);
    expect(Math.max(...sizes)).toBeGreaterThan(7500);
    expect(new Set(values.map((row) => JSON.stringify(row.photo))).size).toBe(100);
    expect(new Set(values.map((row) => JSON.stringify(row.thumbnail))).size).toBe(4);
    expect(values[43]?.photo).toMatchObject({ type: "image/png" });
    expect(Object.keys(values[43]?.photo as object).sort()).toEqual(["id", "type"]);
    expect([...generate().rows("Survey", 41, 46)]).toEqual(values.slice(41, 46));
    expect(() => generate({ photo: properties.notes })).toThrow(/string/);
    expect(() => generate({ notes: properties.photo })).toThrow(/attachment/);
    expect(() => generate({ notes: { ...properties.notes, maxLength: 3 } })).toThrow(/range/);
    expect(() => generate({ photo: { ...properties.photo, poolSize: 0 } })).toThrow();
});

test("reject invalid descriptions, unknown properties and dangling keys", () => {
    const generate = (objects: SeedDescription["objects"]) => seedOntology(ir, { ...description, objects });
    expect(() => generate({ Ghost: { count: 0 } })).toThrow(/Ghost/);
    expect(() => generate({ Team: { count: -1 } })).toThrow();
    expect(() => generate({ Team: { count: 1, properties: { bad: { kind: "name" } } } })).toThrow(/Team.bad/);
    expect(() => generate({ Person: { count: 1 } })).toThrow(/Team/);
    expect(() =>
        generate({
            Team: { count: 1 },
            Person: { count: 1, properties: { state: { kind: "choice", values: ["wrong"] } } },
        })
    ).toThrow(/enum/);
    expect(() => generate({ Person: { count: 1 }, Team: { count: 0 } })).toThrow(/empty/);
    expect(() => generate({ ...description.objects, Team: { count: 1 } })).toThrow(/hot/);
    expect(() =>
        generate({ Team: { count: 1, properties: { id: { kind: "integer", min: 0, max: 1 } } } })
    ).toThrow(/primary/);
});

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
                                          const delivery = yield* owner.subscribe!(selection);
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
