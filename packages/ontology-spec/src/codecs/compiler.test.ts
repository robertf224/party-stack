import { Result as EffectResult, Schema } from "effect";
import { Temporal } from "temporal-polyfill";
import { describe, expect, it } from "vitest";
import { patternCheck } from "../ir/choices.js";
import { TypeDef as Type, Expression } from "../ir/generated/builders.js";
import { SourcedEgressReference } from "./codecs.js";
import { compileEffectSchemas, compileEffectStruct } from "./compiler.js";
import { ExpressionSchema } from "./ir.js";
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
        { name: "Identifier", type: Type.integer({}) },
        {
            name: "Node",
            type: Type.struct({
                fields: [
                    field("label", Type.string({})),
                    field("children", Type.list({ elementType: Type.reference({ name: "Node" }) })),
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
                field("id", Type.reference({ name: "Identifier" })),
                field("parent", Type.optional({ type: Type.objectReference({ objectType: "Entry" }) })),
                field("tree", Type.reference({ name: "Node" })),
                field("outcome", Type.result({ okType: Type.date({}), errType: Type.timestamp({}) })),
                field("dates", Type.map({ keyType: Type.string({}), valueType: Type.timestamp({}) })),
                field("note", Type.optional({ type: Type.string({}) })),
            ],
        },
    ],
    actionTypes: [
        {
            name: "createEntry",
            displayName: "Create Entry",

            parameters: [
                { ...field("id", Type.integer({})), defaultValue: Expression.literal({ value: 1 }) },
                field("at", Type.optional({ type: Type.timestamp({}) })),
            ],
        },
    ],
    functions: [
        {
            name: "search",
            displayName: "Search",
            parameters: [field("at", Type.optional({ type: Type.timestamp({}) }))],
            returnType: Type.list({ elementType: Type.reference({ name: "Entry" }) }),
        },
    ],
});

describe("runtime Effect schemas", () => {
    it("round-trips egress instructions and grants, requiring approval to open a sourced reference", () => {
        const instruction = Expression.deriveEgress("directory");
        expect(Schema.decodeUnknownSync(ExpressionSchema)(instruction)).toEqual(instruction);
        const schema = compileEffectStruct(empty, [field("access", Type.egressReference("directory"))]);
        const fixed = { egress: "directory" };
        const legacy = { ...fixed, source: { objectType: "Account", primaryKey: "a", property: "access" } };
        const issued = { ...legacy, grant: "approval-1" };
        for (const access of [fixed, legacy, issued]) {
            const value = Schema.decodeUnknownSync(schema)({ access });
            expect(Schema.encodeSync(schema)(value)).toStrictEqual({ access });
        }
        expect(Schema.is(SourcedEgressReference)(issued)).toBe(true);
        for (const access of [fixed, legacy, { ...legacy, grant: "" }, { ...legacy, grant: 1 }])
            expect(Schema.is(SourcedEgressReference)(access)).toBe(false);
    });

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
        ir.objectTypes[0]!.properties.push(field("__proto__", Type.string({})));
        const compiled = compileEffectSchemas(ir);
        ir.types[0]!.type = Type.string({});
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
        const arbitrary = compileEffectSchemas({ ...empty, types: [{ name: "a.b", type: Type.string({}) }] });
        expect(Schema.decodeUnknownSync(arbitrary.namedSchemas["a.b"]!)("ok")).toBe("ok");
    });

    it("rejects broken references, duplicate names, invalid regexes, and circular reference keys at setup", () => {
        for (const type of [
            Type.reference({ name: "Missing" }),
            Type.objectReference({ objectType: "Missing" }),
            Type.string({ checks: [patternCheck("[")] }),
        ])
            expect(() => compileEffectSchemas({ ...empty, types: [{ name: "Broken", type }] })).toThrow(
                /Unknown ontology type|Cannot resolve primary key|regular expression/i
            );
        const ir = definition();
        ir.types.push({ name: "Identifier", type: Type.string({}) });
        expect(() => compileEffectSchemas(ir)).toThrow("Duplicate ontology schema");
        const circular = definition();
        circular.types[0]!.type = Type.objectReference({ objectType: "Entry" });
        expect(() => compileEffectSchemas(circular)).toThrow("Circular object reference primary key");
    });
});

it("rejects nested encrypted wrappers through containers and named references", () => {
    for (const type of [
        Type.encrypted({ type: Type.encrypted({ type: Type.string({}) }) }),
        Type.encrypted({ type: Type.list({ elementType: Type.reference({ name: "Secret" }) }) }),
    ]) {
        const ir: OntologyIR = {
            ...empty,
            types: [
                { name: "Secret", type: Type.encrypted({ type: Type.string({}) }) },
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
                    type: Type.encrypted({
                        type: Type.struct({ fields: [field("value", Type.string({}))] }),
                    }),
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
    ir.types.push({ name: "Secret", type: Type.encrypted({ type: Type.string({}) }) });
    const schemas = compileEffectSchemas(ir);
    expect(schemas.struct([])).toBe(schemas.struct([]));
    const id = schemas.struct([field("id", Type.objectReference({ objectType: "Entry" }))]);
    const title = schemas.struct([field("id", Type.string({}))]);
    expect(Schema.is(id)({ id: 2 })).toBe(true);
    expect(Schema.is(title)({ id: "2" })).toBe(true);
    expect(Schema.is(id)({ id: "2" })).toBe(false);
    expect(() => schemas.struct([field("f", Type.reference({ name: "Missing" }))])).toThrow(
        /Unknown ontology type/
    );
    expect(() =>
        schemas.struct([field("f", Type.encrypted({ type: Type.reference({ name: "Secret" }) }))])
    ).toThrow(/encrypted wrapper/);
});

it("a focused record follows recursive types, keys and whole-object references in either order", () => {
    const ir = definition();
    const key = field("key", Type.objectReference({ objectType: "Entry" }));
    const node = field("tree", Type.reference({ name: "Node" }));
    const tree = { label: "root", children: [{ label: "leaf", children: [] }] };
    const fields = [key, node];
    const valid = Schema.is(compileEffectStruct(ir, fields));
    expect(valid({ key: 1, tree })).toBe(true);
    expect(valid({ key: "1", tree })).toBe(false);
    expect(valid({ key: 1, tree: { label: "root", children: [{ label: 2 }] } })).toBe(false);
    const whole = field("row", Type.reference({ name: "Entry" }));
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
        Schema.is(compileEffectStruct(ir, [field("id", Type.objectReference({ objectType: "Entry" }))]))({
            id: 3,
        });
    expect(acceptsKey).not.toThrow();
    expect(acceptsKey()).toBe(true);
    expect(() => compileEffectSchemas(ir)).toThrow(/unused/);
});
it("cold input compilation enforces missing references, nested encryption and circular keys", () => {
    const ir = definition();
    ir.types.push({ name: "Secret", type: Type.encrypted({ type: Type.string({}) }) });
    expect(() => compileEffectStruct(ir, [field("bad", Type.reference({ name: "Missing" }))])).toThrow(
        /Unknown ontology type/
    );
    expect(() =>
        compileEffectStruct(ir, [field("bad", Type.encrypted({ type: Type.reference({ name: "Secret" }) }))])
    ).toThrow(/encrypted wrapper/);
    const loop = definition();
    const self = Type.objectReference({ objectType: "Entry" });
    loop.objectTypes[0]!.properties[0]!.type = self;
    expect(() => compileEffectStruct(loop, [field("entry", self)])).toThrow(/Circular object reference/);
});
