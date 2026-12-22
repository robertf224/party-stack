import { Schema } from "effect";
import { Temporal } from "temporal-polyfill";
import { expect, expectTypeOf, test } from "vitest";
import { compileEffectSchemas } from "../codecs/compiler.js";
import { schema as s, recordExpression, compileRecord, inputPath, o, analyzeRecord } from "../index.js";
import irSchema from "../ir/schema.js";
import { certain, uncertain } from "../utils/uncertain.js";
import { castScalar } from "./conversions.js";
import { evaluateOperator, validateQueryDocument } from "./ir.js";
import {
    cast,
    formatDate,
    parseDate,
    formatTimestamp,
    parseTimestamp,
    queryBuilder,
    compileQuery,
    type QueryResult,
} from "./index.js";

const ir = s.ontology({
    objects: {
        Task: s.objectType(
            { id: s.string(), text: s.string(), amount: s.double(), due: s.optional(s.string()) },
            { primaryKey: "id" }
        ),
    },
});
const query = queryBuilder<typeof ir.Type>();
const time = { timeZone: "America/New_York", format: "MM/dd/yyyy HH:mm:ss.SSS" };
test("the same typed conversion nodes survive IR serialization, validation and projection", () => {
    const q = query.from({ t: "Task" }).select(({ t }) => ({
        n: cast(t.amount, "integer"),
        due: cast(t.due, "date"),
        formatted: formatDate(parseDate(t.text, "dd/MM/yyyy"), "yyyy-MM-dd"),
        when: formatTimestamp(parseTimestamp(t.text, time), time),
    }));
    expectTypeOf<QueryResult<typeof q>>().toEqualTypeOf<
        { n: number; due: Temporal.PlainDate | undefined; formatted: string; when: string }[]
    >();
    const { document } = compileQuery(q);
    const codec = Schema.fromJsonString(
        Schema.toCodecJson(compileEffectSchemas(irSchema).namedSchemas.QueryDocument!)
    );
    const decoded = Schema.decodeUnknownSync(codec)(Schema.encodeSync(codec)(document));
    expect(decoded).toEqual(document);
    expect(validateQueryDocument(ir, decoded as typeof document)).toEqual([]);
    // @ts-expect-error milliseconds since epoch need an explicit interpretation
    query.from({ t: "Task" }).select(({ t }) => ({ date: cast(t.amount, "date") }));
});
test("casts reject invalid text, overflows and lossy integral conversions", () => {
    expect(castScalar(null, "boolean")).toBeUndefined();
    expect(castScalar("true", "boolean")).toBe(true);
    expect(castScalar("false", "boolean")).toBe(false);
    expect(castScalar("-1.25e2", "double")).toBe(-125);
    expect(castScalar("1.1", "float")).toBe(Math.fround(1.1));
    const instant = castScalar("2024-03-01T00:01:02.123456789+02:00", "timestamp");
    expect(castScalar(instant, "string")).toBe("2024-02-29T22:01:02.123456789Z");
    expect(castScalar(castScalar("2024-02-29", "date"), "string")).toBe("2024-02-29");
    for (const [input, target] of [
        ["TRUE", "boolean"],
        ["01/02/2022", "date"],
        ["2023-02-29", "date"],
        ["2023-03-04T00:00:00", "timestamp"],
        ["0x10", "double"],
        ["1e99", "float"],
        ["NaN", "double"],
        [Infinity, "string"],
        [1.1, "integer"],
        ["", "integer"],
    ] as const)
        expect(() => castScalar(input, target)).toThrow(Error);
    expect(
        evaluateOperator(o.Expression.cast({ expression: inputPath("text"), target: "integer" }), [
            uncertain(),
        ])
    ).toEqual(uncertain());
});
test("formats reject bad calendar days, ambiguous or nonexistent local times, malformed patterns and wrong types", () => {
    const expression = inputPath("text");
    const parsed = o.Expression.parse({ expression, type: "timestamp", ...time });
    const convert = compileRecord(
        recordExpression({
            time: parsed,
            roundTrip: o.Expression.format({ expression: parsed, type: "timestamp", ...time }),
        })
    );
    const text = "02/29/2024 12:00:00.001";
    expect(convert({ text })).toEqual({
        time: Temporal.Instant.from("2024-02-29T17:00:00.001Z"),
        roundTrip: text,
    });
    for (const bad of [
        "02/29/2023 12:00:00.001",
        "11/03/2024 01:30:00.001",
        "03/10/2024 02:15:00.001",
        "11-03-2024 16:45:11.111",
    ])
        expect(() => convert({ text: bad })).toThrow(Error);
    const date = o.Expression.parse({ expression, type: "date", format: "dd/MM/yyyy" });
    expect(evaluateOperator(date, [certain("29/02/2024")])).toEqual(
        certain(Temporal.PlainDate.from("2024-02-29"))
    );
    for (const bad of [
        o.Expression.cast({ expression: inputPath("amount"), target: "date" }),
        o.Expression.parse({ expression, type: "timestamp", format: time.format }),
        o.Expression.parse({ expression, type: "date", format: "MM/MM/yyyy" }),
        o.Expression.parse({ expression, type: "date", format: "dd/MM/yyyy\n" }),
        o.Expression.format({ expression, type: "date", format: "dd/MM/yyyy" }),
    ])
        expect(
            analyzeRecord(ir, ir.objectTypes[0]!.properties, recordExpression({ bad })).issues.length
        ).toBeGreaterThan(0);
});
