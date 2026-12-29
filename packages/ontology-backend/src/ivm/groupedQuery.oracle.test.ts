import { it } from "@effect/vitest";
import { Type, type OntologyIR } from "@party-stack/ontology-spec";
import {
    avg,
    compileQuery,
    count,
    eq,
    max,
    min,
    ne,
    percentile,
    queryBuilder,
    sum,
} from "@party-stack/ontology-spec/query";
import { Effect, Schema } from "effect";
import { expect } from "vitest";
import { durableOracle } from "./durableOracle.js";
import { queryOracle, relationQuery } from "./queryOracle.js";
import type { SourceRow } from "./queryInput.js";

const property = (name: string, type: Parameters<typeof Type.optional>[0]["type"]) => ({
    name,
    displayName: name,
    type,
});
const ir: OntologyIR = {
    types: [],
    functions: [],
    actionTypes: [],
    linkTypes: [],
    objectTypes: [
        {
            name: "Fact",
            displayName: "Fact",
            pluralDisplayName: "Facts",
            primaryKey: "id",
            properties: [
                property("id", Type.string({})),
                property("team", Type.optional({ type: Type.string({}) })),
                property("label", Type.optional({ type: Type.string({}) })),
                property("score", Type.optional({ type: Type.double({}) })),
                property("paid", Type.boolean({})),
            ],
        },
    ],
};
type Fact = { id: string; team?: string; label?: string; score?: number; paid: boolean };
const source = queryBuilder<{
    objectTypes: { Fact: { primaryKey: "id"; properties: Fact } };
    linkTypes: {};
    actionTypes: {};
    functions: {};
}>().from({ fact: "Fact" });

const { document } = compileQuery({
    leaders: source
        .groupBy(({ fact }) => ({ m0: fact.team }))
        .orderBy(({ fact }) => sum(fact.score), "desc", "last")
        .orderBy(({ m0 }) => m0)
        .offset(1)
        .limit(2)
        .select(({ m0, fact }) => ({
            team: m0,
            n: count(),
            labels: count(fact.label, { distinct: true }),
            paid: count({ where: eq(fact.paid, true) }),
            total: sum(fact.score),
            average: avg(fact.score),
            low: min(fact.score),
            high: max(fact.score),
            p75: percentile(fact.score, 0.75),
        })),
    filtered: source
        .where(({ fact }) => ne(fact.id, "x"))
        .groupBy(({ fact }) => ({ team: fact.team, paid: fact.paid }))
        .select(({ team, paid, fact }) => ({ team, paid, n: count(fact.score), label: min(fact.label) })),
    distinct: source.groupBy(({ fact }) => ({ label: fact.label })).select(({ label }) => ({ label })),
    all: source.aggregate(({ fact }) => ({
        n: count(),
        total: sum(fact.score),
        paid: sum(fact.score, { where: eq(fact.paid, true) }),
        labels: count(fact.label, { distinct: true }),
        p50: percentile(fact.score, 0.5),
        first: min(fact.label),
        last: max(fact.label),
    })),
});
const fixture = Effect.fnUntraced(function* () {
    const plan = yield* relationQuery({ ir, context: {} }, document, { readFrom: "local" });
    if (!plan) throw new Error("Expected maintained groups");
    const data = new Map<string, SourceRow>();
    const put = (row: Fact) => data.set(row.id, { key: row.id, value: row });
    const tick = queryOracle(ir, document, plan, () => [...data.values()]);
    yield* tick(true, false);
    return { tick, put, data };
});

it.effect("empty singleton, stable fractional sums, ties and the last removal agree with fresh queries", () =>
    Effect.gen(function* () {
        const { tick, put, data } = yield* fixture();
        for (const [id, score] of [
            ["z", -1e16],
            ["b", 1],
            ["a", 1e16],
            ["x", 0.1],
            ["w", 0.1],
        ] as const) {
            put({ id, team: id, label: "same", score, paid: true });
            yield* tick(false, false);
        }
        for (const id of ["b", "x", "a", "z", "w"]) {
            data.delete(id);
            yield* tick(false, false);
        }
    })
);

const edit = Schema.Struct({
    id: Schema.Literals(["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "x"]),
    remove: Schema.Boolean,
    team: Schema.Literals(["", "A", "B", "C", "D", "E", "F", "__proto__"]),
    label: Schema.Literals(["", "X", "Y", "Z"]),
    paid: Schema.Boolean,
    score: Schema.Literals([0, 1, 1.1, 0.2, 10, -20, 99, -1e16, 1e16]),
    missing: Schema.Boolean,
});
const scenario = Schema.Array(
    Schema.Struct({
        edits: Schema.Array(edit).check(Schema.isMinLength(1), Schema.isMaxLength(5)),
        retry: Schema.Boolean,
        replacement: Schema.Boolean,
    })
).check(Schema.isMinLength(4), Schema.isMaxLength(12));
it.effect.prop(
    "maintained groups match reference execution across group moves, ties, nulls, filtered contributions, retries and resets",
    [scenario],
    ([commits]) =>
        Effect.gen(function* () {
            const { tick, put, data } = yield* fixture();
            for (const commit of commits) {
                for (const { id, remove, team, label, score, paid, missing } of commit.edits) {
                    if (remove) data.delete(id);
                    else
                        put({
                            id,
                            team: team || undefined,
                            label: label || undefined,
                            score: missing ? undefined : score,
                            paid,
                        });
                    if (commit.retry) yield* tick(false, true);
                }
                yield* tick(commit.replacement, false);
            }
        }),
    { timeout: 30_000 }
);

it.effect("aggregates only pull through inputs when explicitly requested", () =>
    Effect.gen(function* () {
        expect(yield* relationQuery({ ir, context: {} }, document, { readFrom: "replica" })).toBeDefined();
        for (const readFrom of ["committed", undefined] as const) {
            expect(yield* relationQuery({ ir, context: {} }, document, { readFrom })).toBeUndefined();
        }
    })
);

it.effect(
    "cold group changes maintain rankings, moves, filtered measures, fractional totals and distinct counts",
    ({ expect }) =>
        Effect.gen(function* () {
            const data = new Map<string, SourceRow>();
            const put = (row: Fact) => data.set(row.id, { key: row.id, value: row });
            for (let i = 0; i < 360; i++)
                put({
                    id: "k" + i,
                    team: "t" + (i % 6),
                    label: "l" + (i % 9),
                    score: i % 7,
                    paid: i % 3 === 1,
                });
            const { advance, dirty } = yield* durableOracle(
                ir,
                { ...document, select: [document.select[0]!] },
                (row) => String(row.team),
                () => [...data.values()]
            );
            yield* advance(null);
            for (let i = 0; i < 44; i++) {
                const a = "k" + i;
                const b = "k" + ((i * 37 + 14) % 360);
                if (i % 3 === 0) data.delete(a);
                else
                    put({
                        id: a,
                        team: "new" + (i % 5),
                        score: i % 4 === 0 ? i / 7 : undefined,
                        label: "new",
                        paid: i % 4 === 2,
                    });
                put({
                    id: b,
                    team: "t" + (i % 6),
                    score: i % 3 === 0 ? 2.2 : -94 + i,
                    label: "l1",
                    paid: false,
                });
                const delta = yield* advance(dirty("Fact", a, b), { crash: i % 11 === 0 });
                expect(delta.work.map((w) => w.count)).toEqual([data.has(a) ? 2 : 1]);
            }
            const ids = [...data.keys()];
            data.clear();
            yield* advance(dirty("Fact", ...ids));
        })
);
it.effect("one cold write only reads one source row and re-emits its old and new groups", ({ expect }) =>
    Effect.gen(function* () {
        const { document: query } = compileQuery(
            source
                .groupBy(({ fact }) => ({ team: fact.team }))
                .select(({ team, fact }) => ({
                    team,
                    rows: count(),
                    total: sum(fact.score),
                    average: avg(fact.score),
                    distinct: count(fact.label, { distinct: true }),
                    minimum: min(fact.score),
                    maximum: max(fact.score),
                    median: percentile(fact.score, 0.5),
                }))
        );
        const size = 4096;
        const data: SourceRow[] = Array.from({ length: size }, (_, i) => ({
            key: String(i),
            value: {
                id: String(i),
                team: i < size / 2 ? "a" : "b",
                score: i,
                label: "entry-" + (i % 5),
                paid: true,
            },
        }));
        const { advance, dirty } = yield* durableOracle(
            ir,
            query,
            (r) => String(r.team),
            () => data
        );
        yield* advance(null);
        data[1] = { key: "1", value: { ...data[1]!.value, team: "b", score: 705 } };
        const changed = yield* advance(dirty("Fact", "1"), { crash: true });
        expect(changed.rows).toHaveLength(2);
        expect(changed.work.map((w) => w.count)).toEqual([1]);
        const due = yield* advance([], { due: ["a"] });
        expect(due.rows.map((r) => r.team)).toEqual(["a"]);
        expect(due.work).toHaveLength(0);
    })
);
