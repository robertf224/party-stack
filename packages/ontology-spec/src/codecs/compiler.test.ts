import { Result as EffectResult, Schema } from "effect";
import { Temporal } from "temporal-polyfill";
import { describe, expect, it } from "vitest";
import { o } from "../ir/generated/builders.js";
import { compileEffectSchemas, compileEffectStruct } from "./compiler.js";
import type { OntologyIR, TypeDef } from "../ir/generated/types.js";

const field = (name: string, type: TypeDef) => ({ name, displayName: name, type });
const empty: OntologyIR = {
    types: [],
    objectTypes: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
};
const definition = (): OntologyIR => ({
    ...empty,
    types: [
        { name: "Identifier", type: o.integer({}) },
        {
            name: "Node",
            type: o.struct({
                fields: [
                    field("label", o.string({})),
                    field("children", o.list({ elementType: o.ref({ name: "Node" }) })),
                ],
            }),
        },
    ],
    objectTypes: [
        {
            name: "Entry",
            displayName: "Entry",
            pluralDisplayName: "Entries",
            primaryKey: "id",
            properties: [
                field("id", o.ref({ name: "Identifier" })),
                field("parent", o.optional({ type: o.objectReference({ objectType: "Entry" }) })),
                field("tree", o.ref({ name: "Node" })),
                field("outcome", o.result({ okType: o.date({}), errType: o.timestamp({}) })),
                field("dates", o.map({ keyType: o.string({}), valueType: o.timestamp({}) })),
                field("note", o.optional({ type: o.string({}) })),
            ],
        },
    ],
    actionTypes: [
        {
            name: "createEntry",
            displayName: "Create Entry",
            logic: [],
            parameters: [
                { ...field("id", o.integer({})), defaultValue: o.Expression.literal({ value: 1 }) },
                field("at", o.optional({ type: o.timestamp({}) })),
            ],
        },
    ],
    functions: [
        {
            name: "search",
            displayName: "Search",
            parameters: [field("at", o.optional({ type: o.timestamp({}) }))],
            returnType: o.list({ elementType: o.ref({ name: "Entry" }) }),
        },
    ],
});

describe("runtime Effect schemas", () => {
    it("compiles recursive records, portable Results, Temporal JSON, and action/query parameters", () => {
        const compiled = compileEffectSchemas(definition());
        const schema = compiled.objectSchemas.Entry!;
        const portable = {
            id: 42,
            parent: 1,
            tree: { label: "root", children: [{ label: "leaf", children: [] }] },
            outcome: { kind: "ok", value: Temporal.PlainDate.from("2000-02-29") },
            dates: { created: Temporal.Instant.from("2026-10-19T12:00:00.123456789Z") },
        };
        const value = Schema.decodeUnknownSync(schema)(portable);
        expect(value.outcome).toEqual(EffectResult.succeed(portable.outcome.value));
        expect(Schema.encodeSync(schema)(value)).toEqual(portable);
        const json = Schema.fromJsonString(Schema.toCodecJson(schema));
        const text = Schema.encodeSync(json)(value);
        expect(JSON.parse(text)).toMatchObject({
            outcome: { kind: "ok", value: "2000-02-29" },
            dates: { created: "2026-10-19T12:00:00.123456789Z" },
        });
        expect(Schema.decodeUnknownSync(json)(text)).toEqual(value);
        const failure = { ...value, outcome: EffectResult.fail(portable.dates.created) };
        expect(Schema.decodeUnknownSync(json)(Schema.encodeSync(json)(failure))).toEqual(failure);
        for (const change of [
            { id: "wrong" },
            { parent: "wrong" },
            { id: 2147483648 },
            { note: null },
            { tree: { label: "root", children: [{ label: 1, children: [] }] } },
        ])
            expect(() => Schema.decodeUnknownSync(schema)({ ...portable, ...change })).toThrow(/Expected/);
        expect(Schema.decodeUnknownSync(compiled.actionParameterSchemas.createEntry!)({ at: null })).toEqual({
            at: null,
        });
        expect(Schema.decodeUnknownSync(compiled.actionParameterSchemas.createEntry!)({})).toEqual({});
        expect(() =>
            Schema.decodeUnknownSync(compiled.actionParameterSchemas.createEntry!)({ id: null })
        ).toThrow(/Expected/);
        expect(Schema.decodeUnknownSync(compiled.functionParameterSchemas.search!)({})).toEqual({});
        expect(() =>
            Schema.decodeUnknownSync(compiled.functionParameterSchemas.search!)({ at: null })
        ).toThrow(/Expected/);
        expect(Schema.decodeUnknownSync(compiled.functionReturnSchemas.search!)([portable])).toEqual([value]);
    });

    it("captures definitions before resolving lazy references and supports arbitrary data-field names", () => {
        const ir = definition();
        ir.objectTypes[0]!.properties.push(field("__proto__", o.string({})));
        const compiled = compileEffectSchemas(ir);
        ir.types[0]!.type = o.string({});
        const schema = compiled.objectSchemas.Entry!;
        const portable = {
            id: 1,
            tree: { label: "root", children: [] },
            dates: {},
            outcome: { kind: "ok", value: Temporal.PlainDate.from("2000-01-01") },
            ["__proto__"]: "ordinary data",
        };
        expect(Schema.encodeSync(schema)(Schema.decodeUnknownSync(schema)(portable))).toEqual(portable);
        expect(() => Schema.decodeUnknownSync(schema)({ ...portable, id: "wrong" })).toThrow(/Expected/);
        expect(Object.isFrozen(compiled.objectSchemas)).toBe(true);
        const arbitrary = compileEffectSchemas({ ...empty, types: [{ name: "a.b", type: o.string({}) }] });
        expect(Schema.decodeUnknownSync(arbitrary.namedSchemas["a.b"]!)("ok")).toBe("ok");
    });

    it("rejects broken references, duplicate names, invalid regexes, and circular reference keys at setup", () => {
        for (const type of [
            o.ref({ name: "Missing" }),
            o.objectReference({ objectType: "Missing" }),
            o.string({ constraint: o.StringConstraint.regex({ regex: "[" }) }),
        ])
            expect(() => compileEffectSchemas({ ...empty, types: [{ name: "Broken", type }] })).toThrow(
                /Unknown ontology type|Cannot resolve primary key|regular expression/i
            );
        const ir = definition();
        ir.types.push({ name: "Identifier", type: o.string({}) });
        expect(() => compileEffectSchemas(ir)).toThrow("Duplicate ontology schema");
        const circular = definition();
        circular.types[0]!.type = o.objectReference({ objectType: "Entry" });
        expect(() => compileEffectSchemas(circular)).toThrow("Circular object reference primary key");
    });
});

it("rejects nested encrypted wrappers through containers and named references", () => {
    for (const type of [
        o.encrypted({ type: o.encrypted({ type: o.string({}) }) }),
        o.encrypted({ type: o.list({ elementType: o.ref({ name: "Secret" }) }) }),
    ]) {
        const ir: OntologyIR = {
            ...empty,
            types: [
                { name: "Secret", type: o.encrypted({ type: o.string({}) }) },
                { name: "Invalid", type },
            ],
        };
        expect(() => compileEffectSchemas(ir)).toThrow("another encrypted wrapper");
    }
    expect(() =>
        compileEffectSchemas({
            ...empty,
            types: [
                {
                    name: "Valid",
                    type: o.encrypted({ type: o.struct({ fields: [field("value", o.string({}))] }) }),
                },
            ],
        })
    ).not.toThrow();
});

it("shares compiled codecs per definition object", () => {
    const ir = definition();
    const first = compileEffectSchemas(ir);
    expect(compileEffectSchemas(ir)).toBe(first);
    // Equal definitions in other objects compile independently.
    expect(compileEffectSchemas(definition())).not.toBe(first);
});

it("compiles independent query inputs against existing references without weakening validation", () => {
    const ir = definition();
    ir.types.push({ name: "Secret", type: o.encrypted({ type: o.string({}) }) });
    const schemas = compileEffectSchemas(ir);
    expect(schemas.struct([])).toBe(schemas.struct([]));
    const id = schemas.struct([field("id", o.objectReference({ objectType: "Entry" }))]);
    const title = schemas.struct([field("id", o.string({}))]);
    expect(Schema.is(id)({ id: 2 })).toBe(true);
    expect(Schema.is(title)({ id: "2" })).toBe(true);
    expect(Schema.is(id)({ id: "2" })).toBe(false);
    expect(() => schemas.struct([field("f", o.ref({ name: "Missing" }))])).toThrow(/Unknown ontology type/);
    expect(() => schemas.struct([field("f", o.encrypted({ type: o.ref({ name: "Secret" }) }))])).toThrow(
        /encrypted wrapper/
    );
});

it("a focused record follows recursive types, keys and whole-object references in either order", () => {
    const ir = definition();
    const key = field("key", o.objectReference({ objectType: "Entry" }));
    const node = field("tree", o.ref({ name: "Node" }));
    const tree = { label: "root", children: [{ label: "leaf", children: [] }] };
    const fields = [key, node];
    const valid = Schema.is(compileEffectStruct(ir, fields));
    expect(valid({ key: 1, tree })).toBe(true);
    expect(valid({ key: "1", tree })).toBe(false);
    expect(valid({ key: 1, tree: { label: "root", children: [{ label: 2 }] } })).toBe(false);
    const whole = field("row", o.ref({ name: "Entry" }));
    const record = compileEffectStruct(ir, [key, whole]);
    const reversed = compileEffectStruct(ir, [whole, key]);
    const expected = Schema.is(compileEffectSchemas(ir).struct([whole, key]));
    const complete = {
        id: 1,
        tree,
        outcome: EffectResult.succeed(Temporal.PlainDate.from("2025-01-01")),
        dates: {},
    };
    expect(expected({ row: complete, key: 1 })).toBe(true);
    for (const row of [complete, { id: 1 }, { ...complete, note: 45 }, { ...complete, id: "wrong" }]) {
        const value = { row, key: 1 };
        expect(Schema.is(record)(value)).toBe(expected(value));
        expect(Schema.is(reversed)(value)).toBe(expected(value));
    }
});
it("a cold focused schema can validate a key without touching unrelated actions or object values", () => {
    const ir = definition();
    const object = ir.objectTypes[0]!;
    object.properties.push({
        name: "cold",
        displayName: "Cold",
        get type(): TypeDef {
            throw new Error("unused field");
        },
    });
    Object.defineProperty(ir, "actionTypes", {
        get: () => {
            throw new Error("unused actions");
        },
    });
    const acceptsKey = () =>
        Schema.is(compileEffectStruct(ir, [field("id", o.objectReference({ objectType: "Entry" }))]))({
            id: 3,
        });
    expect(acceptsKey).not.toThrow();
    expect(acceptsKey()).toBe(true);
    expect(() => compileEffectSchemas(ir)).toThrow(/unused/);
});
it("cold input compilation enforces missing references, nested encryption and circular keys", () => {
    const ir = definition();
    ir.types.push({ name: "Secret", type: o.encrypted({ type: o.string({}) }) });
    expect(() => compileEffectStruct(ir, [field("bad", o.ref({ name: "Missing" }))])).toThrow(
        /Unknown ontology type/
    );
    expect(() =>
        compileEffectStruct(ir, [field("bad", o.encrypted({ type: o.ref({ name: "Secret" }) }))])
    ).toThrow(/encrypted wrapper/);
    const loop = definition();
    const self = o.objectReference({ objectType: "Entry" });
    loop.objectTypes[0]!.properties[0]!.type = self;
    expect(() => compileEffectStruct(loop, [field("entry", self)])).toThrow(/Circular object reference/);
});
