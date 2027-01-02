import * as q from "@party-stack/ontology-spec/query/ir";
import { Temporal } from "temporal-polyfill";
import { expect, test } from "vite-plus/test";
import { groupChanges } from "./groupChanges.js";
import type { Key, Row } from "../model.js";

type Input = Row<Record<string, unknown>>;
const index = (rows: Input[]) => new Map(rows.map((row) => [row.key, row]));
const initial = (rows: Input[]) => new Map(rows.map((row) => [row.key, undefined]));
const score = q.field("row", "score");
const team = q.field("row", "team");

test("moving one row reads two contributions and emits only the old and new groups", () => {
    const update = groupChanges({
        accuracy: "exact",
        keys: [{ name: "team", expression: team }],
        measures: [{ name: "total", expression: q.sum(score) }],
    });
    let reads = 0;
    const make = (key: Key, team: number): Input => ({
        key,
        value: {
            team,
            get score() {
                reads++;
                return 1;
            },
        },
    });
    const all = Array.from({ length: 10_000 }, (_, n) => make(n, n % 1_000));
    const current = index(all);
    expect(update(initial(all), current).rows).toHaveLength(1_000);
    const before = index([all[0]!]);
    current.set(0, make(0, 1));
    reads = 0;
    const delta = update(before, current);
    expect(reads).toBe(2);
    expect(delta.rows.map(({ value }) => value)).toEqual([
        { keys: { team: 0 }, measures: { total: 9 } },
        { keys: { team: 1 }, measures: { total: 11 } },
    ]);
    expect(update(new Map(), current)).toEqual({ rows: [], removed: [] });
});

test("a distinct count tracks multiplicity independently of the ordered reductions", () => {
    const update = groupChanges({
        accuracy: "exact",
        keys: [],
        measures: [
            { name: "n", expression: q.count(score, { distinct: true }) },
            { name: "high", expression: q.max(score) },
            { name: "median", expression: q.percentile(score, 0.5) },
        ],
    });
    const rows = [7, 7, 2, 2].map((score, key) => ({ key, value: { score } }));
    const current = index(rows);
    expect(update(initial(rows), current).rows[0]!.value.measures).toEqual({ n: 2, high: 7, median: 4.5 });
    for (const [i, expected] of [
        { n: 2, high: 7, median: 2 },
        { n: 1, high: 2, median: 2 },
        { n: 1, high: 2, median: 2 },
        { n: 0, high: undefined, median: undefined },
    ].entries()) {
        current.delete(i);
        expect(update(index([rows[i]!]), current).rows[0]!.value.measures).toStrictEqual(expected);
    }
});

test("calendar buckets use the configured timezone when a row crosses midnight", () => {
    const update = groupChanges({
        accuracy: "exact",
        keys: [
            {
                name: "day",
                expression: q.timeBucket(q.field("row", "time"), {
                    unit: "day",
                    timeZone: q.literal("America/New_York"),
                }),
            },
        ],
        measures: [{ name: "n", expression: q.count() }],
    });
    const make = (key: string, time: string) => ({ key, value: { time: Temporal.Instant.from(time) } });
    const rows = [make("a", "2026-05-08T03:59:59Z"), make("b", "2026-05-08T04:00:00Z")];
    const first = update(initial(rows), index(rows));
    expect(first.rows.map(({ value }) => String(value.keys.day))).toEqual([
        "2026-05-07T04:00:00Z",
        "2026-05-08T04:00:00Z",
    ]);
    const { rows: delta, removed } = update(
        index([rows[0]!]),
        index([make("a", "2026-05-08T04:00:00Z"), rows[1]!])
    );
    expect(removed).toEqual([first.rows[0]!.key]);
    expect(delta).toEqual([{ ...first.rows[1], value: { ...first.rows[1]!.value, measures: { n: 2 } } }]);
});
