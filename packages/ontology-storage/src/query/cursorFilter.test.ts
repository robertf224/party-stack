import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";
import { field } from "../model.js";
import { throughCursor } from "./cursorFilter.js";
import { afterCursor, applyQuery, cursorOf, matches } from "./evaluate.js";
import type { Order, Row } from "../model.js";

// The filter is checked against the comparison that defines a query's order: a row matches
// exactly when it does not sort after the cursor.

const Value = Schema.Struct({
    id: Schema.Literals(["a", "b", "c", "d", "e", "f"]),
    rank: Schema.UndefinedOr(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 }))),
    title: Schema.UndefinedOr(Schema.Literals(["", "A", "a", "b"])),
});
const Term = Schema.Struct({
    name: Schema.Literals(["rank", "title", "id"]),
    direction: Schema.UndefinedOr(Schema.Literals(["asc", "desc"])),
    nulls: Schema.UndefinedOr(Schema.Literals(["first", "last"])),
});
const Scenario = Schema.Struct({
    rows: Schema.Array(Value).check(Schema.isMaxLength(8)),
    terms: Schema.Array(Term).check(Schema.isMaxLength(3)),
    // The cursor is a row of its own, which need not be among the rows.
    at: Value,
});
const orders = (terms: (typeof Scenario.Type)["terms"]): Order[] =>
    terms.map((term) => ({
        field: field(term.name),
        ...(term.direction ? { direction: term.direction } : {}),
        ...(term.nulls ? { nulls: term.nulls } : {}),
    }));
const row = (value: typeof Value.Type): Row<typeof Value.Type> => ({ key: value.id, value });

it.effect.prop(
    "a row matches the filter exactly when it sorts at or before the cursor",
    [Scenario],
    ([{ rows, terms, at }]) =>
        Effect.sync(() => {
            const orderBy = orders(terms);
            const cursor = cursorOf(row(at), { orderBy });
            const filter = throughCursor(orderBy, cursor, field("id"));
            for (const value of [...rows, at])
                expect([value, matches(value, filter)]).toEqual([
                    value,
                    !afterCursor(row(value), { orderBy, after: cursor }),
                ]);
        }),
    { arbitrary: { runs: 2000 } }
);

it.effect.prop(
    "the rows through a window's last row are that window",
    [Scenario, Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 6 }))],
    ([{ rows, terms }, limit]) =>
        Effect.sync(() => {
            const orderBy = orders(terms);
            const distinct = [...new Map(rows.map((value) => [value.id, value])).values()].map(row);
            const window = applyQuery(distinct, { orderBy, limit });
            if (!window.length) return;
            const filter = throughCursor(orderBy, cursorOf(window.at(-1)!, { orderBy }), field("id"));
            expect(
                distinct
                    .filter((entry) => matches(entry.value, filter))
                    .map((entry) => entry.key)
                    .sort()
            ).toEqual(window.map((entry) => entry.key).sort());
        }),
    { arbitrary: { runs: 1000 } }
);
