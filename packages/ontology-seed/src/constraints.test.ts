import { it } from "@effect/vitest";
import { defineOntology, o, validate, type OntologyIR, type TypeDef } from "@party-stack/ontology-spec";
import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
import { Effect, Schema } from "effect";
import { expect, expectTypeOf, test } from "vitest";
import { describeOntology, seedOntology, syntheticOntology, type SeedDescription } from "./index.js";

const field = <N extends string, T extends TypeDef>(name: N, type: T) => ({ name, displayName: name, type });
const pattern = (regex: string) => o.string({ constraint: o.StringConstraint.regex({ regex }) });
const tags = (...labels: string[]) =>
    o.string({ constraint: o.StringConstraint.enum({ options: labels.map((value) => ({ value })) }) });
const defaults = { version: 1, seed: 29, objects: {} } as const;

const ir = defineOntology({
    types: [
        { name: "CategoryId", type: tags("road", "river", "hill") },
        { name: "Code", type: pattern("^CASE-[A-Z]{2}\\d{5}$") },
        {
            name: "Extra",
            type: o.struct({
                fields: [
                    field("code", pattern("^(red|green)-[a-z]{2,4}$")),
                    field("hint", o.optional({ type: o.string({ suggestions: [{ value: "nearby" }] }) })),
                    field("counts", o.map({ keyType: tags("yes", "no"), valueType: o.integer({}) })),
                    field("point", o.geopoint({})),
                ],
            }),
        },
    ],
    objectTypes: [
        {
            name: "Category",
            displayName: "Category",
            pluralDisplayName: "Categories",
            primaryKey: "id",
            properties: [
                field("id", tags("road", "river", "hill")),
                field("example", o.objectReference({ objectType: "Entry" })),
            ],
        },
        {
            name: "Entry",
            displayName: "Entry",
            pluralDisplayName: "Entries",
            primaryKey: "id",
            properties: [
                field("id", o.ref({ name: "Code" })),
                field("category", o.ref({ name: "CategoryId" })),
                field("report", o.ref({ name: "Extra" })),
                field(
                    "status",
                    o.union({
                        variants: [
                            { name: "staged", type: o.boolean({}) },
                            { name: "sent", type: o.timestamp({}) },
                        ],
                    })
                ),
                field("tags", o.list({ elementType: tags("one", "two") })),
                field("result", o.result({ okType: o.integer({}), errType: o.string({}) })),
                field(
                    "thumbnail",
                    o.attachment({
                        constraint: {
                            content: o.AttachmentContentConstraint.image({ mediaTypes: ["image/webp"] }),
                        },
                    })
                ),
            ],
        },
    ],
    linkTypes: [
        {
            source: { objectType: "Entry", name: "entries", displayName: "Entries" },
            target: { objectType: "Category", name: "category", displayName: "Category" },
            foreignKey: "category",
            cardinality: "many",
        },
    ],
    functions: [],
    actionTypes: [],
});
const description = {
    ...defaults,
    defaultCount: 20,
    optionalProbability: 1,
    listLength: 2,
    objects: { Category: { count: 3 } },
} as const;
test("addressable keys, structured values and cyclic links satisfy the complete ontology codecs", () => {
    const data = seedOntology(ir, description);
    const schemas = compileEffectSchemas(ir);
    const keys = new Set(Array.from(data.rows("Category"), (r) => r.id));
    expect(keys).toEqual(new Set(["road", "river", "hill"]));
    expect(data.count("Entry")).toBe(20);
    const rows = [...data.rows("Entry")];
    expectTypeOf(data.key("Entry", 0)).toEqualTypeOf<string>();
    expectTypeOf(rows[0]!.id).toEqualTypeOf<string>();
    if (false) {
        // @ts-expect-error Only ontology names are allowed on a typed definition.
        data.row("Unknown", 0);
    }
    const valid = Schema.is(Schema.toEncoded(schemas.objectSchemas.Entry!));
    for (const row of rows) {
        expect(valid(row)).toBe(true);
        expect(keys.has(row.category)).toBe(true);
        expect(row.id).toMatch(/^CASE-[A-Z]{2}\d{5}$/);
        expect(row.report.code).toMatch(/^(red|green)-[a-z]{2,4}$/);
        expect(row.report.hint).toBe("nearby");
        expect(Object.keys(row.report.counts)).toEqual(["yes", "no"]);
        expect(Math.abs(row.report.point.lat)).toBeLessThanOrEqual(90);
        expect(Math.abs(row.report.point.lon)).toBeLessThanOrEqual(180);
        expect(row.tags).toHaveLength(2);
        expect(row.thumbnail.type).toBe("image/webp");
    }
    for (const row of data.rows("Category")) expect(rows.some((r) => r.id === row.example)).toBe(true);
    expect(new Set(rows.map((r) => r.status.kind))).toEqual(new Set(["staged", "sent"]));
    const old = rows[4]!;
    old.tags.length = 0;
    expect(data.row("Entry", 4).tags).toHaveLength(2);
    expect(data.row("Entry", 4).report).toEqual(old.report);
    expect(data.row("Entry", 4).report).not.toBe(old.report);
});
test("a millionth constrained primary key is independent of page order and row count", () => {
    const data = seedOntology(ir, { ...description, defaultCount: 1_000_000 });
    expect(data.key("Entry", 999_999)).toBe("CASE-AJ99999");
    expect([...data.rows("Entry", 2, 6)]).toEqual([...seedOntology(ir, description).rows("Entry", 2, 6)]);
    expect(new Set(Array.from({ length: 1000 }, (_, i) => data.key("Entry", i * 1000))).size).toBe(1000);
});

test("constraint failures report the property, even for options no random draw would pick", () => {
    const make = (entry: SeedDescription["objects"][string]) =>
        seedOntology(ir, { ...description, objects: { ...description.objects, Entry: entry } });
    expect(() => seedOntology(ir, { ...description, objects: { Category: { count: 4 } } })).toThrow(
        /Category.id.*enum/
    );
    expect(() => make({ count: 2, keys: ["CASE-AA20000", "CASE-AA20000"] })).toThrow(/Entry.id.*distinct/);
    expect(() => make({ count: 1, keys: ["wrong"] })).toThrow(/Entry.id.*key/);
    expect(() =>
        make({ count: 1, properties: { thumbnail: { kind: "attachment", mediaType: "image/png" } } })
    ).toThrow(/Entry.thumbnail.*media/);
    expect(() =>
        make({ count: 1, properties: { category: { kind: "reference", target: "Entry" } } })
    ).toThrow(/Entry.category.*Category/);
    expect(() => make({ count: 1, properties: { status: { kind: "omit" } } })).toThrow(
        /Entry.status.*required/
    );
    const data = make({ count: 1, keys: ["CASE-AX00021"] });
    expect(data.key("Entry", 0)).toBe("CASE-AX00021");
    for (const category of data.rows("Category")) expect(category.example).toBe("CASE-AX00021");
});

const single = (type: TypeDef, key: TypeDef = o.string({})): OntologyIR => ({
    types: [],
    functions: [],
    linkTypes: [],
    actionTypes: [],
    objectTypes: [
        {
            name: "Test",
            displayName: "Test",
            pluralDisplayName: "Tests",
            primaryKey: "id",
            properties: [field("id", key), field("value", type)],
        },
    ],
});
test("explicit recipes cannot silently violate pattern constraints", () => {
    const schema = single(pattern("^ID-\\d$"));
    const recipe = (properties: SeedDescription["objects"][string]["properties"]) =>
        seedOntology(schema, { ...defaults, objects: { Test: { count: 12, properties } } });
    expect(() => recipe({ value: { kind: "choice", values: ["ID-1", "no"] } })).toThrow(/Test.value.*regex/);
    const data = recipe({ value: { kind: "text", template: "ID-{index}" } });
    expect(data.row("Test", 0).value).toBe("ID-0");
    expect(() => data.row("Test", 10)).toThrow(/Test\[10\][\s\S]*value/);
    expect(() =>
        seedOntology(single(o.integer({}), pattern("^[12]$")), { ...defaults, defaultCount: 3 })
    ).toThrow(/Test.id.*distinct/);
    const variable = single(o.integer({}), pattern("^(a|b)-[0-9]+$"));
    expect(() => seedOntology(variable, { ...defaults, defaultCount: 2 })).toThrow(/Test.id.*keys/);
    expect(
        [
            ...seedOntology(variable, {
                ...defaults,
                objects: { Test: { count: 2, keys: ["a-1", "b-2"] } },
            }).rows("Test"),
        ].map((v) => v.id)
    ).toEqual(["a-1", "b-2"]);
});

test("an optional recursive edge terminates and a required cycle reports its full path", () => {
    const ir = single(o.ref({ name: "Node" }));
    const self = o.ref({ name: "Node" });
    const schema = (next: TypeDef) => ({
        ...ir,
        types: [
            { name: "Node", type: o.struct({ fields: [field("label", o.string({})), field("next", next)] }) },
        ],
    });
    const config = { ...defaults, defaultCount: 1, optionalProbability: 1 };
    expect(seedOntology(schema(o.optional({ type: self })), config).row("Test", 0).value).toEqual({
        label: "label 1",
    });
    expect(() => seedOntology(schema(self), config)).toThrow(/Test.value.next.*recursive/);
});

it.effect.prop(
    "generated metadata is valid, and paged data agrees with the full codec for every generated type",
    [Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffffffff }))],
    ([seed]) =>
        Effect.sync(() => {
            const schema = syntheticOntology({ scale: 0.004, seed });
            expect(validate(schema)).toEqual({ kind: "ok", value: undefined });
            const generator = seedOntology(schema, {
                ...defaults,
                seed,
                defaultCount: 4,
                optionalProbability: 0.6,
                listLength: 2,
            });
            const codecs = compileEffectSchemas(schema);
            for (const { name } of schema.objectTypes) {
                const matches = Schema.is(Schema.toEncoded(codecs.objectSchemas[name]!));
                const batch = [...generator.rows(name)];
                expect(batch.every(matches)).toBe(true);
                expect([...generator.rows(name, 2, 4)]).toEqual(batch.slice(2));
            }
            for (const link of schema.linkTypes) {
                const used = new Set();
                for (const row of generator.rows(link.source.objectType)) {
                    const fk = row[link.foreignKey];
                    if (fk === undefined) continue;
                    expect([...generator.rows(link.target.objectType)].some((r) => r.id === fk)).toBe(true);
                    if (link.cardinality === "one") expect(used.has(fk)).toBe(false);
                    used.add(fk);
                }
            }
        }),
    { timeout: 30_000 }
);

test("explicit schema sizes override scale, and summaries include empty distributions", () => {
    const schema = syntheticOntology({
        objectTypes: 1,
        linkTypes: 5,
        actionTypes: 0,
        functions: 0,
        scale: 0.001,
    });
    expect(validate(schema).kind).toBe("ok");
    expect(describeOntology(schema)).toMatchObject({
        objectTypes: { n: 1 },
        linkTypes: 5,
        actionTypes: { n: 0 },
        logicSteps: 0,
        functions: { n: 0 },
    });
    expect(() => syntheticOntology({ scale: -5 })).toThrow(RangeError);
    expect(() => syntheticOntology({ objectTypes: 0 })).toThrow(RangeError);
});

test("one-to-one links use just the compatible target keys, preserving optional or absent links", () => {
    const schema: OntologyIR = syntheticOntology({
        seed: 42,
        objectTypes: 2,
        actionTypes: 0,
        functions: 0,
        valueTypes: 0,
        linkTypes: 0,
    });
    expect(schema.types).toEqual([]);
    schema.objectTypes[0]!.properties = [field("id", tags("west", "east", "north"))];
    const category = field("category", tags("east", "north") as TypeDef);
    schema.objectTypes[1]!.properties = [field("id", o.integer({})), category];
    schema.linkTypes.push({
        source: { objectType: "Type1", name: "entries", displayName: "Entries" },
        target: { objectType: "Type0", name: "group", displayName: "Group" },
        foreignKey: "category",
        cardinality: "one",
    });
    const config = { ...defaults, objects: { Type0: { count: 3 }, Type1: { count: 2 } } };
    const generator = seedOntology(schema, config);
    expect([...generator.rows("Type1")].map((r) => r.category)).toEqual(["east", "north"]);
    const more = { ...defaults, defaultCount: 3 };
    expect(() => seedOntology(schema, more)).toThrow(/Type1.category.*distinct compatible/);
    const changed = structuredClone(schema);
    changed.objectTypes[1]!.properties[1]!.type = o.optional({ type: pattern("^(east|north)$") });
    const another = seedOntology(changed, more);
    expect([...another.rows("Type1")].map((r) => r.category)).toEqual(["east", "north", undefined]);
    const none = structuredClone(schema);
    none.objectTypes[1]!.properties[1]!.type = tags("south");
    expect(() => seedOntology(none, config)).toThrow(/no compatible keys/);
});
test("a bounded list of a recursive value terminates at the first back edge", () => {
    const schema = single(o.ref({ name: "Node" }));
    schema.types.push({
        name: "Node",
        type: o.struct({
            fields: [
                field("label", o.string({})),
                field("related", o.list({ elementType: o.ref({ name: "Node" }) })),
            ],
        }),
    });
    const data = seedOntology(schema, { ...defaults, defaultCount: 3, listLength: 2 });
    expect(data.row("Test", 0)).toMatchObject({ value: { related: [] } });
});

test("narrow linked enums find distant keys in target order without enumerating the table", () => {
    const schema = syntheticOntology({
        seed: 42,
        objectTypes: 2,
        actionTypes: 0,
        functions: 0,
        linkTypes: 0,
    });
    schema.objectTypes[0]!.properties = [field("id", pattern("^X[0-9]{10}$"))];
    schema.objectTypes[1]!.properties = [
        field("id", o.string({})),
        field(
            "detail",
            o.struct({
                fields: [field("code", tags("X2147483646", "X0000000001", "X2147483647", "X0000000032"))],
            })
        ),
    ];
    schema.linkTypes.push({
        source: { objectType: "Type1", name: "extensions", displayName: "Extensions" },
        target: { objectType: "Type0", name: "base", displayName: "Base" },
        foreignKey: "detail.code",
        cardinality: "one",
    });
    const description = { ...defaults, objects: { Type1: { count: 3 }, Type0: { count: 2147483647 } } };
    const first = seedOntology(schema, description);
    expect([...first.rows("Type1")].map((r) => r.detail)).toEqual([
        { code: "X0000000001" },
        { code: "X0000000032" },
        { code: "X2147483646" },
    ]);
    expect(first.key("Type0", 2147483646)).toBe("X2147483646");
    expect(() =>
        seedOntology(schema, { ...defaults, objects: { ...description.objects, Type1: { count: 4 } } })
    ).toThrow(/distinct compatible/);
});

test("a shared primary key follows its parent across automatic and explicit keys", () => {
    const schema = syntheticOntology({
        seed: 42,
        objectTypes: 2,
        actionTypes: 0,
        functions: 0,
        linkTypes: 0,
    });
    for (const t of schema.objectTypes) t.properties = [field("id", o.string({}))];
    schema.linkTypes.push({
        source: { objectType: "Type1", name: "extensions", displayName: "Extensions" },
        target: { objectType: "Type0", name: "base", displayName: "Base" },
        foreignKey: "id",
        cardinality: "one",
    });
    const description = { ...defaults, objects: { Type1: { count: 2 }, Type0: { count: 3 } } };
    const first = seedOntology(schema, description);
    expect(first.objectTypes).toEqual(["Type1", "Type0"]);
    expect([...first.rows("Type1")]).toEqual([...first.rows("Type0", 0, 2)]);
    expect(() =>
        seedOntology(schema, { ...defaults, objects: { Type1: { count: 4 }, Type0: { count: 3 } } })
    ).toThrow(/Type1.id.*distinct compatible/);
    const explicit = (key: string) =>
        seedOntology(schema, {
            ...defaults,
            objects: { ...description.objects, Type1: { count: 1, keys: [key] } },
        });
    expect(explicit("Type0-3").key("Type1", 0)).toBe("Type0-3");
    expect(() => explicit("Type0-03")).toThrow(/Type1.id.*generated keys/);
    expect(() => explicit("Type0-4")).toThrow(/Type1.id.*generated keys/);
    const supplied = seedOntology(schema, {
        ...defaults,
        objects: { ...description.objects, Type0: { count: 2, keys: ["east", "north"] } },
    });
    expect([...supplied.rows("Type1")]).toEqual([{ id: "east" }, { id: "north" }]);
});
