import { allowedValues, stringOptions, validate } from "@party-stack/ontology-spec";
import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
import { Schema } from "effect";
import { expect, it } from "vite-plus/test";
import { convertFoundryValueTypeFieldType } from "./convertMetaTypeDef.js";
import type { TypeDef } from "@party-stack/ontology-spec";

function encoder(type: TypeDef) {
    const ir = {
        types: [{ name: "Code", type }],
        objectTypes: [],
        actionTypes: [],
        functions: [],
        linkTypes: [],
    };
    expect(validate(ir)).toEqual({ kind: "ok" });
    return Schema.encodeSync(compileEffectSchemas(ir).namedSchemas.Code!);
}

it("keeps string choices, both length bounds and every regex together", () => {
    const options = ["A", "AB", "ABCD", "ABCDE", "Aa", "BC"];
    const type = convertFoundryValueTypeFieldType({ type: "string" }, [
        { type: "length", minimumLength: 2, maximumLength: 4 },
        { type: "regex", pattern: "[A-Z]+", partialMatch: false },
        { type: "enum", options },
        { type: "regex", pattern: "A", partialMatch: true },
    ]);
    expect(type.kind === "string" && stringOptions(type.value)).toEqual(options.map((value) => ({ value })));
    const encode = encoder(type);
    expect(encode("AB")).toBe("AB");
    expect(encode("ABCD")).toBe("ABCD");
    for (const invalid of ["A", "ABCDE", "Aa", "BC", "AC"])
        expect(() => encode(invalid)).toThrow(Schema.SchemaError);
});

it("groups alternatives for full matching and accepts substrings for partial matching", () => {
    const match = (partialMatch: boolean) =>
        encoder(
            convertFoundryValueTypeFieldType({ type: "string" }, [
                { type: "regex", pattern: "red|blue", partialMatch },
            ])
        );
    const full = match(false);
    const partial = match(true);
    expect(full("red")).toBe("red");
    expect(() => partial("yellow")).toThrow(Schema.SchemaError);
    for (const value of ["reddish", "sky blue"]) {
        expect(partial(value)).toBe(value);
        expect(() => full(value)).toThrow(Schema.SchemaError);
    }
});

it("checks an optional value only when present", () => {
    const encode = encoder(
        convertFoundryValueTypeFieldType({ type: "optional", wrappedType: { type: "integer" } }, [
            { type: "range", minimumValue: 1 },
        ])
    );
    expect(encode(undefined)).toBeUndefined();
    expect(encode(1)).toBe(1);
    expect(() => encode(0)).toThrow(Schema.SchemaError);
});

it("combines integer membership and inclusive bounds, including zero", () => {
    const type = convertFoundryValueTypeFieldType({ type: "integer" }, [
        { type: "enum", options: [-1, 0, 2, 3] },
        { type: "range", minimumValue: 0, maximumValue: 2 },
    ]);
    expect(allowedValues(type)).toEqual([-1, 0, 2, 3]);
    const encode = encoder(type);
    expect(encode(0)).toBe(0);
    expect(encode(2)).toBe(2);
    for (const invalid of [-1, 1, 3]) expect(() => encode(invalid)).toThrow(Schema.SchemaError);
});

it("preserves fractional bounds from separate numeric ranges", () => {
    for (const type of ["float", "double", "decimal"] as const) {
        const encode = encoder(
            convertFoundryValueTypeFieldType({ type }, [
                { type: "range", minimumValue: -0.25 },
                { type: "range", maximumValue: 0.5 },
            ])
        );
        expect(encode(-0.25)).toBe(-0.25);
        expect(encode(0.5)).toBe(0.5);
        expect(() => encode(-0.5)).toThrow(Schema.SchemaError);
        expect(() => encode(0.75)).toThrow(Schema.SchemaError);
    }
});

it("checks array size and every nested element constraint", () => {
    const encode = encoder(
        convertFoundryValueTypeFieldType({ type: "array", subType: { type: "string" } }, [
            {
                type: "array",
                minimumSize: 1,
                uniqueValues: false,
                valueConstraint: { type: "length", maximumLength: 2 },
            },
            {
                type: "array",
                maximumSize: 2,
                uniqueValues: false,
                valueConstraint: { type: "regex", pattern: "[A-Z]+", partialMatch: false },
            },
        ])
    );
    expect(encode(["A"])).toEqual(["A"]);
    expect(encode(["A", "BB"])).toEqual(["A", "BB"]);
    for (const invalid of [[], ["A", "B", "C"], ["A", "CCC"], ["A", "b"]])
        expect(() => encode(invalid)).toThrow(Schema.SchemaError);
});

it("skips unsupported constraints without discarding usable checks", () => {
    const encode = encoder(
        convertFoundryValueTypeFieldType({ type: "string" }, [
            { type: "regex", pattern: "(?=abc)", partialMatch: true },
            { type: "length", maximumLength: 2 },
        ])
    );
    expect(encode("ok")).toBe("ok");
    expect(() => encode("abc")).toThrow(Schema.SchemaError);
});
