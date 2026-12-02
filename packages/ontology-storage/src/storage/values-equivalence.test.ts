import { it } from "@effect/vitest";
import { Arbitrary, Effect, Schema } from "effect";
import { Temporal } from "temporal-polyfill";
import { describe, expect } from "vitest";
import { decodeValue, encodeValue, instantText, parseInstant, parsePlainDate } from "./values.js";

// Frozen version-2 reference: retain the pre-optimization Schema encoder
// independently of production encodeValue so format changes cannot agree by accident.
type EncodedValue =
    | null
    | boolean
    | string
    | number
    | { readonly tag: "undefined" }
    | { readonly tag: "bigint" | "instant" | "plainDate"; readonly value: string }
    | { readonly tag: "date"; readonly value: number }
    | { readonly tag: "array" | "set"; readonly value: readonly EncodedValue[] }
    | { readonly tag: "object"; readonly value: readonly (readonly [string, EncodedValue])[] }
    | { readonly tag: "map"; readonly value: readonly (readonly [EncodedValue, EncodedValue])[] };

const EncodedValueSchema: Schema.Codec<EncodedValue> = Schema.suspend(() =>
    Schema.Union([
        Schema.Null,
        Schema.Boolean,
        Schema.String,
        Schema.Finite,
        Schema.Struct({ tag: Schema.Literal("undefined") }),
        Schema.Struct({ tag: Schema.Literal("bigint"), value: Schema.String.check(Schema.isStringBigInt()) }),
        Schema.Struct({ tag: Schema.Literals(["instant", "plainDate"]), value: Schema.String }),
        Schema.Struct({ tag: Schema.Literal("date"), value: Schema.Finite }),
        Schema.Struct({ tag: Schema.Literals(["array", "set"]), value: Schema.Array(EncodedValueSchema) }),
        Schema.Struct({
            tag: Schema.Literal("object"),
            value: Schema.Array(Schema.Tuple([Schema.String, EncodedValueSchema])),
        }),
        Schema.Struct({
            tag: Schema.Literal("map"),
            value: Schema.Array(Schema.Tuple([EncodedValueSchema, EncodedValueSchema])),
        }),
    ])
);
// Every container is wrapped, so application objects/arrays cannot collide with type tags.
// Version 2 replaces the unreleased reference-graph prototype; it does not decode that format.
const Storage = Schema.fromJsonString(
    Schema.Struct({ version: Schema.Literal(2), value: EncodedValueSchema })
);
const encodeStorage = Schema.encodeSync(Storage);
const decodeStorage = Schema.decodeUnknownSync(Storage);

/** JSON-shaped values with a small, explicit set of additional database value types. */
function encodeReference(value: unknown): string {
    const ancestors = new WeakSet<object>();
    const encode = (value: unknown): EncodedValue => {
        if (value === null || typeof value === "string" || typeof value === "boolean") return value;
        if (typeof value === "number") {
            if (!Number.isFinite(value)) throw new Error("Only finite numbers can be persisted.");
            return value;
        }
        if (value === undefined) return { tag: "undefined" };
        if (typeof value === "bigint") return { tag: "bigint", value: String(value) };
        if (typeof value !== "object") throw new Error(`Cannot persist ${typeof value}`);
        if (value instanceof Date) {
            if (!Number.isFinite(value.getTime())) throw new Error("Invalid dates cannot be persisted.");
            return { tag: "date", value: value.getTime() };
        }
        const temporal = Reflect.get(value, Symbol.toStringTag) as unknown;
        if (temporal === "Temporal.Instant" || temporal === "Temporal.PlainDate")
            return {
                tag: temporal === "Temporal.Instant" ? "instant" : "plainDate",
                value: String(value as { toString(): string }),
            };
        if (typeof temporal === "string" && temporal.startsWith("Temporal."))
            throw new Error(`Unsupported Temporal type: ${temporal}`);
        if (ancestors.has(value)) throw new Error("Cyclic values are not supported.");
        ancestors.add(value);
        try {
            if (Array.isArray(value)) return { tag: "array", value: Array.from(value, encode) };
            if (value instanceof Map)
                return { tag: "map", value: [...value].map(([key, item]) => [encode(key), encode(item)]) };
            if (value instanceof Set) return { tag: "set", value: [...value].map(encode) };
            const prototype: unknown = Object.getPrototypeOf(value);
            if (prototype !== Object.prototype && prototype !== null)
                throw new Error("Custom classes and binary values require an explicit codec.");
            if (
                Object.getOwnPropertySymbols(value).some((symbol) =>
                    Object.prototype.propertyIsEnumerable.call(value, symbol)
                )
            )
                throw new Error("Enumerable symbol keys are not supported.");
            return {
                tag: "object",
                value: Object.keys(value)
                    .sort()
                    .map((key) => [key, encode(Reflect.get(value, key))]),
            };
        } finally {
            ancestors.delete(value);
        }
    };
    return encodeStorage({ version: 2, value: encode(value) });
}

function decodeReference(encoded: string): unknown {
    const stored = decodeStorage(encoded);
    const decode = (value: EncodedValue): unknown => {
        if (value === null || typeof value !== "object") return value;
        switch (value.tag) {
            case "undefined":
                return undefined;
            case "bigint":
                return BigInt(value.value);
            case "instant":
                return Temporal.Instant.from(value.value);
            case "plainDate":
                return Temporal.PlainDate.from(value.value);
            case "date": {
                const date = new Date(value.value);
                if (!Number.isFinite(date.getTime())) throw new Error("Invalid persisted date.");
                return date;
            }
            case "array":
                return value.value.map(decode);
            case "set":
                return new Set(value.value.map(decode));
            case "map":
                return new Map(value.value.map(([key, item]) => [decode(key), decode(item)]));
            case "object":
                return Object.fromEntries(value.value.map(([key, item]) => [key, decode(item)]));
        }
    };
    return decode(stored.value);
}

const inputs = Arbitrary.schema(
    Schema.Struct({
        json: Schema.Json,
        entries: Schema.Array(Schema.Tuple([Schema.String, Schema.Json])),
        integer: Schema.BigInt,
        timestamp: Schema.Int.check(
            Schema.isBetween({ minimum: -1_000_000_000_000, maximum: 1_000_000_000_000 })
        ),
        flag: Schema.Boolean,
    })
);

describe("version-2 storage encoder equivalence", () => {
    // @effect/vitest preserves the shrunk counterexample and replay token on
    // failure. Set arbitrary.replay to that token when reproducing a failure.
    it.effect.prop(
        "matches the independent schema encoder byte for byte for rich nested values",
        [inputs],
        ([input]) =>
            Effect.sync(() => {
                const shared = { payload: input.json, missing: undefined };
                const instant = Temporal.Instant.fromEpochNanoseconds(BigInt(input.timestamp));
                const value = {
                    nested: [input.json, shared, shared, undefined, input.flag],
                    integer: input.integer,
                    date: new Date(input.timestamp),
                    instant,
                    day: Temporal.PlainDate.from("2026-11-08"),
                    object: Object.fromEntries([
                        ...input.entries,
                        ["__proto__", { safe: true }],
                        ["tag", "undefined"],
                        ["value", input.json],
                    ]),
                    map: new Map<unknown, unknown>([
                        [input.integer, new Set<unknown>([input.json, undefined, input.integer, instant])],
                        [shared, new Map(input.entries)],
                    ]),
                    sparse: Array(3),
                };
                const expected = encodeReference(value);
                const actual = encodeValue(value);
                expect(actual).toBe(expected);
                expect(decodeValue(actual)).toEqual(decodeReference(expected));
            }),
        { arbitrary: { runs: 2000, size: 10, seed: "storage-encoder-v2-rich" }, timeout: 30_000 }
    );

    it.effect.prop(
        "preserves generated JSON values without changing the wire format",
        [Schema.Json],
        ([value]) =>
            Effect.sync(() => {
                const encoded = encodeValue(value);
                expect(encoded).toBe(encodeReference(value));
                expect(decodeValue(encoded)).toEqual(decodeReference(encoded));
            }),
        { arbitrary: { runs: 2000, size: 12, seed: "storage-encoder-v2-json" }, timeout: 30_000 }
    );

    it.effect.prop(
        "still rejects malformed persisted envelopes through the schema decoder",
        [Schema.Json],
        ([value]) =>
            Effect.sync(() => {
                for (const stored of [
                    { version: 1, value },
                    { version: 2, value: { tag: "unknown", value } },
                    { version: 2, value: { tag: "object", value: [["missing-value"]] } },
                    { version: 2, value: { tag: "map", value: [[value]] } },
                    { version: 2, value: { tag: "bigint", value: "invalid" } },
                    { version: 2, value: { tag: "date", value: 1e100 } },
                    { version: 2, value: { tag: "instant", value: "invalid" } },
                    { version: 2, value: { tag: "plainDate", value: "invalid" } },
                ]) {
                    const encoded = JSON.stringify(stored);
                    expect(() => decodeReference(encoded)).toThrow();
                    expect(() => decodeValue(encoded)).toThrow();
                }
            }),
        { arbitrary: { runs: 200, size: 6, seed: "storage-encoder-v2-invalid" } }
    );

    const cases: readonly [string, () => unknown][] = [
        ["negative zero", () => -0],
        ["null-prototype object", () => Object.assign(Object.create(null), { a: undefined, b: 1 })],
        [
            "non-enumerable symbol",
            () => Object.defineProperty({ a: 1 }, Symbol("hidden"), { value: () => 0 }),
        ],
        ["enumerable symbol", () => ({ [Symbol("invalid")]: 1 })],
        ["infinite number", () => Infinity],
        ["negative infinite number", () => -Infinity],
        ["NaN", () => NaN],
        ["invalid date", () => new Date(NaN)],
        ["binary buffer", () => new ArrayBuffer(4)],
        ["binary array", () => new Uint8Array([1])],
        ["custom class", () => new (class Value {})()],
        ["function", () => () => {}],
        ["symbol", () => Symbol("invalid")],
        ["unsupported temporal", () => Temporal.Duration.from("P1D")],
        [
            "Temporal lookalike",
            () => ({
                [Symbol.toStringTag]: "Temporal.Instant",
                toString: () => "invalid",
            }),
        ],
        [
            "cyclic object",
            () => {
                const value: Record<string, unknown> = {};
                value.self = value;
                return value;
            },
        ],
        [
            "cyclic array",
            () => {
                const value: unknown[] = [];
                value.push(value);
                return value;
            },
        ],
        [
            "cyclic map",
            () => {
                const value = new Map();
                value.set("self", value);
                return value;
            },
        ],
        [
            "cyclic set",
            () => {
                const value = new Set();
                value.add(value);
                return value;
            },
        ],
        [
            "date changing to infinity",
            () => {
                let calls = 0;
                return new (class extends Date {
                    override getTime() {
                        return ++calls === 1 ? 1 : Infinity;
                    }
                })();
            },
        ],
        [
            "date changing between valid times",
            () => {
                let calls = 0;
                return new (class extends Date {
                    override getTime() {
                        return ++calls;
                    }
                })();
            },
        ],
    ];
    it.effect.each(cases)("preserves acceptance and exact bytes for %s", ([, create]) =>
        Effect.sync(() => {
            let expected: string;
            try {
                expected = encodeReference(create());
            } catch {
                expect(() => encodeValue(create())).toThrow();
                return;
            }
            const actual = encodeValue(create());
            expect(actual).toBe(expected);
            let expectedDecoded: unknown;
            try {
                expectedDecoded = decodeReference(expected);
            } catch {
                expect(() => decodeValue(actual)).toThrow();
                return;
            }
            expect(decodeValue(actual)).toEqual(expectedDecoded);
        })
    );
});

// The value codec parses and formats timestamps and dates without Temporal where it can prove
// the same answer. These hold it to Temporal's own behaviour for every input.
describe("Temporal fast paths agree with Temporal", () => {
    // Temporal's whole instant range, in nanoseconds: ±10^8 days around the epoch.
    const limit = 8_640_000_000_000_000_000_000n;
    const instants = Schema.Struct({
        // Positions across the range, and offsets that choose the precision of the text.
        millis: Schema.Int.check(Schema.isBetween({ minimum: -8.64e15, maximum: 8.64e15 })),
        nanos: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 999_999 })),
        precision: Schema.Literals(["second", "tenth", "millisecond", "nanosecond"]),
        // Near the years where `Date` and Temporal change how they write a year.
        near: Schema.Literals(["any", "year 0", "year 100", "year 10000", "epoch"]),
        offset: Schema.Int.check(Schema.isBetween({ minimum: -90_000_000, maximum: 90_000_000 })),
    });
    const anchors = {
        "year 0": Date.UTC(0, 0, 1) - 1900 * 365.2425 * 86_400_000,
        "year 100": -59_011_459_200_000,
        "year 10000": 253_402_300_800_000,
        epoch: 0,
    };
    const instantOf = (input: typeof instants.Type) => {
        let millis = input.near === "any" ? input.millis : Math.round(anchors[input.near]) + input.offset;
        if (input.precision === "second") millis -= ((millis % 1000) + 1000) % 1000;
        if (input.precision === "tenth") millis -= ((millis % 100) + 100) % 100;
        const nanos =
            BigInt(millis) * 1_000_000n + (input.precision === "nanosecond" ? BigInt(input.nanos) : 0n);
        return Temporal.Instant.fromEpochNanoseconds(nanos > limit ? limit : nanos < -limit ? -limit : nanos);
    };
    const outcome = <A>(compute: () => A, show: (value: A) => string) => {
        try {
            return show(compute());
        } catch (error) {
            return `throws ${(error as Error).name}`;
        }
    };
    const instantOutcome = (parse: (text: string) => Temporal.Instant, text: string) =>
        outcome(
            () => parse(text),
            (instant) => String(instant.epochNanoseconds)
        );
    const dateOutcome = (parse: (text: string) => Temporal.PlainDate, text: string) =>
        outcome(
            () => parse(text),
            (date) => `${date.year}/${date.month}/${date.day}/${date.calendarId}`
        );

    it.effect.prop(
        "an instant is written exactly as Temporal writes it, and read back to the same instant",
        [instants],
        ([input]) =>
            Effect.sync(() => {
                const instant = instantOf(input);
                const text = String(instant);
                expect(instantText(instant)).toBe(text);
                expect(parseInstant(text).epochNanoseconds).toBe(instant.epochNanoseconds);
                expect(encodeValue({ at: instant })).toBe(encodeReference({ at: instant }));
            }),
        { arbitrary: { runs: 5000, size: 20, seed: "storage-temporal-instant-v1" }, timeout: 30_000 }
    );

    // Valid text with one character replaced, removed or added: mostly invalid, sometimes another
    // valid instant or date. Either way the fast path must do what Temporal does.
    const edits = Schema.Struct({
        at: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 40 })),
        edit: Schema.Literals(["replace", "remove", "insert"]),
        character: Schema.Literals([..."0123456789-+:.TZtz, []u=/ \u0000١"]),
    });
    const edited = (text: string, input: typeof edits.Type) => {
        const at = input.at % (text.length + 1);
        return input.edit === "insert"
            ? text.slice(0, at) + input.character + text.slice(at)
            : text.slice(0, at) + (input.edit === "replace" ? input.character : "") + text.slice(at + 1);
    };
    it.effect.prop(
        "text one edit away from an instant or a date parses, or fails, as Temporal decides",
        [instants, edits, edits],
        ([input, first, second]) =>
            Effect.sync(() => {
                const instant = instantOf(input);
                for (const text of [
                    edited(String(instant), first),
                    edited(edited(String(instant), first), second),
                ])
                    expect(instantOutcome(parseInstant, text)).toBe(
                        instantOutcome((value) => Temporal.Instant.from(value), text)
                    );
                const date = instant.toZonedDateTimeISO("UTC").toPlainDate();
                for (const text of [
                    String(date),
                    edited(String(date), first),
                    edited(edited(String(date), first), second),
                ])
                    expect(dateOutcome(parsePlainDate, text)).toBe(
                        dateOutcome((value) => Temporal.PlainDate.from(value), text)
                    );
            }),
        { arbitrary: { runs: 5000, size: 20, seed: "storage-temporal-edits-v1" }, timeout: 30_000 }
    );

    it.effect.prop(
        "arbitrary text parses, or fails, as Temporal decides",
        [Schema.String],
        ([text]) =>
            Effect.sync(() => {
                expect(instantOutcome(parseInstant, text)).toBe(
                    instantOutcome((value) => Temporal.Instant.from(value), text)
                );
                expect(dateOutcome(parsePlainDate, text)).toBe(
                    dateOutcome((value) => Temporal.PlainDate.from(value), text)
                );
            }),
        { arbitrary: { runs: 2000, size: 30, seed: "storage-temporal-text-v1" }, timeout: 30_000 }
    );

    it("handles the shapes the fast paths single out, and the ones they must leave to Temporal", () => {
        for (const text of [
            "2026-01-01T00:00:00Z",
            "2026-01-01T00:00:00.123Z",
            "2026-01-01T00:00:00.5Z",
            "2026-01-01T00:00:00.120Z",
            "2026-01-01T00:00:00.123456789Z",
            "1969-12-31T23:59:59.999Z",
            "0000-01-01T00:00:00Z",
            "0099-12-31T23:59:59Z",
            "9999-12-31T23:59:59.999Z",
            "+010000-01-01T00:00:00Z",
            "-000001-12-31T23:59:59Z",
            "2026-02-30T00:00:00Z",
            "2026-01-01T24:00:00Z",
            "2026-01-01T23:59:60Z",
            "2026-01-01T00:00:00+00:00",
            "2026-01-01t00:00:00z",
            "2026-01-01 00:00:00Z",
            "20260101T000000Z",
        ])
            expect(instantOutcome(parseInstant, text)).toBe(
                instantOutcome((value) => Temporal.Instant.from(value), text)
            );
        for (const text of [
            "2026-01-01",
            "2024-02-29",
            "2026-02-29",
            "2026-13-01",
            "2026-00-10",
            "0000-01-01",
            "9999-12-31",
            "+010000-01-01",
            "20260101",
            "2026-01-01[u-ca=iso8601]",
            "2026-01-01T00:00:00Z",
        ])
            expect(dateOutcome(parsePlainDate, text)).toBe(
                dateOutcome((value) => Temporal.PlainDate.from(value), text)
            );
        for (const nanos of [0n, 1n, -1n, 999_999n, 1_000_000n, -1_000_000n, 500_000_000n, limit, -limit]) {
            const instant = Temporal.Instant.fromEpochNanoseconds(nanos);
            expect(instantText(instant)).toBe(String(instant));
        }
    });
});
