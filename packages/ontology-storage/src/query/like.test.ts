import { it } from "@effect/vitest";
import { escapeLike, likePrefix } from "@party-stack/ontology-spec/query/ir";
import { Arbitrary, Effect, Schema } from "effect";
import { expect, test } from "vitest";
import { matchLike } from "./evaluate.js";

// Text made mostly of pattern syntax, so escapes meet wildcards and each other.
const Chars = Schema.Array(Schema.Literals(["a", "B", "%", "_", "\\"]));
const texts = Arbitrary.schema(Schema.Struct({ text: Chars, other: Chars }));

test("a backslash makes the next pattern character literal", () => {
    for (const [value, pattern, expected] of [
        ["50%", "50\\%", true],
        ["500", "50\\%", false],
        ["50% off", "50\\%%", true],
        ["a_b", "a\\_b", true],
        ["axb", "a\\_b", false],
        ["a\\b", "a\\\\b", true],
        ["a\\", "a\\", true],
        ["ab", "a\\b", true],
    ] as const)
        expect(matchLike(value, pattern, false), `${value} LIKE ${pattern}`).toBe(expected);
    expect(likePrefix("50\\%%")).toEqual({ prefix: "50%", rest: "any" });
    expect(likePrefix("a\\_b")).toEqual({ prefix: "a_b", rest: "none" });
    expect(likePrefix("a%b")).toEqual({ prefix: "a", rest: "other" });
    expect(likePrefix("%a")).toEqual({ prefix: "", rest: "other" });
});

it.effect.prop(
    "an escaped text matches only itself, and with % only what starts with it",
    [texts],
    ([{ text, other }]) =>
        Effect.sync(() => {
            const a = text.join("");
            const b = other.join("");
            expect(matchLike(b, escapeLike(a), false)).toBe(a === b);
            expect(matchLike(b, `${escapeLike(a)}%`, false)).toBe(b.startsWith(a));
            expect(matchLike(b, `%${escapeLike(a)}%`, false)).toBe(b.includes(a));
            expect(likePrefix(escapeLike(a))).toEqual({ prefix: a, rest: "none" });
            expect(likePrefix(`${escapeLike(a)}%`)).toEqual({ prefix: a, rest: "any" });
        })
);
