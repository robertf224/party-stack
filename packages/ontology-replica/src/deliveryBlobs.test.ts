import { objectExecutor, makeOntologyBackend } from "@party-stack/ontology-backend";
import { Type, type OntologyIR } from "@party-stack/ontology-spec";
import { and, field, inArray, isUndefined, not, ne } from "@party-stack/ontology-storage";
import { makeBlobStorage, type BlobRoots } from "@party-stack/ontology-storage/blobs";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { MemoryBlobBytesStore } from "@party-stack/runtime";
import { Effect, Exit, Scope, Stream } from "effect";
import { expect, test } from "vitest";
import { testSessions } from "./testing.js";
import { makeReplica, replicaStateSource } from "./testing.js";
import type { DeliveryChange, DeliveryRecord } from "@party-stack/ontology-backend/delivery";
import type { Query } from "@party-stack/ontology-storage";

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Document",
            displayName: "Document",
            pluralDisplayName: "Documents",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "file", displayName: "File", type: Type.optional({ type: Type.attachment({}) }) },
            ],
        },
    ],
};

const base = (id: string, file: string): DeliveryRecord => ({
    kind: "base",
    objectType: "Document",
    key: id,
    value: { id, file: { id: file } },
});
const override = (id: string, file: string): DeliveryRecord => ({
    kind: "override",
    objectType: "Document",
    key: id,
    value: { deleted: false, value: { id, file: { id: file } } },
});

const fixture = Effect.fnUntraced(function* (batch = true) {
    const storage = yield* Memory.make();
    const reads: number[] = [];
    const repairQueries: string[] = [];
    const ownerPages: number[] = [];
    const rootIds: BlobRoots["ids"][] = [];
    const baseName = JSON.stringify(["replica", "delivery-child", "parent-base:Document"]);
    const tables: typeof storage = {
        ...storage,
        transaction: (body) =>
            storage.transaction((tx) =>
                body({
                    ...tx,
                    query: new Proxy(tx.query, {
                        apply(query, _this, args) {
                            const [table, scan] = args;
                            if (table.name === baseName && scan?.where && scan.limit === undefined)
                                repairQueries.push(table.name);
                            return Reflect.apply(query, tx, args);
                        },
                    }),
                    deleteMany: batch ? tx.deleteMany : undefined,
                    get: (table, key, options) => {
                        if (table.name === baseName) reads.push(1);
                        return tx.get(table, key, options);
                    },
                    getMany: (table, keys) => {
                        if (table.name === baseName && keys.length) reads.push(keys.length);
                        return tx.getMany(table, keys);
                    },
                })
            ),
    };
    const blobs = yield* makeBlobStorage({
        namespace: "delivery-blobs",
        tables,
        bytes: new MemoryBlobBytesStore(),
        attachmentBytesRetentionMode: "authoritative",
    });
    const retained: string[] = [];
    const parent = yield* makeReplica({
        namespace: "delivery-parent",
        tables: yield* Memory.make(),
        ir,
        startSync: false,
        execute: () => Effect.die("No action is expected."),
        backend: makeOntologyBackend({
            ir,
            name: "empty",
            sourceId: "empty",
            supportsIdempotency: false,
            executeFunction: () => Effect.void,
            execute: objectExecutor(() => Effect.succeed({ rows: [], complete: true })),
            applyAction: () => Effect.die("No action is expected."),
        }),
    });
    const source = replicaStateSource(parent);
    const child = yield* makeReplica({
        namespace: "delivery-child",
        ir,
        tables,
        source,
        startSync: false,
        execute: () => Effect.die("No action is expected."),
        blobs: {
            ...blobs,
            in: (tx) => ({
                ...blobs.in(tx),
                retainMany: (changes) => {
                    ownerPages.push(changes.length);
                    for (const { owner, ids, group } of changes)
                        if (group === JSON.stringify(["replica-row", "delivery-child", "base", "Document"])) {
                            retained.push(owner);
                            rootIds.push([...ids]);
                        }
                    return blobs.in(tx).retainMany(changes);
                },
                retain: (owner, ids, settings) => {
                    if (
                        settings?.group ===
                        JSON.stringify(["replica-row", "delivery-child", "base", "Document"])
                    ) {
                        retained.push(owner);
                        rootIds.push([...ids]);
                    }
                    return blobs.in(tx).retain(owner, ids, settings);
                },
            }),
        },
    });
    // Acquire a real session and definition witness; frames below vary only the selected rows.
    const connection = yield* Scope.fork(yield* Effect.scope);
    const opened = yield* Scope.provide(child.openParentDelivery(testSessions(source)), connection);
    const pull = yield* Scope.provide(Stream.toPull(opened.subscription.frames), connection);
    const metadata = (yield* pull)[0]!.metadata!;
    yield* Scope.close(connection, Exit.void);
    let revision = metadata.revision;
    let streamId = "";
    let sequence = 0;
    const snapshot = (records: readonly DeliveryRecord[], query: Query = {}) => {
        streamId = crypto.randomUUID();
        sequence = 1;
        return child.receiveDelivery({
            streamId,
            sequence: 1,
            previous: 0,
            part: 0,
            kind: "snapshot",
            changes: records.map((record) => ({ kind: "put", record })),
            end: true,
            metadata: {
                ...metadata,
                revision: ++revision,
                coverage: [{ subset: { objectType: "Document", query }, complete: true }],
            },
        });
    };
    const patch = (changes: readonly DeliveryChange[], query: Query = {}) =>
        child.receiveDelivery({
            streamId,
            previous: sequence,
            sequence: ++sequence,
            part: 0,
            kind: "patch",
            changes,
            end: true,
            metadata: {
                ...metadata,
                revision: ++revision,
                coverage: [{ subset: { objectType: "Document", query }, complete: true }],
            },
        });
    return { child, blobs, retained, snapshot, patch, reads, ownerPages, rootIds, repairQueries };
});

test("snapshot repair retains final attachment roots after replacing inherited rows", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture();
                for (const id of ["base-x", "inherited-y", "old-base", "outside"])
                    yield* f.blobs.stage(id, new Blob([id]));
                yield* f.snapshot([
                    base("a", "base-x"),
                    override("a", "inherited-y"),
                    base("b", "old-base"),
                    base("outside", "outside"),
                ]);
                expect(yield* f.blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 })).toBe(0);
                yield* f.blobs.stage("inherited-z", new Blob(["replacement"]));
                yield* f.snapshot([base("a", "base-x"), override("b", "inherited-z")], {
                    where: inArray(field("id"), ["a", "b"]),
                });
                expect(yield* f.child.get("Document", "a")).toMatchObject({
                    id: "a",
                    file: { id: "base-x" },
                });
                expect(yield* f.child.get("Document", "b")).toMatchObject({
                    id: "b",
                    file: { id: "inherited-z" },
                });
                expect(yield* f.child.get("Document", "outside")).toMatchObject({
                    id: "outside",
                    file: { id: "outside" },
                });
                expect(yield* f.blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 })).toBe(2);
                for (const id of ["base-x", "inherited-z", "outside"])
                    expect((yield* f.blobs.metadata(id))?.byteKey).toBeDefined();
                for (const id of ["inherited-y", "old-base"])
                    expect((yield* f.blobs.metadata(id))?.byteKey).toBeUndefined();
            })
        )
    );
});

test("a snapshot reconciles row attachment roots once across delivery scan pages", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture();
                yield* f.blobs.stage("shared", new Blob(["shared bytes"]));
                const records = Array.from({ length: 131 }, (_, i) => base(`row-${i}`, "shared"));
                yield* f.snapshot(records);
                expect(f.retained).toHaveLength(records.length);
                expect(new Set(f.retained).size).toBe(records.length);
                expect(yield* f.blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 })).toBe(0);
            })
        )
    );
});

test("membership patches retain final attachment roots once and release a deleted row", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture();
                for (const id of ["base-x", "inherited-y", "outside", "new-z"])
                    yield* f.blobs.stage(id, new Blob([id]));
                yield* f.snapshot([
                    base("a", "base-x"),
                    override("a", "inherited-y"),
                    base("outside", "outside"),
                ]);
                f.retained.length = 0;
                const query = { where: inArray(field("id"), ["a", "b"]) };
                yield* f.patch(
                    [
                        { kind: "put", record: base("b", "new-z") },
                        { kind: "remove", ref: { kind: "override", objectType: "Document", key: "a" } },
                        { kind: "remove", ref: { kind: "base", objectType: "Document", key: "outside" } },
                    ],
                    query
                );
                expect(f.retained).toHaveLength(2);
                expect(new Set(f.retained).size).toBe(2);
                expect(yield* f.child.get("Document", "a")).toMatchObject({ file: { id: "base-x" } });
                expect(yield* f.child.get("Document", "outside")).toMatchObject({ file: { id: "outside" } });
                expect(yield* f.blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 })).toBe(1);
                expect((yield* f.blobs.metadata("inherited-y"))?.byteKey).toBeUndefined();
                for (const id of ["base-x", "new-z", "outside"])
                    expect((yield* f.blobs.metadata(id))?.byteKey).toBeDefined();
                yield* f.patch(
                    [{ kind: "remove", ref: { kind: "base", objectType: "Document", key: "b" } }],
                    query
                );
                expect(yield* f.child.get("Document", "b")).toBeUndefined();
                expect(yield* f.blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 })).toBe(1);
                expect((yield* f.blobs.metadata("new-z"))?.byteKey).toBeUndefined();
            })
        )
    );
});

test.each([true, false])(
    "a view change publishes the final visible change once (batched deletes %s)",
    async (batch) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const f = yield* fixture(batch);
                    for (const id of ["old", "new", "overlay", "outside"])
                        yield* f.blobs.stage(id, new Blob([id]));
                    const ids = Array.from({ length: 131 }, (_, i) => `row-${i}`);
                    yield* f.snapshot([
                        ...ids.map((id) => base(id, "old")),
                        override("row-1", "overlay"),
                        base("outside", "outside"),
                    ]);
                    const pull = yield* Stream.toPull(f.child.observeRows("Document"));
                    const initial = (yield* pull)[0]!;
                    expect(initial.rows).toHaveLength(132);
                    f.reads.length = 0;
                    const remove = (key: string): DeliveryChange => ({
                        kind: "remove",
                        ref: { kind: "base", objectType: "Document", key },
                    });
                    yield* f.patch(
                        [
                            ...ids.map(remove),
                            remove("outside"),
                            remove("row-130"),
                            { kind: "put", record: base("row-0", "new") },
                            remove("row-0"),
                            { kind: "put", record: base("row-0", "new") },
                        ],
                        { where: inArray(field("id"), ids) }
                    );
                    const reads = [...f.reads];
                    const delta = (yield* pull)[0]!;
                    expect(delta.reset).toBe(false);
                    expect(delta.revision).toBe(initial.revision + 1);
                    expect(delta.rows).toMatchObject([
                        { key: "row-0", value: { id: "row-0", file: { id: "new" } } },
                    ]);
                    expect(delta.removed).toEqual(ids.slice(2));
                    expect(yield* f.child.get("Document", "row-1")).toMatchObject({
                        file: { id: "overlay" },
                    });
                    expect(yield* f.child.get("Document", "outside")).toMatchObject({
                        file: { id: "outside" },
                    });
                    expect(yield* f.blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 })).toBe(1);
                    expect((yield* f.blobs.metadata("old"))?.byteKey).toBeUndefined();
                    const singles = reads.filter((n) => n === 1).length;
                    // Selection reads stay batched even on drivers with only scalar deletes.
                    expect(singles).toBeLessThan(10);
                    expect(reads).toContain(128);
                })
            )
        );
    }
);

const presence: Query = { where: and(not(isUndefined(field("id"))), ne(field("id"), null)) };
const plain = (id: string): DeliveryRecord => ({
    kind: "base",
    objectType: "Document",
    key: id,
    value: { id },
});
test("a broad view skips the value query only if each cached base key belongs to the new view", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture();
                yield* f.blobs.stage("overlay", new Blob(["file"]));
                yield* f.snapshot([plain("a"), plain("b"), override("a", "overlay")]);
                f.repairQueries.length = 0;
                yield* f.patch([], presence);
                expect(f.repairQueries).toEqual([]);
                yield* f.patch(
                    [{ kind: "remove", ref: { kind: "base", objectType: "Document", key: "b" } }],
                    { where: inArray(field("id"), ["a"]) }
                );
                expect(yield* f.child.get("Document", "b")).toBeDefined();
                // Two delivery entries (base and override for a), but only one of two cached base keys is covered.
                f.repairQueries.length = 0;
                yield* f.patch([], presence);
                expect(f.repairQueries).toHaveLength(1);
                expect(yield* f.child.get("Document", "b")).toBeUndefined();
                expect(yield* f.child.get("Document", "a")).toMatchObject({ file: { id: "overlay" } });
            })
        )
    );
});
test("a bounded key read never proves membership for the unexamined suffix", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture();
                yield* f.snapshot(Array.from({ length: 513 }, (_, i) => plain(String(i))));
                f.repairQueries.length = 0;
                yield* f.patch([], presence);
                expect(f.repairQueries).toHaveLength(1);
            })
        )
    );
});
test.each([true, false])(
    "attachment batches release replaced files and preserve new roots (batch %s)",
    async (batch) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const f = yield* fixture(batch);
                    for (const id of ["old", "new"]) yield* f.blobs.stage(id, new Blob([id]));
                    yield* f.snapshot([base("a", "old")]);
                    f.ownerPages.length = 0;
                    f.rootIds.length = 0;
                    const rows = [
                        plain("a"),
                        base("b", "new"),
                        ...Array.from({ length: 129 }, (_, i) => plain("blank-" + i)),
                    ];
                    yield* f.patch(rows.map((record) => ({ kind: "put", record })));
                    expect(f.ownerPages).toEqual([128, 3]);
                    expect(f.rootIds).toHaveLength(131);
                    expect(f.rootIds.filter((group) => group.length)).toEqual([["new"]]);
                    expect(yield* f.blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 })).toBe(1);
                    expect((yield* f.blobs.metadata("old"))?.byteKey).toBeUndefined();
                    expect((yield* f.blobs.metadata("new"))?.byteKey).toBeDefined();
                })
            )
        );
    }
);
