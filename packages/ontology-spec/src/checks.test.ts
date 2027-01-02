import { Schema } from "effect";
import { expect, expectTypeOf, test } from "vitest";
import * as s from "./author.js";
import { compileEffectSchemas } from "./codecs/compiler.js";
import { OntologyIRSchema, TypeDefSchema } from "./codecs/ir.js";
import { gte, matches, length, lt } from "./expression.js";
import { generateTypes } from "./generate/types.js";
import { stringOptions, Type, Expression, validate } from "./ir/index.js";

test("typed predicates survive serialization and distinguish suggestions from membership", () => {
    const priority = s.oneOf([0, 2, 5]);
    expectTypeOf<typeof priority.Type>().toEqualTypeOf<0 | 2 | 5>();
    const tag = s.oneOf(["A", "B"], { labels: { A: "First" } });
    const range = s.struct(
        { start: s.integer(), end: s.integer() },
        { checks: [{ test: (v) => lt(v.start, v.end), message: "Check the end." }] }
    );
    const code = s.string({
        checks: [{ test: (v) => matches(v, "^[a-z]+$") }, { test: (v) => gte(length(v), 3) }],
    });
    const definition = s.ontology({
        objectTypes: {},
        types: { Priority: priority, Code: code, Range: range, Tag: tag },
    });
    const copy = JSON.parse(JSON.stringify(definition)) as typeof definition;
    const codecs = compileEffectSchemas(copy).namedSchemas;
    expect(generateTypes(copy)).toContain("0 | 2 | 5");
    expect(stringOptions(Type.string({ suggestions: [{ value: "open" }] }).value)).toBeUndefined();
    expect(tag.ir.kind === "string" && stringOptions(tag.ir.value)).toEqual([
        { value: "A", label: "First" },
        { value: "B", label: "B" },
    ]);
    expect(Schema.is(codecs.Priority!)(5)).toBe(true);
    expect(Schema.is(codecs.Priority!)(1)).toBe(false);
    const valid = Schema.is(codecs.Code!);
    expect(["ab", "abc", "abc1", "0xy", "green"].map(valid)).toEqual([false, true, false, false, true]);
    const window = Schema.is(codecs.Range!);
    for (let start = -5; start < 6; start++)
        for (let end = -5; end < 6; end++) expect(window({ start, end })).toBe(start < end);
});
test("a check cannot depend on time, undeclared inputs or a non-boolean result", () => {
    const value = Expression.inputReference("value");
    for (const expression of [
        value,
        Expression.eq({ left: Expression.now(), right: Expression.now() }),
        Expression.eq({ left: Expression.inputReference("hidden"), right: value }),
        Expression.matches({ left: value, right: Expression.literal({ value: "[" }) }),
    ]) {
        expect(
            validate({
                types: [{ name: "Test", type: Type.string({ checks: [{ test: expression }] }) }],
                actionTypes: [],
                objectTypes: [],
                functions: [],
                linkTypes: [],
            })
        ).toMatchObject({
            kind: "err",
            value: [expect.objectContaining({ path: ["types", 0, "type", "checks", 0, "test"] })],
        });
    }
});

test("strict wire loading and compilation reject retired string constraints", () => {
    const type = { kind: "string" as const, value: { constraint: { kind: "regex", value: { regex: "x" } } } };
    const legacy = {
        types: [{ name: "Code", type }],
        actionTypes: [],
        objectTypes: [],
        linkTypes: [],
        functions: [],
    };
    expect(() => Schema.decodeUnknownSync(OntologyIRSchema, { onExcessProperty: "error" })(legacy)).toThrow();
    expect(() => Schema.decodeUnknownSync(TypeDefSchema, { onExcessProperty: "error" })(type)).toThrow();
    const definition = JSON.parse(JSON.stringify(legacy)) as import("./ir/index.js").OntologyIR;
    expect(validate(definition).kind).toBe("err");
    expect(() => compileEffectSchemas(definition)).toThrow(/constraint/);
});
