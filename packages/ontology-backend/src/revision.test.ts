import { it } from "@effect/vitest";
import { inputPath, Expression, Type, recordExpression } from "@party-stack/ontology-spec";
import { make as memory } from "@party-stack/ontology-storage/memory/tables";
import { readModuleState, retireLayouts } from "@party-stack/ontology-storage/module";
import { Table, field, gt } from "@party-stack/ontology-storage/tables";
import { notesUpgradeFixture } from "@party-stack/ontology-storage/testing";
import { Effect, Stream } from "effect";
import { expect } from "vitest";
import { readObjects, queryData, liveQuery, objectDocument } from "./query.js";
import { objectSubset } from "./subset.js";
import { ownedFixture } from "./testing.js";
const { notes, v1, v2, contentAndPins } = notesUpgradeFixture;
const create = { id: "create", name: "create", parameters: { id: "a", body: "start" } };
const edit = { id: "edit", name: "edit", parameters: { note: "a", body: "first" } };
const all = objectSubset("Note");
const namespace = "revision";

it.effect(
    "a retry across a release finds the receipt, never replays a write, and never revives an old cursor",
    () =>
        Effect.gen(function* () {
            const options = { namespace, tables: yield* memory() };
            const first = yield* ownedFixture({ ...options, module: v1 });
            yield* first.applyAction(create);
            const lost = yield* first.applyAction(edit);
            const second = yield* ownedFixture({ ...options, module: contentAndPins });
            expect(first.sourceId).toBe(second.sourceId);
            expect((yield* Effect.flip(second.changes!.pull({ cursor: lost.cursor }))).kind).toBe(
                "HistoryExpired"
            );
            expect((yield* Effect.flip(first.applyAction(edit))).kind).toBe("SchemaMismatch");
            const head = (yield* readObjects(second, all)).cursor;
            yield* second.applyAction({ id: "pin", name: "pin", parameters: { note: "a" } });
            yield* second.applyAction({
                id: "newer",
                name: "edit",
                parameters: { note: "a", content: "newer" },
            });
            const prior = yield* second.atRevision("1");
            expect(yield* prior.backend.applyAction(edit)).toEqual({
                operationId: "edit",
                outcome: "committed",
            });
            const current = { ...edit, parameters: { note: "a", content: "first" } };
            expect(yield* second.applyAction(current)).toEqual({ operationId: "edit", outcome: "committed" });
            expect(
                (yield* Effect.flip(
                    second.applyAction({ ...current, parameters: { note: "a", content: "different" } })
                )).kind
            ).toBe("Conflict");
            expect((yield* second.changes!.pull({ cursor: head })).commits.map((c) => c.operationId)).toEqual(
                ["pin", "newer"]
            );
            expect((yield* readObjects(prior.backend, all)).rows).toEqual([
                { key: "a", value: { id: "a", body: "newer" } },
            ]);
            const queued = { ...edit, id: "queued", parameters: { note: "a", body: "queued" } };
            yield* prior.backend.applyAction(queued);
            expect((yield* readObjects(second, all)).rows[0]?.value).toEqual({
                id: "a",
                content: "queued",
                pinned: true,
            });
            yield* retireLayouts({ ...options, throughGeneration: 1 });
            const reopened = yield* ownedFixture({ ...options, module: contentAndPins });
            yield* reopened.applyAction({
                id: "queued",
                name: "edit",
                parameters: { note: "a", content: "queued" },
            });
            expect(
                (yield* reopened.changes!.pull({ cursor: head })).commits.map((c) => c.operationId)
            ).toEqual(["pin", "newer", "queued"]);
            expect(
                (yield* readObjects((yield* reopened.atRevision("1")).backend, all)).rows[0]?.value
            ).toEqual({
                id: "a",
                body: "queued",
            });
        })
);

it.effect(
    "historical finite, windowed and live reads retain the same projection without borrowing delivery evidence",
    () =>
        Effect.gen(function* () {
            const options = { namespace, tables: yield* memory() };
            const current = yield* ownedFixture({ ...options, module: contentAndPins });
            const { ir, backend } = yield* current.atRevision("1");
            expect(backend.liveQuery?.acknowledge).toBeUndefined();
            expect(backend.changes).toBeUndefined();
            expect(backend).not.toHaveProperty("storage");
            yield* backend.applyAction(create);
            yield* backend.applyAction({ ...create, id: "create2", parameters: { id: "b", body: "before" } });
            const window = objectSubset("Note", {
                where: gt(field("body"), "a"),
                orderBy: [{ field: field("body") }],
                limit: 1,
            });
            const query = objectDocument(window, ["body"]);
            expect(yield* queryData(backend, query)).toEqual({ rows: [{ body: "before" }] });
            expect((yield* readObjects(backend, window)).rows.map((r) => r.value)).toEqual([
                { id: "b", body: "before" },
            ]);
            const next = yield* Stream.toPull(liveQuery(backend, ir, query));
            expect(yield* next).toMatchObject([
                { reset: true, roots: { rows: { value: [{ body: "before" }] } } },
            ]);
            yield* current.applyAction({
                id: "switch",
                name: "edit",
                parameters: { note: "a", content: "after" },
            });
            expect(yield* next).toMatchObject([
                { reset: false, roots: { rows: { value: [{ body: "after" }] } } },
            ]);
            expect(
                (yield* Effect.flip(
                    backend.applyAction({ ...edit, parameters: { ...edit.parameters, pinned: false } })
                )).kind
            ).toBe("SchemaMismatch");
        })
);

it.effect(
    "a non-injective conversion cannot equate two old inputs, even if they yield the same new value",
    () =>
        Effect.gen(function* () {
            const options = { namespace, tables: yield* memory() };
            const from = yield* ownedFixture({ ...options, module: v2 });
            const old = { ...edit, parameters: { note: "a", content: "02" } };
            yield* from.applyAction({ ...create, parameters: { id: "a", content: "1" } });
            yield* from.applyAction(old);
            const priority = Expression.cast({ target: "integer", expression: inputPath("content") });
            const third = yield* ownedFixture({
                ...options,
                module: {
                    ...notes("3", "priority", Type.integer({})),
                    migrations: [
                        {
                            from: v2,
                            id: "to-priority",
                            objects: {
                                Note: recordExpression({
                                    id: inputPath("id"),
                                    priority,
                                    pinned: inputPath("pinned"),
                                }),
                            },
                            actions: { edit: recordExpression({ note: inputPath("note"), priority }) },
                        },
                    ],
                },
            });
            expect((yield* Effect.flip(third.atRevision("2"))).kind).toBe("SchemaMismatch");
            expect(
                (yield* Effect.flip(third.applyAction({ ...edit, parameters: { note: "a", priority: 2 } })))
                    .kind
            ).toBe("Conflict");
            expect((yield* readObjects(third, all)).rows[0]?.value).toEqual({
                id: "a",
                priority: 2,
                pinned: false,
            });
        })
);

it.effect(
    "a release cannot activate with an invalid host, and custom actions require explicit compatibility",
    () =>
        Effect.gen(function* () {
            const options = { namespace, tables: yield* memory() };
            const first = yield* ownedFixture({ ...options, module: v1 });
            yield* first.applyAction(create);
            expect(
                (yield* Effect.flip(
                    ownedFixture({ ...options, module: contentAndPins, history: { maxCommits: -1 } })
                )).kind
            ).toBe("InvalidConfiguration");
            expect((yield* readModuleState(options.tables, namespace))?.revision).toBe("1");
            expect((yield* readObjects(first, all)).rows).toHaveLength(1);
            let calls = 0;
            const second = yield* ownedFixture({
                ...options,
                module: contentAndPins,
                mutators: {
                    edit: () =>
                        Effect.sync(() => {
                            calls++;
                        }),
                },
            });
            const older = yield* second.atRevision("1");
            expect((yield* Effect.flip(older.backend.applyAction(edit))).kind).toBe("SchemaMismatch");
            expect(calls).toBe(0);
        })
);

it.effect("a watch-only store invalidates queries without publishing cursors or recording a journal", () =>
    Effect.gen(function* () {
        const tables = yield* memory();
        const options = { namespace, tables, module: v1, history: { maxCommits: 0 } };
        const noReplay = {
            ...options,
            store: { capture: () => Effect.die("Watch-only storage must never allocate a capture stream") },
        };
        const store = yield* ownedFixture(noReplay);
        const watch = yield* store.watch!(objectDocument(all))!;
        expect(store.changes).toBeUndefined();
        // Maintaining rows does not grant replayable selection delivery.
        expect((yield* Effect.flip(store.liveQuery!(objectDocument(all), { delivery: {} }))).kind).toBe(
            "NotImplemented"
        );
        expect(store.liveQuery?.acknowledge).toBeUndefined();
        expect(store.storage.projectReplication).toBeUndefined();
        const changes = yield* Stream.toPull(watch);
        const receipt = yield* store.applyAction(create);
        expect(receipt.cursor).toBeUndefined();
        expect(yield* changes).toEqual([undefined]);
        expect((yield* readObjects(store, all)).cursor).toBeUndefined();
        yield* store.storage.transaction((tx) => tx.put("Note", { id: "a", body: "edited" }));
        expect(yield* changes).toEqual([undefined]);
        const reopened = yield* ownedFixture(noReplay);
        expect((yield* readObjects(reopened, all)).rows[0]?.value.body).toBe("edited");
        const journal = Table.make<unknown>({ name: JSON.stringify(["backend", namespace, "journal"]) });
        expect(yield* tables.query(journal, {})).toEqual([]);
        expect((yield* Effect.flip(ownedFixture({ ...options, history: { maxCommits: 1 } }))).kind).toBe(
            "InvalidConfiguration"
        );
        const durable = yield* ownedFixture({ ...options, namespace: "log", history: { maxCommits: 2 } });
        const cursor = (yield* durable.applyAction(create)).cursor;
        expect(cursor).toBeDefined();
        expect((yield* Effect.flip(ownedFixture({ ...options, namespace: "log" }))).kind).toBe(
            "InvalidConfiguration"
        );
        expect((yield* durable.changes!.pull({ cursor })).commits).toEqual([]);
    })
);
