import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { Type, type OntologyIR, type TypeDef } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { createLiveQueryCollection, eq, IR, type LoadSubsetOptions } from "@tanstack/db";
import { Effect, Stream } from "effect";
import { Temporal } from "temporal-polyfill";
import { expect, test } from "vite-plus/test";
import { makeReplicatedCollection } from "./collections.js";
import { mirrorReplica } from "./mirrorFixture.test-support.js";
import { analyzeOntologySubset } from "./subset.js";
import type { ObjectSubset } from "@party-stack/ontology-spec/query/ir";

const property = (name: string, type: TypeDef) => ({ name, displayName: name, type });
const definition = (rank: TypeDef = Type.timestamp({})): OntologyIR => ({
    types: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Note",
            displayName: "Note",
            pluralDisplayName: "Notes",
            primaryKey: "id",
            properties: [
                property("id", Type.string({})),
                property("rank", rank),
                property("pinned", Type.boolean({})),
                property("trashed", Type.boolean({})),
            ],
        },
    ],
});
const term = (name: string) => ({
    expression: new IR.PropRef([name]),
    compareOptions: { direction: "asc" as const, nulls: "last" as const, stringSort: "lexical" as const },
});
const request = (): LoadSubsetOptions => ({ orderBy: [term("rank"), term("id")], limit: 51 });
const admits = (options: LoadSubsetOptions, ir = definition()) =>
    analyzeOntologySubset(options, ir, "Note").orderedWindowExact;

test.each([
    Type.boolean({}),
    Type.integer({}),
    Type.float({}),
    Type.double({}),
    Type.string({}),
    Type.timestamp({}),
    Type.date({}),
    Type.optional({ type: Type.integer({}) }),
])("finite ordered windows use declared scalar types, including %j", (type) => {
    expect(admits(request(), definition(type))).toBe(true);
});

test("ordered windows decline uncertain domains and inexact pushdown", () => {
    expect(admits(request(), definition(Type.unknown({})))).toBe(false);
    expect(admits(request(), definition(Type.list({ elementType: Type.string({}) })))).toBe(false);
    expect(admits({ ...request(), orderBy: [term("missing"), term("id")] })).toBe(false);
    const optionalKey = definition();
    optionalKey.objectTypes[0]!.properties[0]!.type = Type.optional({ type: Type.string({}) });
    expect(admits(request(), optionalKey)).toBe(false);
    for (const limit of [undefined, -1, Infinity, 1.5]) expect(admits({ ...request(), limit })).toBe(false);
    for (const offset of [-1, Infinity, 1.5]) expect(admits({ ...request(), offset })).toBe(false);
    const locale = request();
    locale.orderBy![1]!.compareOptions.stringSort = "locale";
    expect(admits(locale)).toBe(false);
    const custom = request();
    custom.orderBy![0]!.compareOptions = {
        direction: "asc",
        nulls: "last",
        stringSort: "custom",
        compare: () => 0,
    };
    expect(admits(custom)).toBe(false);
    expect(admits({ ...request(), where: new IR.Func("unsupported", [new IR.PropRef(["rank"])]) })).toBe(
        false
    );
});

test("an order without the primary key is admitted: the key ends it, as TanStack breaks ties by key", () => {
    expect(admits({ ...request(), orderBy: [term("rank")] })).toBe(true);
    expect(admits({ ...request(), orderBy: [term("id"), term("rank")] })).toBe(true);
    const analysis = analyzeOntologySubset({ ...request(), orderBy: [term("rank")] }, definition(), "Note");
    expect(analysis.subset.orderBy?.map((order) => order.expression)).toEqual([
        q.field("row", "rank"),
        q.field("row", "id"),
    ]);
});

test.each([false, true])(
    "native timestamp windows stay bounded, with pinned ordering=%s",
    async (pinsFirst) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const ir = definition();
                    const instant = Temporal.Instant.from("2026-11-09T00:00:00Z");
                    const rows = Array.from({ length: 1400 }, (_, index) => ({
                        key: String(index).padStart(4, "0"),
                        value: {
                            id: String(index).padStart(4, "0"),
                            pinned: false,
                            trashed: true,
                            rank: instant.add({ nanoseconds: index }),
                        },
                    }));
                    const acquired: ObjectSubset[] = [];
                    const read = (subset: ObjectSubset) =>
                        Effect.map(compileObjectSubset(ir, subset), (scan) =>
                            evaluateQuery(rows, scan.query)
                        );
                    const replica = mirrorReplica({
                        ir,
                        readSubset: read,
                        rows: (subset: ObjectSubset) =>
                            Stream.fromEffect(
                                Effect.map(read(subset), (selected) => ({
                                    revision: 0,
                                    reset: true,
                                    rows: selected,
                                    removed: [],
                                }))
                            ),
                        demand: {
                            acquire: (subset: ObjectSubset) =>
                                Effect.sync(() => {
                                    acquired.push(subset);
                                }),
                        },
                    });
                    const source = yield* makeReplicatedCollection<(typeof rows)[number]["value"]>({
                        id: `exact-window-${pinsFirst}`,
                        replica,
                        objectType: "Note",
                        getKey: (row) => row.id,
                    });
                    const result = createLiveQueryCollection({
                        query: (q) => {
                            let query = q.from({ note: source }).where(({ note }) => eq(note.trashed, true));
                            if (pinsFirst) query = query.orderBy(({ note }) => note.pinned, "desc");
                            return query
                                .orderBy(({ note }) => note.rank, "desc")
                                .orderBy(({ note }) => note.id, "asc")
                                .limit(51);
                        },
                    });
                    yield* Effect.addFinalizer(() => Effect.promise(() => result.cleanup()));
                    yield* Effect.promise(() => result.preload());
                    expect(result.toArray.map((row) => row.id)).toEqual(
                        rows
                            .slice(-51)
                            .reverse()
                            .map((row) => row.key)
                    );
                    expect(acquired.map((subset) => subset.page?.limit)).toEqual([51]);
                    yield* Effect.promise(() =>
                        Promise.resolve(result.utils.setWindow({ offset: 0, limit: 101 }))
                    );
                    expect(result.toArray.map((row) => row.id)).toEqual(
                        rows
                            .slice(-101)
                            .reverse()
                            .map((row) => row.key)
                    );
                    expect(
                        acquired.every(
                            (subset) => subset.page?.limit !== undefined && subset.page.limit <= 101
                        )
                    ).toBe(true);
                })
            )
        );
    }
);
