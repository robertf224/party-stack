import { assert, describe, it } from "@effect/vitest";
import { DateTime, Effect, Schema } from "effect";
import { positions } from "./mainline.js";

const utc = DateTime.zoneMakeNamedUnsafe("UTC");
const at = (iso: string) => DateTime.makeUnsafe(iso);

// Commit times within a few days, so that dates repeat and roll over.
const Times = Schema.Array(
    Schema.Int.check(Schema.isBetween({ minimum: 1_796_000_000_000, maximum: 1_796_400_000_000 }))
).check(Schema.isMaxLength(40));

describe("positions", () => {
    it("numbers commits within each date", () => {
        assert.deepStrictEqual(
            positions(
                [at("2026-12-06T01:00:00Z"), at("2026-12-06T20:00:00Z"), at("2026-12-07T00:30:00Z")],
                utc
            ),
            [
                { date: 20261206, index: 0 },
                { date: 20261206, index: 1 },
                { date: 20261207, index: 0 },
            ]
        );
    });

    it("dates commits in the given time zone", () => {
        const newYork = DateTime.zoneMakeNamedUnsafe("America/New_York");
        assert.deepStrictEqual(positions([at("2026-12-07T02:00:00Z")], newYork), [
            { date: 20261206, index: 0 },
        ]);
    });

    it("never moves backwards when a commit's time is older than its parent's", () => {
        assert.deepStrictEqual(positions([at("2026-12-07T10:00:00Z"), at("2026-12-05T10:00:00Z")], utc), [
            { date: 20261207, index: 0 },
            { date: 20261207, index: 1 },
        ]);
    });

    it.effect.prop("strictly increases along the chain for any commit times", [Times], ([millis]) =>
        Effect.sync(() => {
            const result = positions(
                millis.map((ms) => DateTime.makeUnsafe(ms)),
                utc
            );
            assert.strictEqual(result.length, millis.length);
            for (let index = 1; index < result.length; index++) {
                const previous = result[index - 1]!;
                const current = result[index]!;
                assert.isTrue(
                    current.date > previous.date ||
                        (current.date === previous.date && current.index === previous.index + 1),
                    JSON.stringify({ previous, current })
                );
            }
        })
    );

    it.effect.prop("uses each commit's own date when times never go backwards", [Times], ([millis]) =>
        Effect.sync(() => {
            const sorted = [...millis].sort((a, b) => a - b);
            const result = positions(
                sorted.map((ms) => DateTime.makeUnsafe(ms)),
                utc
            );
            sorted.forEach((ms, index) => {
                const date = DateTime.formatIsoDateUtc(DateTime.makeUnsafe(ms)).replaceAll("-", "");
                assert.strictEqual(result[index]!.date, Number(date));
            });
        })
    );
});
