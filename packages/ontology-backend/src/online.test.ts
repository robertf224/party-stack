import { it } from "@effect/vitest";
import { inputPath, Expression, Type, recordExpression } from "@party-stack/ontology-spec";
import { make as memory } from "@party-stack/ontology-storage/memory/tables";
import {
    installModule,
    readModuleState,
    readUpgradeProgress,
    readPendingUpgrade,
    revisionGuard,
    retireLayouts,
} from "@party-stack/ontology-storage/module";
import { field } from "@party-stack/ontology-storage/tables";
import { notesUpgradeFixture } from "@party-stack/ontology-storage/testing";
import { Effect, Exit, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import { readObjects } from "./query.js";
import { objectSubset } from "./subset.js";
import { ownedFixture, upgradeFixture } from "./testing.js";

const { v1, v2, contentAndPins, notes } = notesUpgradeFixture;
const namespace = "upgrade";
const operationId = "release-2";
const expected = { revision: "1", generation: 1 };
const all = objectSubset("Note");
const move = { operationId, module: contentAndPins, expected };
const edit = (id: string, note: string, body: string) => ({ id, name: "edit", parameters: { note, body } });
const copying = Effect.fnUntraced(function* () {
    const tables = yield* memory();
    const options = { namespace, tables, history: { maxCommits: 1, maxAgeMs: 50 } };
    const source = yield* ownedFixture({ ...options, module: v1 });
    yield* source.storage.transaction((tx) =>
        tx.append(
            "Note",
            ["a", "b", "c", "d"].map((id) => ({ id, body: id }))
        )
    );
    const upgrade = yield* upgradeFixture({ ...options, ...move });
    return { tables, options, source, upgrade };
});

it.effect("snapshot, crash, edits, retention and atomic activation share one journal boundary", () =>
    Effect.gen(function* () {
        const { tables, options, source, upgrade } = yield* copying();
        const prior = (yield* readObjects(source, all)).cursor;
        expect(yield* upgrade.advance({ limit: 2 })).toMatchObject({ phase: "copying", copiedRows: 2 });
        const pending = edit("pending", "a", "after");
        const receipt = yield* source.applyAction(pending);
        yield* source.storage.transaction((tx) =>
            Effect.gen(function* () {
                yield* tx.delete("Note", "b");
                yield* tx.put("Note", { id: "0", body: "before cursor" });
                yield* tx.put("Note", { id: "c", body: "ahead" });
            })
        );
        yield* source.storage.transaction((tx) => tx.delete("Note", "d"));
        yield* TestClock.adjust(100);
        yield* source.maintenance!;
        expect((yield* Effect.flip(source.changes!.pull({ cursor: prior }))).kind).toBe("HistoryExpired");
        // A new host opens the same source while the copy is incomplete.
        const reopened = yield* ownedFixture({ ...options, module: v1 });
        const resumed = yield* upgradeFixture({ ...options, ...move });
        expect(yield* resumed.status).toMatchObject({ phase: "copying", copiedRows: 2 });
        expect((yield* resumed.advance({ limit: 2 })).phase).toBe("catchingUp");
        const first = yield* resumed.advance({ limit: 1 });
        expect(first).toMatchObject({ phase: "catchingUp", replayedCommits: 1 });
        yield* reopened.maintenance!;
        expect(yield* resumed.advance()).toMatchObject({ phase: "ready", replayedCommits: 3 });
        expect((yield* readModuleState(tables, namespace))?.revision).toBe("1");
        yield* reopened.applyAction(edit("later", "a", "newer"));
        yield* reopened.storage.transaction((tx) => tx.delete("Note", "c"));
        expect((yield* resumed.advance({ desired: "active", limit: 1 })).phase).toBe("catchingUp");
        expect((yield* readModuleState(tables, namespace))?.revision).toBe("1");
        expect(yield* upgrade.advance({ desired: "active", limit: 1 })).toMatchObject({
            phase: "active",
            replayedCommits: 5,
        });
        expect(yield* resumed.status).toEqual(yield* readUpgradeProgress(tables, namespace, operationId));
        expect((yield* Effect.flip(readObjects(source, all))).kind).toBe("SchemaMismatch");
        expect(Exit.isFailure(yield* Effect.exit(reopened.applyAction(edit("stale", "a", "old"))))).toBe(
            true
        );
        const again = yield* upgradeFixture({ ...options, ...move });
        expect((yield* again.advance({ desired: "active" })).phase).toBe("active");
        expect(Exit.isFailure(yield* Effect.exit(again.advance({ desired: "cancelled" })))).toBe(true);
        const current = yield* ownedFixture({ ...options, module: contentAndPins });
        expect((yield* readObjects(current, all)).rows.map((row) => row.value)).toEqual([
            { id: "0", content: "before cursor", pinned: false },
            { id: "a", content: "newer", pinned: false },
        ]);
        expect((yield* Effect.flip(current.changes!.pull({ cursor: receipt.cursor }))).kind).toBe(
            "HistoryExpired"
        );
        const legacy = (yield* current.atRevision("1")).backend;
        yield* current.applyAction({ id: "pin", name: "pin", parameters: { note: "a" } });
        yield* legacy.applyAction(pending);
        expect((yield* current.storage.read((tx) => tx.get("Note", "a")))?.content).toBe("newer");
        yield* legacy.applyAction(edit("offline", "a", "sent after upgrade"));
        expect(yield* current.storage.read((tx) => tx.get("Note", "a"))).toEqual({
            id: "a",
            content: "sent after upgrade",
            pinned: true,
        });
        expect(yield* retireLayouts({ ...options, throughGeneration: 1 })).toBe(1);
    })
);

it.effect("a reservation excludes competing installers and cancellation clears only the staged copy", () =>
    Effect.gen(function* () {
        const { tables, options, source, upgrade } = yield* copying();
        expect(
            Exit.isFailure(yield* Effect.exit(upgradeFixture({ ...options, ...move, operationId: "other" })))
        ).toBe(true);
        expect(Exit.isFailure(yield* Effect.exit(installModule({ ...options, ...move })))).toBe(true);
        expect(
            Exit.isFailure(
                yield* Effect.exit(
                    upgradeFixture({
                        ...options,
                        ...move,
                        module: { ...contentAndPins, implementation: { id: "different" } },
                    })
                )
            )
        ).toBe(true);
        expect(Exit.isFailure(yield* Effect.exit(tables.transaction(() => upgrade.advance())))).toBe(true);
        expect(Exit.isFailure(yield* Effect.exit(upgrade.advance({ limit: 0 })))).toBe(true);
        expect((yield* upgrade.advance()).copiedRows).toBe(4);
        yield* source.storage.transaction((tx) => tx.delete("Note", "d"));
        expect((yield* upgrade.advance({ limit: 1, desired: "cancelled" })).phase).toBe("cancelling");
        const resumed = yield* upgradeFixture({ ...options, ...move });
        yield* resumed.advance();
        expect((yield* resumed.advance()).phase).toBe("cancelled");
        expect((yield* readObjects(source, all)).rows).toHaveLength(3);
        // The next operation uses the same target generation. It must not
        // inherit a row that disappeared after the abandoned copy.
        const again = yield* upgradeFixture({ ...options, ...move, operationId: "retry" });
        yield* again.advance();
        expect((yield* again.advance({ desired: "active" })).phase).toBe("active");
        const current = yield* ownedFixture({ ...options, module: contentAndPins });
        expect((yield* readObjects(current, all)).rows.map((r) => r.key)).toEqual(["a", "b", "c"]);
        expect((yield* readModuleState(tables, namespace))?.layout.generation).toBe(2);
    })
);

it.effect("a checked alias can activate immediately and still handles an earlier caller", () =>
    Effect.gen(function* () {
        const options = { namespace, tables: yield* memory() };
        const source = yield* ownedFixture({ ...options, module: v1 });
        const module = {
            ...notes("1", "content"),
            revision: "rename",
            migrations: [{ from: v1, id: "rename" }],
        };
        const upgrade = yield* upgradeFixture({ ...options, operationId, expected, module });
        expect(yield* upgrade.status).toMatchObject({ phase: "ready", copiedRows: 0 });
        yield* source.applyAction({ id: "initial", name: "create", parameters: { id: "a", body: "old" } });
        expect((yield* upgrade.advance({ desired: "active" })).phase).toBe("active");
        const current = yield* ownedFixture({ ...options, module });
        expect((yield* readObjects(current, all)).rows[0]!.value).toEqual({ id: "a", content: "old" });
        yield* (yield* current.atRevision("1")).backend.applyAction(edit("offline", "a", "translated"));
        expect((yield* readObjects(current, all)).rows[0]!.value).toEqual({ id: "a", content: "translated" });
    })
);

it.effect("a host can discover a stranded copy, finish a physical rename and replay its receipt", () =>
    Effect.gen(function* () {
        const tables = yield* memory();
        const options = { namespace, tables };
        const source = yield* ownedFixture({ ...options, module: v1 });
        yield* source.applyAction({ id: "initial", name: "create", parameters: { id: "a", body: "old" } });
        const module = {
            ...notes("1", "content"),
            revision: "rename",
            migrations: [{ from: v1, id: "rename" }],
        };
        const alias = yield* ownedFixture({ ...options, module });
        const state = alias.installation!.state;
        expect(state.layout.objects.Note!.fields).toEqual({ content: "body" });
        const request = {
            ...options,
            operationId,
            expected: revisionGuard(state),
            module,
            rewriteRenames: true,
        };
        const deployment = yield* upgradeFixture(request);
        expect((yield* deployment.advance()).copiedRows).toBe(1);
        const active = yield* readPendingUpgrade(tables, namespace);
        expect(active).toMatchObject({ operationId, from: request.expected, copiedRows: 1 });
        expect(
            Exit.isFailure(yield* Effect.exit(upgradeFixture({ ...request, rewriteRenames: false })))
        ).toBe(true);
        yield* (yield* alias.atRevision("1")).backend.applyAction(edit("during-copy", "a", "new"));
        const resumed = yield* upgradeFixture({ ...request, operationId: active!.operationId });
        yield* resumed.advance();
        const finished = yield* resumed.advance({ desired: "active" });
        expect(finished).toMatchObject({ phase: "active", to: { revision: module.revision, generation: 3 } });
        expect(yield* readPendingUpgrade(tables, namespace)).toBeUndefined();
        expect(yield* (yield* upgradeFixture(request)).status).toEqual(finished);
        const next = yield* ownedFixture({ ...options, module, rewriteRenames: true });
        expect(next.installation!.changed).toBe(false);
        expect(next.installation!.state.layout.objects.Note!.fields).toBeUndefined();
        expect(next.installation!.state.layout.objects.Note!.table).not.toBe(
            state.layout.objects.Note!.table
        );
        expect((yield* readObjects(next, all)).rows[0]!.value).toEqual({ id: "a", content: "new" });
    })
);

it.effect("a failed conversion rolls back a page and cannot misorder a partial view", () =>
    Effect.gen(function* () {
        const options = { namespace, tables: yield* memory() };
        const source = yield* ownedFixture({ ...options, module: v2 });
        yield* source.storage.transaction((tx) =>
            tx.append(
                "Note",
                ["10", "2", "oops"].map((content, i) => ({ id: String(i), content, pinned: false }))
            )
        );
        const priority = Expression.cast({ target: "integer", expression: inputPath("content") });
        const module = {
            ...notes("3", "priority", Type.integer({})),
            migrations: [
                {
                    id: "cast",
                    from: v2,
                    objects: {
                        Note: recordExpression({
                            id: inputPath("id"),
                            priority,
                            pinned: inputPath("pinned"),
                        }),
                    },
                },
            ],
        };
        const target = { ...options, operationId, module, expected: { revision: "2", generation: 1 } };
        const upgrade = yield* upgradeFixture(target);
        yield* upgrade.advance({ limit: 1 });
        const progress = yield* upgrade.status;
        expect(Exit.isFailure(yield* Effect.exit(upgrade.advance({ limit: 2 })))).toBe(true);
        expect(yield* upgrade.status).toEqual(progress);
        expect(
            (yield* readObjects(
                source,
                objectSubset("Note", { orderBy: [{ field: field("content") }], limit: 1 })
            )).rows[0]!.key
        ).toBe("0");
        yield* source.storage.transaction((tx) => tx.put("Note", { id: "2", content: "15", pinned: false }));
        const resumed = yield* upgradeFixture(target);
        yield* resumed.advance();
        expect((yield* resumed.advance({ desired: "active" })).phase).toBe("active");
        const current = yield* ownedFixture({ ...options, module });
        expect(
            (yield* readObjects(
                current,
                objectSubset("Note", { orderBy: [{ field: field("priority") }], limit: 1 })
            )).rows[0]!.key
        ).toBe("1");
    })
);

it.effect.prop(
    "reopening and racing workers copy exactly the latest rows across skipped changes",
    [
        Schema.Array(
            Schema.Struct({
                key: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 })),
                erase: Schema.Boolean,
                reopen: Schema.Boolean,
                race: Schema.Boolean,
                skip: Schema.Boolean,
            })
        ).check(Schema.isMinLength(1), Schema.isMaxLength(14)),
    ],
    ([edits]) =>
        Effect.gen(function* () {
            const { options, source, upgrade } = yield* copying();
            const oracle = new Map(["a", "b", "c", "d"].map((id) => [id, id]));
            let worker = upgrade;
            yield* worker.advance({ limit: 1 });
            for (const [i, change] of edits.entries()) {
                const id = "0abcdef"[change.key]!;
                const body = "v-" + i;
                yield* source.storage.transaction((tx) =>
                    change.erase
                        ? Effect.asVoid(tx.delete("Note", id))
                        : Effect.asVoid(tx.put("Note", { id, body }))
                );
                if (change.erase) oracle.delete(id);
                else oracle.set(id, body);
                if (change.reopen) worker = yield* upgradeFixture({ ...options, ...move });
                if (!change.skip) {
                    const steps = [worker.advance({ limit: 1 })];
                    if (change.race) steps.push(upgrade.advance({ limit: 2 }));
                    yield* Effect.all(steps, { concurrency: "unbounded" });
                }
            }
            let active = false;
            for (let i = 0; i < edits.length + 9 && !active; i++) {
                const state = yield* worker.advance({ desired: "active", limit: 1 });
                active = state.phase === "active";
            }
            expect(active).toBe(true);
            const current = yield* ownedFixture({ ...options, module: contentAndPins });
            expect((yield* readObjects(current, all)).rows.map((r) => r.value)).toEqual(
                [...oracle.keys()].sort().map((id) => ({ id, content: oracle.get(id), pinned: false }))
            );
        }),
    { arbitrary: { runs: 40 } }
);

it.effect.prop(
    "copy terminates while each source commit appends more rows than a page",
    [Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 5 }))],
    ([limit]) =>
        Effect.gen(function* () {
            const { options, source, upgrade } = yield* copying();
            let active = false;
            let commits = 0;
            // Writes outpace a row scan, but the change stream has spare capacity.
            // The copy must stop at its initial upper bound before switching to replay.
            for (; commits < 10 && !active; commits++) {
                yield* TestClock.adjust(1);
                yield* source.storage.transaction((tx) =>
                    tx.append(
                        "Note",
                        Array.from({ length: limit + 1 }, (_, i) => ({
                            id: "x" + commits + "-" + i,
                            body: String(commits),
                        }))
                    )
                );
                active = (yield* upgrade.advance({ desired: "active", limit })).phase === "active";
            }
            expect(active).toBe(true);
            const current = yield* ownedFixture({ ...options, module: contentAndPins });
            expect((yield* readObjects(current, all)).rows).toHaveLength(4 + commits * (limit + 1));
        }),
    { arbitrary: { runs: 6 } }
);

it.effect("staged and retired attachment owners are released separately from the active layout", () =>
    Effect.gen(function* () {
        const tables = yield* memory();
        const before = notes("1", "photo", Type.attachment({}));
        const after = {
            ...notes("2", "image", Type.attachment({})),
            migrations: [
                {
                    id: "add-pin",
                    from: before,
                    objects: {
                        Note: recordExpression({
                            id: inputPath("id"),
                            image: inputPath("photo"),
                            pinned: Expression.literal({ value: false }),
                        }),
                    },
                },
            ],
        };
        const source = yield* ownedFixture({ tables, namespace, module: before });
        const { blobs } = source;
        const options = { namespace, tables, blobs };
        const target = { ...options, operationId, expected, module: after };
        const collect = blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 });
        for (const id of ["a", "b", "c"]) yield* blobs.stage(id, new Blob(["photo-" + id]));
        yield* source.storage.transaction((tx) =>
            tx.append(
                "Note",
                ["a", "b", "c"].map((id) => ({ id, photo: { id } }))
            )
        );
        const cancelled = yield* upgradeFixture(target);
        yield* cancelled.advance();
        yield* source.storage.transaction((tx) => tx.delete("Note", "a"));
        expect(yield* collect).toBe(0);
        expect((yield* cancelled.advance({ desired: "cancelled" })).phase).toBe("cancelling");
        expect((yield* cancelled.advance()).phase).toBe("cancelled");
        expect(yield* collect).toBe(1);
        expect(yield* blobs.read("a")).toBeUndefined();

        const second = yield* upgradeFixture({ ...target, operationId: "again" });
        yield* second.advance();
        yield* source.storage.transaction((tx) => tx.delete("Note", "b"));
        expect((yield* second.advance({ desired: "active" })).phase).toBe("active");
        expect(yield* collect).toBe(1);
        expect(yield* blobs.read("b")).toBeUndefined();
        const current = yield* ownedFixture({ ...options, module: after });
        expect((yield* readObjects(current, all)).rows[0]?.value.image).toEqual({ id: "c" });
        yield* current.storage.transaction((tx) => tx.delete("Note", "c"));
        expect(yield* collect).toBe(0);
        expect((yield* blobs.read("c"))?.size).toBe(7);
        expect(yield* retireLayouts({ ...options, throughGeneration: 1 })).toBe(1);
        expect(yield* collect).toBe(1);
        expect(yield* blobs.read("c")).toBeUndefined();
    })
);
