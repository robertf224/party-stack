import { it } from "@effect/vitest";
import { Type } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import { digestBytesSync } from "@party-stack/ontology-storage/blobs";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect, test } from "vitest";
import { queryChanges, queryChangePage } from "./changePage.js";
import { readObjects } from "./query.js";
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
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "value", displayName: "Value", type: Type.integer({}) },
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
                    expect(
                        (yield* readObjects(backend, objectSubset("Item"))).rows.map((row) => row.value)
                    ).toEqual(sorted(expected.values()));
                }
            }).pipe(Effect.scoped);
        }),
    { arbitrary: { runs: 100 } }
);

const policy: OntologyIR = {
    ...ir,
    policy: {
        objects: {
            select: [
                q.sub("items", {
                    from: { source: { objectType: "Item" }, binding: "r" },
                    where: q.gt(q.field("r", "value"), q.literal(0)),
                    orderBy: [{ expression: q.field("r", "id") }],
                    page: { limit: 2 },
                    select: [q.selectField("id", q.field("r", "id"))],
                }),
            ],
        },
    },
};
const scopedJournal = Effect.gen(function* () {
    const backend = yield* ownedFixture({
        namespace: "projected",
        ir: policy,
        tables: yield* Memory.make(),
        mutators: {},
        delivery: { retentionMs: 1000 },
        history: { maxCommits: 2 },
    });
    const bind = (user: string) =>
        backend.storage.projectReplication!({
            ir: policy,
            context: { user },
            visible: ir,
        }).pipe(Effect.map((binding) => binding.changes));
    return { backend, bind };
});
it.effect("an authorized position is opaque, scoped to a principal and expires", () =>
    Effect.gen(function* () {
        const { backend, bind } = yield* scopedJournal;
        const feed = yield* bind("reader");
        const { cursor } = yield* feed.pull({});
        const other = yield* bind("other");
        const expired = { _tag: "Failure", failure: { kind: "HistoryExpired" } };
        expect(yield* Effect.result(other.pull({ cursor }))).toMatchObject(expired);
        expect(yield* Effect.result(feed.pull({ cursor: "invented" }))).toMatchObject(expired);
        yield* TestClock.adjust(1001);
        expect(yield* Effect.result(feed.pull({ cursor }))).toMatchObject(expired);
        yield* backend.maintenance!;
        expect((yield* feed.pull({})).cursor).not.toEqual(cursor);
    })
);
it.effect("reopening a projected cursor verifies its membership before applying a revocation", () =>
    Effect.gen(function* () {
        const tables = yield* Memory.make();
        const namespace = "reopen-projection";
        const manifests = Table.make<unknown>({ name: JSON.stringify(["backend", namespace, "membership"]) });
        const headers = Table.make<{ identity: string }>({
            name: JSON.stringify(["backend", namespace, "views"]),
        });
        const identity = (value: unknown) =>
            digestBytesSync(new TextEncoder().encode(manifests.encode(value)));
        const open = Effect.gen(function* () {
            const owner = yield* ownedFixture({ namespace, ir: policy, tables, mutators: {} });
            const { changes } = yield* owner.storage.projectReplication!({
                ir: policy,
                visible: ir,
                context: { user: "reader" },
            });
            const put = (value: number) =>
                owner.storage.transaction((tx) => tx.put("Item", { id: "one", value }));
            return { changes, put };
        });
        const cursor = yield* Effect.scoped(
            Effect.gen(function* () {
                const { changes, put } = yield* open;
                yield* put(1);
                const first = yield* changes.pull({});
                expect(first.commits[0]?.changes).toHaveLength(1);
                return first.cursor;
            })
        );
        const { changes, put } = yield* open;
        yield* put(0);
        const revocation = [{ objectType: "Item", key: "one", kind: "delete" }];
        expect((yield* changes.pull({ cursor })).commits[0]?.changes).toEqual(revocation);
        // A missing key in an otherwise well-formed manifest could leave a
        // revoked row on the client. An unusable cursor must force a fresh read.
        yield* tables.put(manifests, cursor, "[]");
        expect(yield* Effect.result(changes.pull({ cursor }))).toMatchObject({
            _tag: "Failure",
            failure: { kind: "HistoryExpired" },
        });
        expect((yield* changes.pull({})).commits).toEqual([]);
        // Existing checkpoints used the general value codec for each row.
        const legacy = [{ objectType: "Item", key: "one", hash: identity({ id: "one" }) }];
        const head = (yield* tables.get(headers, cursor))!;
        yield* tables.put(manifests, cursor, legacy);
        yield* tables.put(headers, cursor, { ...head, identity: identity(legacy) });
        expect((yield* changes.pull({ cursor })).commits[0]?.changes).toEqual(revocation);
    })
);

it.effect.prop(
    "a windowed grant tracks the visible keys after arbitrary edits and skipped pulls",
    [
        Schema.Array(
            Schema.Struct({
                key: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })),
                value: Schema.Int.check(Schema.isBetween({ minimum: -1, maximum: 4 })),
                pull: Schema.Boolean,
            })
        ).check(Schema.isMaxLength(24)),
    ],
    ([edits]) =>
        Effect.gen(function* () {
            const { backend, bind } = yield* scopedJournal;
            const feed = yield* bind("reader");
            const visible = new Set<string>();
            const source = new Set<string>();
            let { cursor } = yield* feed.pull({});
            for (const edit of [...edits, { key: 0, value: 1, pull: true }]) {
                const id = String(edit.key);
                yield* backend.storage.transaction((tx) =>
                    edit.value < 0 ? tx.delete("Item", id) : tx.put("Item", { id, value: edit.value })
                );
                if (edit.value > 0) source.add(id);
                else source.delete(id);
                if (!edit.pull) continue;
                const page = yield* feed.pull({ cursor });
                cursor = page.cursor;
                const expected = [...source].sort().slice(0, 2);
                for (const commit of page.commits) {
                    expect(commit.operationId).toBeUndefined();
                    for (const change of commit.changes) {
                        const key = String(change.key);
                        if (change.kind === "put") {
                            expect(expected).toContain(key);
                            expect(change.value).toEqual({ id: key });
                            visible.add(key);
                        } else expect(visible.delete(key)).toBe(true);
                    }
                }
                expect([...visible].sort()).toEqual(expected);
            }
        }),
    { arbitrary: { runs: 70 } }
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
        const initial = yield* readObjects(backend, objectSubset("Item"));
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
