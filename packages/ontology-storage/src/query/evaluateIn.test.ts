import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { Temporal } from "temporal-polyfill";
import { expect, test } from "vitest";
import { and, or, not, eq, inArray, type Scalar } from "../model.js";
import { applyQuery, compareScalar, matches } from "./evaluate.js";
import { inValues } from "./filter.js";

const scalar = Schema.Union([
    Schema.String,
    Schema.Finite,
    Schema.Boolean,
    Schema.BigInt,
    Schema.Undefined,
    Schema.Null,
]);
const field = { _tag: "Field", path: ["nested", "value"] } as const;

it.live.prop(
    "IN agrees with independent scalar-comparison membership for fields and literals",
    [scalar, Schema.Array(scalar)],
    ([left, values]) =>
        Effect.sync(() => {
            const expected = values.some((candidate) => compareScalar(left, candidate) === 0);
            expect(matches({ nested: { value: left } }, inArray(field, values as Scalar[]))).toBe(expected);
            expect(matches({}, inArray(left as Scalar, values as Scalar[]))).toBe(expected);
        }),
    { arbitrary: { runs: 1000 } }
);

test("IN preserves scalar-family distinctions, rich-value equality, and invalid-value short circuits", () => {
    const values = [
        undefined,
        null,
        false,
        true,
        -0,
        1,
        2n,
        "",
        "1",
        "😀",
        new Date("2026-11-09T00:00:00Z"),
        Temporal.Instant.from("2026-11-09T00:00:00Z"),
        Temporal.PlainDate.from("2026-11-09"),
    ];
    for (const left of values)
        for (const candidates of [[], [left], values.slice(1), [...values].reverse()]) {
            const expected = candidates.some((candidate) => compareScalar(left, candidate) === 0);
            expect(matches({ nested: { value: left } }, inArray(field, candidates as Scalar[]))).toBe(
                expected
            );
            expect(matches({}, inArray(left as Scalar, candidates as Scalar[]))).toBe(expected);
        }
    expect(
        matches({}, inArray(new Date("2026-11-09T00:00:00Z"), [new Date("2026-11-09T00:00:00Z")] as Scalar[]))
    ).toBe(true);
    expect(
        matches(
            {},
            inArray(Temporal.Instant.from("2026-11-09T00:00:00Z"), [
                Temporal.Instant.from("2026-11-09T00:00:00Z"),
            ] as Scalar[])
        )
    ).toBe(true);
    expect(matches({}, inArray("ok", ["ok", new Date(NaN)] as Scalar[]))).toBe(true);
    expect(() => matches({}, inArray("ok", [new Date(NaN), "ok"] as Scalar[]))).toThrow();
    expect(matches({}, inArray(new Date(NaN), [] as Scalar[]))).toBe(false);
    expect(() => matches({}, inArray(new Date(NaN), [0] as Scalar[]))).toThrow();
});

test("IN resolves a nested field once per row and does not read it for an empty set", () => {
    let reads = 0;
    const row = {
        get nested() {
            reads++;
            return { value: "match" };
        },
    };
    expect(matches(row, inArray(field, [] as Scalar[]))).toBe(false);
    expect(reads).toBe(0);
    expect(matches(row, inArray(field, ["one", "two", "match"] as Scalar[]))).toBe(true);
    expect(reads).toBe(1);
    expect(matches(row, inArray(field, ["one", "two", "three"] as Scalar[]))).toBe(false);
    expect(reads).toBe(2);
});

test("a batch rechecks a long ID list once per evaluation, without carrying a stale index to the next read", () => {
    const ids = Array.from({ length: 512 }, (_, i) => "id-" + i);
    const where = inArray(field, [...ids, -0, 1, 1]);
    if (where.kind !== "in") throw new Error("Expected an IN filter.");
    // Count passes over the literal list without depending on wall time.
    let visits = 0;
    let first = ids[0]!;
    Object.defineProperty(inValues(where), 0, {
        get: () => {
            visits++;
            return first;
        },
    });
    const rows = [...ids, 0, "0", "1", 1, undefined, null, "replacement"].map((value, key) => ({
        key,
        value: { nested: { value } },
    }));
    const keys = () => applyQuery(rows, { where }).map((row) => row.key);
    expect(keys()).toEqual([...ids.keys(), 512, 515]);
    expect(visits).toBeLessThan(16);
    visits = 0;
    const nested = and(eq(0, 0), or(eq(0, 1), not(not(where))));
    expect(applyQuery(rows, { where: nested }).map((r) => r.key)).toEqual([...ids.keys(), 512, 515]);
    expect(visits).toBeLessThan(16);
    first = "replacement";
    expect(keys()).toEqual([...ids.keys()].slice(1).concat(512, 515, 518));
    expect(() => applyQuery([...rows, { key: 519, value: { nested: { value: NaN } } }], { where })).toThrow();
});

test("a hole in a list of IDs does not match a missing field", () => {
    const where = inArray(
        field,
        Array.from({ length: 32 }, (_, i) => i)
    );
    if (where.kind !== "in") throw new Error("Expected an IN filter.");
    Reflect.deleteProperty(inValues(where), "1");
    const rows = [0, 1, undefined].map((value, key) => ({ key, value: { nested: { value } } }));
    expect(applyQuery(rows, { where })).toEqual([rows[0]]);
});

test("batch membership compares dates by value even in long lists", () => {
    const dates = Array.from({ length: 100 }, (_, i) => new Date(i));
    const rows = [5, 120].map((key) => ({ key, value: { nested: { value: new Date(key) } } }));
    expect(applyQuery(rows, { where: inArray(field, dates) })).toEqual([rows[0]]);
});
