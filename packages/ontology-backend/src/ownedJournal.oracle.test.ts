import { it } from "@effect/vitest";
import { o } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Effect, Schema, Stream } from "effect";
import { expect, test } from "vitest";
import { queryChanges, queryChangePage } from "./changePage.js";
import { objectSubset } from "./subset.js";
import { ownedFixture } from "./testing.js";
import type { OntologyIR } from "@party-stack/ontology-spec";

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Item",
            displayName: "Item",
            pluralDisplayName: "Items",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: o.string({}) },
                { name: "value", displayName: "Value", type: o.integer({}) },
            ],
        },
    ],
};

it.live.prop(
    "journal replay and installed rows agree with a plain-map transaction oracle",
    [
        Schema.Array(
            Schema.Struct({
                rollback: Schema.Boolean,
                writes: Schema.Array(
                    Schema.Struct({
                        id: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
                        value: Schema.Int.check(
                            Schema.isBetween({ minimum: -2147483648, maximum: 2147483647 })
                        ),
                        remove: Schema.Boolean,
                    })
                ).check(Schema.isMaxLength(8)),
            })
        ).check(Schema.isMaxLength(15)),
    ],
    ([batches]) =>
        Effect.gen(function* () {
            yield* Effect.gen(function* () {
                const backend = yield* ownedFixture({
                    namespace: "oracle",
                    ir,
                    tables: yield* Memory.make(),
                    mutators: {},
                });
                let expected = new Map<string, { id: string; value: number }>();
                const replayed = new Map<string, { id: string; value: number }>();
                let cursor: string | undefined;
                for (const batch of batches) {
                    const next = new Map(expected);
                    const result = yield* Effect.result(
                        backend.storage.transaction((tx) =>
                            Effect.gen(function* () {
                                for (const write of batch.writes) {
                                    const id = String(write.id);
                                    if (write.remove) {
                                        next.delete(id);
                                        yield* tx.delete("Item", id);
                                    } else {
                                        const value = { id, value: write.value };
                                        next.set(id, value);
                                        yield* tx.put("Item", value);
                                    }
                                }
                                if (batch.rollback) return yield* Effect.fail("rollback");
                            })
                        )
                    );
                    expect(result._tag === "Failure").toBe(batch.rollback);
                    if (!batch.rollback) expected = next;
                    for (;;) {
                        const page = yield* backend.changes!.pull({ cursor, limit: 1 });
                        for (const commit of page.commits)
                            for (const change of commit.changes)
                                if (change.kind === "delete") replayed.delete(String(change.key));
                                else
                                    replayed.set(
                                        String(change.key),
                                        change.value as { id: string; value: number }
                                    );
                        cursor = page.cursor;
                        if (!page.hasMore) break;
                    }
                    const sorted = (values: Iterable<{ id: string; value: number }>) =>
                        [...values].sort((a, b) => a.id.localeCompare(b.id));
                    expect(sorted(replayed.values())).toEqual(sorted(expected.values()));
                    expect((yield* backend.query(objectSubset("Item"))).rows.map((row) => row.value)).toEqual(
                        sorted(expected.values())
                    );
                }
            }).pipe(Effect.scoped);
        }),
    { arbitrary: { runs: 100 } }
);

it.effect("a journal page is queryable without comparing opaque positions or losing empty commits", () =>
    Effect.gen(function* () {
        const page = {
            cursor: "a",
            hasMore: true,
            commits: [
                {
                    cursor: "z",
                    changes: [
                        { kind: "put" as const, objectType: "Item", key: "x", value: { id: "x", value: 2 } },
                    ],
                },
                { cursor: "e", changes: [] },
                { cursor: "a", changes: [{ kind: "delete" as const, objectType: "Item", key: "x" }] },
            ],
        };
        const result = yield* queryChangePage(page, {
            select: [
                q.sub("commits", {
                    from: { source: { objectType: "Commit" }, binding: "c" },
                    orderBy: [{ expression: q.field("c", "ordinal") }],
                    select: [
                        q.selectField("id", q.field("c", "id")),
                        q.sub("edits", {
                            from: { source: { objectType: "ObjectChange" }, binding: "e" },
                            where: q.eq(q.field("e", "commitId"), q.field("c", "id")),
                            select: [q.selectField("kind", q.field("e", "kind"))],
                        }),
                    ],
                }),
            ],
        });
        expect(result).toEqual({
            commits: [
                { id: "z", edits: [{ kind: "put" }] },
                { id: "e", edits: [] },
                { id: "a", edits: [{ kind: "delete" }] },
            ],
        });
    })
);

it.effect("change queries buffer writes during catch-up and resume past filtered pages", () =>
    Effect.gen(function* () {
        const backend = yield* ownedFixture({
            namespace: "history",
            ir,
            tables: yield* Memory.make(),
            mutators: {},
        });
        const put = (id: string) => backend.storage.transaction((tx) => tx.put("Item", { id, value: 1 }));
        const initial = yield* backend.query(objectSubset("Item"));
        yield* put("skip");
        yield* put("keep");
        const document = {
            select: [
                q.sub("commits", {
                    from: { source: { objectType: "Commit" }, binding: "c" },
                    select: [q.selectField("id", q.field("c", "id"))],
                }),
                q.sub("edits", {
                    from: { source: { objectType: "ObjectChange" }, binding: "e" },
                    where: q.eq(q.field("e", "kind"), q.literal("delete")),
                    select: [q.selectField("id", q.field("e", "commitId"))],
                }),
            ],
        };
        const feed = backend.changes!;
        let n = 0;
        const results = yield* queryChanges(feed, document, {
            cursor: initial.cursor,
            limit: 1,
            live: true,
        }).pipe(
            Stream.tap(() =>
                ++n === 2 ? backend.storage.transaction((tx) => tx.delete("Item", "keep")) : Effect.void
            ),
            Stream.take(3),
            Stream.runCollect
        );
        expect(results.map((r) => r.value.commits)).toEqual(results.map((r) => [{ id: r.cursor }]));
        expect(results.map((r) => r.value.edits)).toEqual([[], [], [{ id: results[2]!.cursor }]]);
        expect(
            yield* Stream.runCollect(queryChanges(feed, document, { cursor: results[1]!.cursor }))
        ).toEqual([results[2]]);
    })
);
