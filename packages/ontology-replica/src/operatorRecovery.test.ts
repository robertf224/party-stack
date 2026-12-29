import { it } from "@effect/vitest";
import { materializeQuery } from "@party-stack/ontology-backend/query";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { schema as s } from "@party-stack/ontology-spec";
import {
    compileQuery,
    count,
    min,
    max,
    percentile,
    sum,
    queryBuilder,
    eq,
} from "@party-stack/ontology-spec/query";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect, Schema, Stream } from "effect";
import { expect } from "vitest";
import { replicaController } from "./internal.js";
import { makeReplica } from "./service.js";

const ir = s.ontology({
    id: "results",
    objectTypes: {
        Run: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), team: s.string(), points: s.integer() },
        }),
        Team: s.objectType({ primaryKey: "id", properties: { id: s.string(), rank: s.integer() } }),
    },
});
const q = queryBuilder<typeof ir.Type>();
const runs = q.from({ r: "Run" });
const totals = compileQuery({
    leaders: runs
        .groupBy(({ r }) => ({ team: r.team }))
        .orderBy(({ team }) => team, "desc")
        .limit(3)
        .select(({ team, r }) => ({
            team,
            points: sum(r.points),
            low: min(r.points),
            high: max(r.points),
            p95: percentile(r.points, 0.95),
        })),
    summary: runs.aggregate(({ r }) => ({ n: count(), points: sum(r.points) })),
}).document;
const joined = compileQuery({
    teams: q
        .from({ t: "Team" })
        .orderBy(({ t }) => t.rank)
        .limit(3)
        .select(({ t }) => ({
            id: t.id,
            results: runs
                .where(({ r }) => eq(r.team, t.id))
                .orderBy(({ r }) => r.points, "desc")
                .limit(2)
                .select(({ r }) => ({ id: r.id, points: r.points })),
        })),
}).document;
const settings = { readFrom: "local", checkpoint: true } as const;
const name = (suffix: string) => JSON.stringify(["replica", "rankings", suffix]);
const base = Table.make<Record<string, unknown>>({ name: name("base:Run") });
const teams = Table.make<Record<string, unknown>>({ name: name("base:Team") });
const history = Table.make<unknown>({ name: name("query-input-v1") });
const positions = Table.make<unknown>({ name: name("query-operators-v1") });
const run = (id: number, team = id % 5, points = id) => ({ id: String(id), team: String(team), points });
const fixture = Effect.gen(function* () {
    const storage = yield* Memory.make();
    let scans = 0;
    const tables: typeof storage = {
        ...storage,
        transaction: (body) =>
            storage.transaction((tx) =>
                body({
                    ...tx,
                    query: new Proxy(tx.query, {
                        apply(fn, self, args) {
                            if (args[0].name === base.name && !args[1]?.where) scans++;
                            return Reflect.apply(fn, self, args);
                        },
                    }),
                })
            ),
    };
    const backend = yield* ownedFixture({
        ir,
        namespace: "scores",
        mutators: {},
        tables: yield* Memory.make(),
    });
    const open = () => makeReplica({ ir, backend, namespace: "rankings", tables, live: false });
    const seed = Effect.fnUntraced(function* (size: number) {
        const replica = yield* open();
        yield* replicaController(replica).localTransaction((tx) =>
            Effect.gen(function* () {
                yield* tx.putMany(
                    base,
                    Array.from({ length: size }, (_, i) => ({ key: String(i), value: run(i) }))
                );
                yield* tx.putMany(
                    teams,
                    Array.from({ length: 5 }, (_, i) => ({
                        key: String(i),
                        value: { id: String(i), rank: i },
                    }))
                );
            })
        );
        return replica;
    });
    return { open, seed, tables, scans: () => scans };
});

it.effect(
    "a local grouped view recovers operator pages, replays only touched ids, and rejects torn history",
    ({ expect }) =>
        Effect.gen(function* () {
            const { open, seed, tables, scans } = yield* fixture;
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const first = yield* seed(2048);
                    const baseline = yield* first.query(totals, settings);
                    expect(baseline).toEqual(yield* first.query(totals, { readFrom: "local" }));
                    expect(yield* tables.query(positions)).toHaveLength(1);
                    const owner = replicaController(first);
                    yield* owner.localTransaction((tx) =>
                        Effect.gen(function* () {
                            yield* tx.put(base, "7", run(7, 4, -5));
                            yield* tx.delete(base, "14");
                        })
                    );
                })
            );
            const next = yield* open();
            const before = scans();
            const recovered = yield* next.query(totals, settings);
            expect(scans()).toBe(before);
            expect(recovered).toEqual(yield* next.query(totals, { readFrom: "local" }));
            yield* replicaController(next).localTransaction((tx) => tx.put(base, "7", run(7, 1, 9000)));
            yield* tables.clear(history);
            const after = scans();
            expect(yield* next.query(totals, settings)).toEqual(
                yield* next.query(totals, { readFrom: "local" })
            );
            expect(scans()).toBeGreaterThan(after);
        })
);

it.effect("cold and live join projections agree when children move and a parent reorders", ({ expect }) =>
    Effect.gen(function* () {
        const { open, seed, tables } = yield* fixture;
        yield* Effect.scoped(
            Effect.gen(function* () {
                const replica = yield* seed(125);
                expect(yield* replica.query(joined, settings)).toEqual(
                    yield* replica.query(joined, { readFrom: "local" })
                );
                expect(yield* tables.query(positions)).toHaveLength(1);
                yield* replicaController(replica).localTransaction((tx) => tx.put(base, "124", run(124, 0)));
            })
        );
        const replica = yield* open();
        const pull = yield* Stream.toPull(materializeQuery(replica.liveQuery(joined, settings)));
        const check = Effect.gen(function* () {
            const frame = yield* pull;
            expect(frame.at(-1)).toEqual(yield* replica.query(joined, { readFrom: "local" }));
        });
        yield* check;
        yield* replicaController(replica).localTransaction((tx) =>
            Effect.gen(function* () {
                yield* tx.put(base, "124", run(124, 1));
                yield* tx.put(teams, "3", { id: "3", rank: -1 });
            })
        );
        yield* check;
        yield* replicaController(replica).localTransaction((tx) => tx.delete(base, "124"));
        yield* check;
    })
);

const small = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }));
const edit = Schema.Struct({
    key: small(0, 25),
    team: small(0, 5),
    points: small(-2, 4),
    remove: Schema.Boolean,
});
it.effect.prop(
    "a sequence of restarted projections equals fresh execution across repeated keys, ties and empty groups",
    [
        Schema.Array(Schema.Array(edit).check(Schema.isMinLength(1), Schema.isMaxLength(8))).check(
            Schema.isMinLength(2),
            Schema.isMaxLength(5)
        ),
    ],
    ([batches]) =>
        Effect.gen(function* () {
            const { seed, open } = yield* fixture;
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const replica = yield* seed(13);
                    yield* replica.query(totals, settings);
                    yield* replica.query(joined, settings);
                })
            );
            for (const batch of batches) {
                yield* Effect.scoped(
                    Effect.gen(function* () {
                        const replica = yield* open();
                        yield* replicaController(replica).localTransaction((tx) =>
                            Effect.gen(function* () {
                                for (const e of batch) {
                                    if (e.remove) yield* tx.delete(base, String(e.key));
                                    else yield* tx.put(base, String(e.key), run(e.key, e.team, e.points));
                                }
                            })
                        );
                        for (const document of [totals, joined]) {
                            const actual = yield* replica.query(document, settings);
                            expect(actual).toEqual(yield* replica.query(document, { readFrom: "local" }));
                        }
                    })
                );
            }
        }),
    { arbitrary: { runs: 40, seed: "group-join-recovery-1" }, timeout: 60_000 }
);
