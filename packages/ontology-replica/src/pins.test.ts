import { it } from "@effect/vitest";
import {
    BackendError,
    objectResult,
    coverageSelection,
    objectExecutor,
    readObjects,
    makeOntologyBackend,
} from "@party-stack/ontology-backend";
import { executeQuery } from "@party-stack/ontology-backend/query";
import { compileObjectSubset, objectSubset } from "@party-stack/ontology-backend/subset";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { Type, type OntologyIR } from "@party-stack/ontology-spec";
import {
    compileQuery,
    eq,
    metadata,
    ensureContent,
    slice,
    queryBuilder,
} from "@party-stack/ontology-spec/query";
import * as q from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { makeBlobStorage, byteSource } from "@party-stack/ontology-storage/blobs";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Table } from "@party-stack/ontology-storage/tables";
import { makeNetworkConnectivity, MemoryBlobBytesStore, RuntimeError } from "@party-stack/runtime";
import { Effect, Exit, Scope, Stream, Deferred, Schema, PubSub } from "effect";
import { TestClock } from "effect/testing";
import { expect, test } from "vitest";
import { makeReplicaKernel } from "./engine.js";
import { reconcilePin, followPin } from "./joinedPin.js";
import { makeQueryPin } from "./pins.js";
import { makeReplica } from "./service.js";
import { pinRecordKey } from "./systemOntology.js";
import { sessionFixture as sessions, testSessions } from "./testing.js";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { CompiledSubset } from "@party-stack/ontology-backend/subset";
import type { QueryDocument } from "@party-stack/ontology-spec";
import type { attachment } from "@party-stack/ontology-spec/values";

const ir: OntologyIR = {
    types: [],
    linkTypes: [
        {
            id: "projectIssues",
            source: { objectType: "Issue", name: "issues", displayName: "Issues" },
            target: { objectType: "Project", name: "project", displayName: "Project" },
            foreignKey: "project",
            cardinality: "many",
        },
    ],
    functions: [],
    actionTypes: [],
    objectTypes: [
        {
            name: "Project",
            displayName: "Project",
            pluralDisplayName: "Projects",
            primaryKey: "id",
            properties: [{ name: "id", displayName: "Id", type: Type.string({}) }],
        },
        {
            name: "Issue",
            displayName: "Issue",
            pluralDisplayName: "Issues",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "Id", type: Type.string({}) },
                { name: "project", displayName: "Project", type: Type.string({}) },
                { name: "file", displayName: "File", type: Type.optional({ type: Type.attachment({}) }) },
            ],
        },
    ],
};
const document = (id: string, fields: "none" | "id" | "all" = "none"): QueryDocument => ({
    select: [
        q.sub("projects", {
            from: { source: { objectType: "Project" }, binding: "p" },
            where: q.eq(q.field("p", "id"), q.literal(id)),
            select: [
                q.sub("issues", {
                    from: { source: q.related(q.local("p"), "issues"), binding: "i" },
                    select: [
                        ...(fields !== "none" ? [q.selectField("id", q.field("i", "id"))] : []),
                        ...(fields === "all" ? [q.selectField("file", q.field("i", "file"))] : []),
                    ],
                }),
            ],
        }),
    ],
});
const fixture = Effect.fnUntraced(function* () {
    const tables = yield* Memory.make();
    const connectivity = yield* makeNetworkConnectivity(true);
    const data: Record<string, Record<string, unknown>[]> = {
        Project: [{ id: "a" }, { id: "b" }, { id: "c" }],
        Issue: [
            { id: "one", project: "a", file: { id: "file-a" } },
            { id: "two", project: "b" },
        ],
    };
    const loads: CompiledSubset[] = [];
    const backend: OntologyBackendService = makeOntologyBackend({
        ir,
        name: "fixture",
        sourceId: "fixture",
        supportsIdempotency: false,
        applyAction: () => Effect.die("Unexpected action"),
        executeFunction: () => Effect.void,
        execute: objectExecutor((request) =>
            Effect.flatMap(compileObjectSubset(ir, request), (subset) =>
                Effect.sync(() => {
                    loads.push(subset);
                    return {
                        complete: true,
                        rows: evaluateQuery(
                            (data[subset.objectType] ?? []).map((value) => ({
                                key: value.id as string,
                                value,
                            })),
                            subset.query
                        ),
                    };
                })
            )
        ),
    });
    return { tables, network: connectivity, data, loads, backend };
});

test("capacity estimates are measured on request and a failed sensor does not fail the usage", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture();
                let availableBytes = 2048;
                const replica = yield* makeReplica({
                    namespace: "capacity",
                    ir,
                    tables: f.tables,
                    backend: f.backend,
                    capacity: {
                        memory: Effect.fail(
                            new RuntimeError({
                                operation: "capacity.memory",
                                cause: "private sensor details",
                            })
                        ),
                        storage: Effect.sync(() => ({ scope: "filesystem", availableBytes })),
                    },
                });
                const status = yield* replica.usage;
                expect(status.capacity).toEqual({
                    memory: undefined,
                    memoryError: "Memory estimate unavailable.",
                    storage: { scope: "filesystem", availableBytes: 2048 },
                    storageError: undefined,
                });
                expect(JSON.stringify(status)).not.toContain("private sensor details");
                availableBytes = 1024;
                expect((yield* replica.usage).capacity?.storage?.availableBytes).toBe(1024);
            })
        )
    );
});

test("named pins keep overlapping graphs across removal and resume every revision", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture();
                const options = { ...f, namespace: "plural-pins", ir, live: false };
                const firstScope = yield* Scope.make();
                let replica = yield* Scope.provide(makeReplica(options), firstScope);
                const folderA = { name: "folders", query: document("a") };
                const overlapping = { name: "favorites", query: document("a") };
                const folderB = { name: "folders", query: document("b") };
                yield* replica.demand.pins.update({ set: [folderA, overlapping, folderB] });
                const first = yield* replica.demand.pins.list;
                expect(first).toHaveLength(3);
                expect(first.every((row) => row.ready)).toBe(true);
                yield* replica.demand.pins.set(folderA);
                expect(
                    (yield* replica.demand.pins.list).find((row) => row.id === pinRecordKey(folderA))
                        ?.generation
                ).toBe(first.find((row) => row.id === pinRecordKey(folderA))?.generation);
                yield* replica.demand.pins.remove(pinRecordKey(folderA));
                yield* replica.collectGarbage({ minUnusedAgeMs: 0 });
                expect(yield* replica.get("Issue", "one")).toBeDefined();
                expect(yield* replica.get("Issue", "two")).toBeDefined();
                yield* Scope.close(firstScope, Exit.void);
                replica = yield* makeReplica(options);
                expect(yield* replica.demand.pins.list).toHaveLength(2);
                yield* replica.demand.pins.clear("folders");
                yield* replica.collectGarbage({ minUnusedAgeMs: 0 });
                expect(yield* replica.get("Issue", "one")).toBeDefined();
                expect(yield* replica.get("Issue", "two")).toBeUndefined();
                yield* replica.demand.pins.clear("favorites");
                yield* replica.collectGarbage({ minUnusedAgeMs: 0 });
                expect(yield* replica.get("Issue", "one")).toBeUndefined();
                expect(yield* replica.demand.pins.list).toEqual([]);
            })
        )
    );
});

test("named downloads resume from offline intent in a one-shot background sync", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture();
                yield* f.network.set(false);
                const options = { ...f, namespace: "plural-background", ir, live: false };
                const scope = yield* Scope.make();
                let replica = yield* Scope.provide(makeReplica(options), scope);
                yield* replica.demand.pins.set({ name: "folders", query: document("a") });
                expect(yield* replica.demand.pins.list).toMatchObject([{ ready: false }]);
                yield* Scope.close(scope, Exit.void);
                replica = yield* makeReplica(options);
                yield* f.network.set(true);
                yield* replica.syncOnce;
                expect(yield* replica.demand.pins.list).toMatchObject([{ ready: true }]);
                expect(yield* replica.get("Issue", "one")).toBeDefined();
            })
        )
    );
});

test("overlapping named downloads retain shared bytes until the last owner is removed", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture();
                const blobs = yield* makeBlobStorage({
                    namespace: "plural-bytes",
                    tables: f.tables,
                    bytes: new MemoryBlobBytesStore(),
                });
                const ranges: unknown[] = [];
                const content = new Blob(["shared bytes"]);
                const replica = yield* makeReplica({
                    ...f,
                    namespace: "plural-bytes",
                    ir,
                    live: false,
                    blobs,
                    attachments: {
                        read: (_, range) =>
                            Effect.sync(() => {
                                ranges.push(range);
                                const { offset = 0, length = content.size } = range ?? {};
                                return {
                                    ...byteSource(content.slice(offset, offset + length)),
                                    totalSize: content.size,
                                };
                            }),
                    },
                });
                yield* replica.attachments.blob({
                    attachment: { id: "file-a" },
                    range: { offset: 2, length: 5 },
                });
                const a = { name: "folders", query: document("a"), attachments: "all" as const };
                const b = { ...a, name: "favorites" };
                yield* replica.demand.pins.update({ set: [a, b] });
                expect(ranges).toEqual([
                    { offset: 2, length: 5 },
                    { offset: 0, length: 2 },
                    { offset: 7, length: 5 },
                ]);
                const complete = yield* blobs.read("file-a");
                expect(yield* Effect.promise(() => complete!.text())).toBe("shared bytes");
                yield* replica.demand.pins.remove(pinRecordKey(a));
                yield* replica.collectGarbage({ minUnusedAgeMs: 0 });
                expect(yield* blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 })).toBe(0);
                expect(yield* replica.demand.pins.list).toMatchObject([{ name: "favorites", ready: true }]);
                yield* replica.demand.pins.remove(pinRecordKey(b));
                yield* replica.collectGarbage({ minUnusedAgeMs: 0 });
                expect(yield* blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 })).toBeGreaterThan(0);
            })
        )
    );
});

test("a plural pin update validates all intents atomically before acquisition", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture();
                const replica = yield* makeReplica({ ...f, namespace: "plural-invalid", ir, live: false });
                const result = yield* Effect.result(
                    replica.demand.pins.update({
                        set: [
                            { name: "folders", query: document("a") },
                            {
                                name: "invalid",
                                query: {
                                    select: [
                                        q.sub("bad", {
                                            from: { source: { objectType: "Missing" }, binding: "bad" },
                                            select: [],
                                        }),
                                    ],
                                },
                            },
                        ],
                    })
                );
                expect(result._tag).toBe("Failure");
                expect(yield* replica.demand.pins.list).toEqual([]);
                expect(f.loads).toEqual([]);
            })
        )
    );
});

test("opening a replica releases a download left by the removed single-pin API", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture();
                const namespace = "legacy-head";
                const table = (...parts: string[]) =>
                    Table.make<Record<string, unknown>>({
                        name: JSON.stringify(["replica", namespace, ...parts]),
                    });
                // The removed API stored its one download as the "head" query pin.
                const legacyScope = yield* Scope.make();
                yield* Scope.provide(
                    Effect.gen(function* () {
                        const engine = yield* makeReplicaKernel({
                            ...f,
                            namespace,
                            ir,
                            execute: () => Effect.void,
                            startSync: false,
                        });
                        const legacy = yield* makeQueryPin({
                            ...f,
                            engine,
                            namespace,
                            ir,
                            live: false,
                            id: "head",
                        });
                        yield* legacy.setPin(document("a"));
                        expect(yield* legacy.pinStatus).toMatchObject({ ready: true });
                    }),
                    legacyScope
                );
                yield* Scope.close(legacyScope, Exit.void);
                expect(yield* f.tables.get(table("query-pin"), "head")).toBeDefined();
                expect((yield* f.tables.query(table("pin-members", "head"))).length).toBeGreaterThan(0);
                expect((yield* f.tables.query(table("pins"))).length).toBeGreaterThan(0);

                const replica = yield* makeReplica({ ...f, namespace, ir, live: false });
                expect(yield* f.tables.get(table("query-pin"), "head")).toBeUndefined();
                expect(yield* f.tables.query(table("pin-members", "head"))).toEqual([]);
                expect(yield* f.tables.query(table("pins"))).toEqual([]);
                // Nothing lists or retains the legacy download any more.
                expect(yield* replica.demand.pins.list).toEqual([]);
                yield* replica.collectGarbage({ minUnusedAgeMs: 0 });
                expect(yield* replica.get("Issue", "one")).toBeUndefined();
                expect(yield* replica.get("Project", "a")).toBeUndefined();

                // Named downloads still work on the same storage.
                yield* replica.demand.pins.set({ name: "folders", query: document("b") });
                expect(yield* replica.demand.pins.list).toMatchObject([{ name: "folders", ready: true }]);
                yield* replica.collectGarbage({ minUnusedAgeMs: 0 });
                expect(yield* replica.get("Issue", "two")).toBeDefined();
                expect(yield* replica.get("Issue", "one")).toBeUndefined();
                expect(yield* f.tables.get(table("query-pin"), "head")).toBeUndefined();
            })
        )
    );
});

// Replacing a single pin's query in place (the previous graph kept until the new one is
// ready, cancelled acquisitions, newer intent during cleanup) is covered on `makeQueryPin`
// in pinReplacement.test.ts. Named downloads replace by adding the new one first.
test("a named download keeps its graph across offline replacement intent, restart and clear", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture();
                const options = { ...f, namespace: "pins", ir, live: false };
                const firstScope = yield* Scope.make();
                let replica = yield* Scope.provide(makeReplica(options), firstScope);
                const a = { name: "folders", query: document("a") };
                const b = { name: "folders", query: document("b") };
                const c = { name: "folders", query: document("c") };
                yield* replica.demand.pins.set(a);
                expect(yield* replica.demand.pins.list).toMatchObject([{ id: pinRecordKey(a), ready: true }]);
                yield* f.network.set(false);
                yield* replica.demand.pins.set(b);
                yield* replica.demand.pins.set(c);
                const offline = yield* replica.demand.pins.list;
                expect(offline).toHaveLength(3);
                expect(offline.find((row) => row.id === pinRecordKey(a))).toMatchObject({ ready: true });
                for (const pending of [b, c])
                    expect(offline.find((row) => row.id === pinRecordKey(pending))).toMatchObject({
                        query: pending.query,
                        ready: false,
                    });
                yield* replica.collectGarbage({ minUnusedAgeMs: 0 });
                expect(yield* replica.get("Issue", "one")).toBeDefined();
                yield* Scope.close(firstScope, Exit.void);
                replica = yield* makeReplica(options);
                expect(
                    (yield* replica.demand.pins.list).find((row) => row.id === pinRecordKey(a))
                ).toMatchObject({ ready: true });
                yield* replica.collectGarbage({ minUnusedAgeMs: 0 });
                expect(yield* replica.get("Issue", "one")).toBeDefined();
                yield* f.network.set(true);
                yield* replica.syncOnce;
                expect((yield* replica.demand.pins.list).every((row) => row.ready && !row.error)).toBe(true);
                // Replace: the new downloads are ready, so the old ones can go.
                yield* replica.demand.pins.update({ remove: [pinRecordKey(a), pinRecordKey(b)] });
                expect(yield* replica.demand.pins.list).toMatchObject([{ id: pinRecordKey(c), ready: true }]);
                yield* replica.collectGarbage({ minUnusedAgeMs: 0 });
                expect(yield* replica.get("Issue", "one")).toBeUndefined();
                expect(yield* replica.get("Issue", "two")).toBeUndefined();
                expect(yield* replica.get("Project", "c")).toBeDefined();
                yield* replica.demand.pins.clear("folders");
                yield* replica.collectGarbage({ minUnusedAgeMs: 0 });
                expect(yield* replica.get("Project", "c")).toBeUndefined();
                expect(yield* replica.demand.pins.list).toEqual([]);
            })
        )
    );
});

test("refreshing an unchanged named download graph preserves its membership rows", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture();
                const roots = Table.make({ name: JSON.stringify(["replica", "stable-pins", "pins"]) });
                const state = Table.make({ name: JSON.stringify(["replica", "stable-pins", "query-pin"]) });
                let writes = 0;
                let installs = 0;
                const tables: typeof f.tables = {
                    ...f.tables,
                    transaction: (body) =>
                        f.tables.transaction((tx) =>
                            body({
                                ...tx,
                                put: (table, key, value) => {
                                    if (table.name === roots.name) writes++;
                                    if (table.name === state.name) installs++;
                                    return tx.put(table, key, value);
                                },
                                delete: (table, key) => {
                                    if (table.name === roots.name) writes++;
                                    return tx.delete(table, key);
                                },
                                clear: (table) => {
                                    if (table.name === roots.name) writes++;
                                    return tx.clear(table);
                                },
                            })
                        ),
                };
                const replica = yield* makeReplica({
                    ...f,
                    tables,
                    namespace: "stable-pins",
                    ir,
                    live: false,
                });
                const a = { name: "folders", query: document("a") };
                yield* replica.demand.pins.set(a);
                const before = yield* tables.query(roots);
                expect(before.length).toBeGreaterThan(0);
                writes = 0;
                installs = 0;
                // Setting the same download again is not a new revision.
                yield* replica.demand.pins.set(a);
                expect(writes).toBe(0);
                // A content edit reinstalls the graph without changing its membership.
                f.data.Issue = f.data.Issue!.map((issue) =>
                    issue.id === "one" ? { ...issue, file: { id: "file-b" } } : issue
                );
                yield* replica.revalidate;
                expect(installs).toBeGreaterThan(0);
                expect(yield* replica.get("Issue", "one")).toMatchObject({ file: { id: "file-b" } });
                expect(writes).toBe(0);
                expect(yield* tables.query(roots)).toEqual(before);
                expect(yield* replica.demand.pins.list).toMatchObject([{ ready: true }]);
                yield* replica.demand.pins.update({
                    set: [{ name: "folders", query: document("b") }],
                    remove: [pinRecordKey(a)],
                });
                expect(writes).toBeGreaterThan(0);
                yield* replica.collectGarbage({ minUnusedAgeMs: 0 });
                expect(yield* replica.get("Issue", "one")).toBeUndefined();
                expect(yield* replica.get("Issue", "two")).toBeDefined();
            })
        )
    );
});

test.each(["none", "id", "all"] as const)(
    "attachment bytes are opt-in and retain whole objects with %s field selections",
    async (fields) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const f = yield* fixture();
                    const blobs = yield* makeBlobStorage({
                        namespace: "pin-blobs",
                        tables: f.tables,
                        bytes: new MemoryBlobBytesStore(),
                    });
                    let downloads = 0;
                    const replica = yield* makeReplica({
                        ...f,
                        namespace: "pin-bytes",
                        ir,
                        live: false,
                        blobs,
                        attachments: {
                            read: () =>
                                Effect.sync(() => {
                                    downloads++;
                                    return byteSource(new Blob(["content"]));
                                }),
                        },
                    });
                    const rows = { name: "files", query: document("a", fields) };
                    yield* replica.demand.pins.set(rows);
                    expect(downloads).toBe(0);
                    expect(yield* replica.get("Issue", "one")).toMatchObject({
                        id: "one",
                        project: "a",
                        file: { id: "file-a" },
                    });
                    // Opting into bytes is a new download; it replaces the rows-only one.
                    yield* replica.demand.pins.update({
                        set: [{ ...rows, attachments: "all" }],
                        remove: [pinRecordKey(rows)],
                    });
                    expect(downloads).toBe(1);
                    expect(yield* replica.demand.pins.list).toMatchObject([
                        { name: "files", ready: true, attachments: "all" },
                    ]);
                    expect(yield* blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 })).toBe(0);
                    yield* replica.demand.pins.clear("files");
                    yield* replica.collectGarbage({ minUnusedAgeMs: 0 });
                    expect(yield* blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 })).toBeGreaterThan(
                        0
                    );
                })
            )
        );
    }
);

test("removing a pending named download cancels its acquisition and cannot install the obsolete graph", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture();
                const entered = yield* Deferred.make<void>();
                const interrupted = yield* Deferred.make<void>();
                const replica = yield* makeReplica({
                    ...f,
                    namespace: "pin-cancel",
                    // Release is under test: no idle retention.
                    demand: { idleRetentionMs: 0 },
                    ir,
                    cache: { objects: false },
                    backend: {
                        ...f.backend,
                        execute: (requestDocument, requestSettings) => {
                            if (requestSettings?.coverage)
                                return coverageSelection(requestDocument, requestSettings).pipe(
                                    Effect.flatMap((request) => {
                                        return Effect.flatMap(compileObjectSubset(ir, request), (subset) =>
                                            JSON.stringify(subset.query).includes('"b"')
                                                ? Deferred.succeed(entered, undefined).pipe(
                                                      Effect.andThen(Effect.never),
                                                      Effect.onInterrupt(() =>
                                                          Deferred.succeed(interrupted, undefined)
                                                      )
                                                  )
                                                : readObjects(f.backend, request)
                                        );
                                    }),
                                    Effect.map((snapshot) => objectResult(snapshot))
                                );
                            return f.backend.execute(requestDocument, requestSettings);
                        },
                    },
                });
                const b = { name: "folders", query: document("b") };
                const c = { name: "folders", query: document("c") };
                yield* replica.demand.pins.set(b);
                yield* Deferred.await(entered);
                yield* replica.demand.pins.update({ set: [c], remove: [pinRecordKey(b)] });
                yield* Deferred.await(interrupted);
                yield* replica.syncOnce;
                expect(yield* replica.demand.pins.list).toMatchObject([
                    { id: pinRecordKey(c), query: document("c"), ready: true },
                ]);
                yield* replica.demand.pins.clear("folders");
            })
        )
    );
});

it.effect("incomplete pin coverage stays pending beyond five seconds and resumes on notification", () =>
    Effect.scoped(
        Effect.gen(function* () {
            const f = yield* fixture();
            const engine = yield* makeReplicaKernel({
                ...f,
                namespace: "pin-pending",
                ir,
                execute: () => Effect.void,
                startSync: false,
                objectCacheGc: false,
            });
            const updates = yield* PubSub.sliding<void>(1);
            const waiting = yield* Deferred.make<void>();
            let complete = false;
            // Reproduce a persisted failure from the former coverage deadline.
            yield* f.tables.put(
                Table.make({ name: JSON.stringify(["replica", "pin-pending", "query-pin"]) }),
                "head",
                {
                    desired: { query: document("a"), generation: "existing" },
                    error: { kind: "Unavailable", message: "Waiting for coverage" },
                }
            );
            const pin = yield* makeQueryPin({
                ...f,
                namespace: "pin-pending",
                ir,
                live: true,
                engine: {
                    ...engine,
                    demand: () => Effect.void,
                    syncSubset: () => Effect.void,
                    hasCoverage: () => Effect.succeed(complete),
                    snapshotSubset: () =>
                        Deferred.succeed(waiting, undefined).pipe(Effect.as({ complete, rows: [] })),
                    subscribeChanges: Effect.map(PubSub.subscribe(updates), Stream.fromSubscription),
                    visibleChanges: Effect.succeed(Stream.never),
                },
            });
            yield* Deferred.await(waiting);
            yield* TestClock.adjust(60_000);
            expect(yield* pin.pinStatus).toMatchObject({ ready: false, error: undefined });
            complete = true;
            yield* PubSub.publish(updates, undefined);
            yield* pin.refresh;
            expect(yield* pin.pinStatus).toMatchObject({ ready: true, error: undefined });
        })
    )
);

it.live.prop(
    "pinned membership agrees with finite entity recomputation across varied correlations",
    [Schema.Array(Schema.Literals(["a", "b", "c"])).check(Schema.isMaxLength(12))],
    ([projects]) =>
        Effect.gen(function* () {
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const f = yield* fixture();
                    f.data.Issue = projects.map((project, index) => ({ id: String(index), project }));
                    const owner = yield* Scope.make();
                    let replica = yield* Scope.provide(
                        makeReplica({ ...f, namespace: "pin-oracle", ir, live: false }),
                        owner
                    );
                    const query: QueryDocument = {
                        select: [
                            ...document("a").select,
                            q.sub("other", {
                                from: { source: { objectType: "Issue" }, binding: "i" },
                                where: q.eq(q.field("i", "project"), q.literal("b")),
                                select: [q.selectField("id", q.field("i", "id"))],
                            }),
                        ],
                    };
                    const oracle = yield* executeQuery(query, {
                        reader: {
                            ir,
                            loadSubset: (type, scan) =>
                                Effect.map(
                                    readObjects(f.backend, objectSubset(type, scan)),
                                    (snapshot) => snapshot.rows
                                ),
                        },
                        mode: "entity",
                        strategy: "reference",
                    });
                    yield* replica.demand.pins.set({ name: "oracle", query });
                    expect(yield* replica.demand.pins.list).toMatchObject([{ ready: true }]);
                    // Reopen without restoring volatile leases, then compare durable membership.
                    yield* Scope.close(owner, Exit.void);
                    replica = yield* makeReplica({ ...f, namespace: "pin-oracle", ir, live: false });
                    yield* replica.collectGarbage({ minUnusedAgeMs: 0 });
                    for (const [type, values] of Object.entries(f.data))
                        for (const value of values)
                            expect(Boolean(yield* replica.get(type, value.id as string))).toBe(
                                oracle.entities.some(
                                    (entity) => entity.objectType === type && entity.key === value.id
                                )
                            );
                    for (const entity of oracle.entities)
                        expect(yield* replica.get(entity.objectType, entity.key)).toEqual(entity.value);
                    yield* replica.demand.pins.clear("oracle");
                    yield* replica.collectGarbage({ minUnusedAgeMs: 0 });
                    for (const entity of oracle.entities)
                        expect(yield* replica.get(entity.objectType, entity.key)).toBeUndefined();
                })
            );
        }),
    { arbitrary: { runs: 25 }, timeout: 60_000 }
);

test("coverage age and one-shot mode do not create a hidden polling or outbox lifetime", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture();
                let watches = 0;
                const replica = yield* makeReplica({
                    ...f,
                    namespace: "freshness",
                    ir,
                    live: false,
                    demand: { refresh: { maxCoverageAgeMs: 60_000 } },
                    backend: {
                        ...f.backend,
                        watch: () => {
                            watches++;
                            return Effect.succeed(Stream.never);
                        },
                    },
                });
                const subset = { from: { source: { objectType: "Project" }, binding: "p" } };
                yield* Effect.scoped(replica.demand.acquire(subset));
                expect(f.loads).toHaveLength(1);
                yield* TestClock.adjust(59_999);
                yield* Effect.scoped(replica.demand.acquire(subset));
                expect(f.loads).toHaveLength(1);
                yield* TestClock.adjust(1);
                yield* Effect.scoped(replica.demand.acquire(subset));
                expect(f.loads).toHaveLength(2);
                expect(watches).toBe(0);
                expect(
                    yield* Effect.result(replica.outbox.enqueue({ id: "no", name: "none", parameters: {} }))
                ).toMatchObject({ _tag: "Failure", failure: { kind: "InvalidConfiguration" } });
                expect(Object.keys(replica)).not.toContain("openClient");
                expect(Object.keys(replica)).not.toContain("loadSubset");
            })
        ).pipe(Effect.provide(TestClock.layer()))
    );
});

test.each(["committed", "speculative", "snapshot"] as const)(
    "%s delivery updates pinned hierarchical membership",
    async (kind) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const authority = yield* ownedFixture({
                        namespace: "authority",
                        ir,
                        tables: yield* Memory.make(),
                        mutators: {},
                    });
                    yield* authority.storage.transaction((tx) =>
                        Effect.gen(function* () {
                            yield* tx.put("Project", { id: "a" });
                            yield* tx.put("Issue", { id: "one", project: "a" });
                            yield* tx.put("Issue", { id: "two", project: "b" });
                        })
                    );
                    const tables = yield* Memory.make();
                    const parent =
                        kind !== "committed"
                            ? yield* makeReplica({
                                  namespace: "parent",
                                  ir,
                                  tables: yield* Memory.make(),
                                  backend: authority,
                                  cache: { objects: false },
                              })
                            : undefined;
                    const replica = yield* makeReplica({
                        namespace: "membership",
                        ir,
                        tables,
                        cache: { objects: false },
                        backend: parent
                            ? {
                                  ...authority,
                                  ...testSessions({
                                      ...sessions(parent),
                                      openDelivery: (session, view, policy, resume) =>
                                          sessions(parent).openDelivery!(
                                              session,
                                              view,
                                              { ...policy, snapshotOnly: kind === "snapshot" },
                                              resume
                                          ),
                                  }),
                              }
                            : authority,
                    });
                    const members = Table.make<{ objectType: string; key: string }>({
                        name: JSON.stringify(["replica", "membership", "pins"]),
                    });
                    const waitMembers = (ids: readonly string[]) =>
                        Effect.gen(function* () {
                            for (;;) {
                                const current = (yield* tables.query(members))
                                    .filter((row) => row.value.objectType === "Issue")
                                    .map((row) => row.value.key)
                                    .sort();
                                if (JSON.stringify(current) === JSON.stringify(ids)) return;
                                yield* Effect.sleep(5);
                            }
                        }).pipe(Effect.timeout(3_000));
                    yield* replica.demand.pins.set({ name: "project", query: document("a") });
                    yield* waitMembers(["one"]);
                    yield* authority.storage.transaction((tx) =>
                        Effect.gen(function* () {
                            yield* tx.put("Issue", { id: "one", project: "b" });
                            yield* tx.put("Issue", { id: "two", project: "a" });
                        })
                    );
                    yield* waitMembers(["two"]);
                    // Readiness is reported to the download list after the install commits.
                    yield* replica.demand.pins.changes.pipe(
                        Stream.filter((rows) => rows.length === 1 && rows.every((row) => row.ready)),
                        Stream.runHead,
                        Effect.timeout(3_000)
                    );
                    expect(yield* replica.demand.pins.list).toMatchObject([{ name: "project", ready: true }]);
                    yield* replica.demand.pins.clear("project");
                })
            )
        );
    }
);

test("caller refresh settings override adapter recommendations while healthy watches keep coverage current", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture();
                const replica = yield* makeReplica({
                    ...f,
                    namespace: "refresh-defaults",
                    ir,
                    cache: { objects: false },
                    demand: { refresh: { pollIntervalMs: false, maxCoverageAgeMs: 2_000, maxStaleAgeMs: 0 } },
                    backend: {
                        ...f.backend,
                        refresh: () => ({ pollIntervalMs: 100, maxCoverageAgeMs: 100 }),
                    },
                });
                const subset = { from: { source: { objectType: "Project" }, binding: "p" } };
                yield* Effect.scoped(replica.demand.acquire(subset, { resultType: "complete" }));
                yield* TestClock.adjust(1_000);
                yield* Effect.scoped(replica.demand.acquire(subset, { resultType: "complete" }));
                expect(f.loads).toHaveLength(1);
                yield* TestClock.adjust(1_000);
                yield* Effect.scoped(replica.demand.acquire(subset, { resultType: "complete" }));
                expect(f.loads).toHaveLength(2);
                const watched = yield* makeReplica({
                    ...f,
                    namespace: "watched-age",
                    ir,
                    cache: { objects: false },
                    demand: { refresh: { maxCoverageAgeMs: 0 } },
                    backend: { ...f.backend, watch: () => Effect.succeed(Stream.never) },
                });
                const owner = yield* Scope.make();
                yield* Scope.provide(watched.demand.acquire(subset, { resultType: "complete" }), owner);
                const loads = f.loads.length;
                yield* TestClock.adjust(60_000);
                yield* Scope.provide(watched.demand.acquire(subset, { resultType: "complete" }), owner);
                expect(f.loads).toHaveLength(loads);
                yield* Scope.close(owner, Exit.void);
            })
        ).pipe(Effect.provide(TestClock.layer()))
    );
});

test("invalid entity projections/options do not replace a named download", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture();
                const replica = yield* makeReplica({ ...f, namespace: "pin-validation", ir, live: false });
                const query: QueryDocument = {
                    select: [
                        q.sub("issues", {
                            from: { source: { objectType: "Issue" }, binding: "i" },
                            select: [q.selectField("id", q.field("i", "id"))],
                        }),
                    ],
                };
                const valid = { name: "issues", query };
                yield* replica.demand.pins.set(valid);
                expect(yield* replica.demand.pins.list).toMatchObject([{ ready: true }]);
                const invalid: QueryDocument = {
                    select: [
                        q.sub("issues", {
                            from: { source: { objectType: "Issue" }, binding: "i" },
                            select: [q.selectField("alias", q.field("i", "id"))],
                        }),
                    ],
                };
                // Replacing adds the new download and removes the old one in one update;
                // an invalid replacement must leave the old one in place.
                expect(
                    yield* Effect.result(
                        replica.demand.pins.update({
                            set: [{ name: "issues", query: invalid }],
                            remove: [pinRecordKey(valid)],
                        })
                    )
                ).toMatchObject({ _tag: "Failure", failure: { kind: "InvalidRequest" } });
                expect(
                    yield* Effect.result(
                        replica.demand.pins.update({
                            set: [{ ...valid, attachments: "other" } as never],
                            remove: [pinRecordKey(valid)],
                        })
                    )
                ).toMatchObject({ _tag: "Failure", failure: { kind: "InvalidRequest" } });
                expect(yield* replica.demand.pins.list).toMatchObject([
                    { id: pinRecordKey(valid), query, ready: true },
                ]);
                // The download's graph is still retained, not only its record.
                yield* replica.syncOnce;
                yield* replica.collectGarbage({ minUnusedAgeMs: 0 });
                expect(yield* replica.get("Issue", "one")).toBeDefined();
                expect(yield* replica.demand.pins.list).toMatchObject([{ ready: true }]);
            })
        )
    );
});

test("offset demand loads a prefix once and pins retain it for local evaluation after restart", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture();
                f.data.Issue = [
                    { id: "a", project: "a" },
                    { id: "b", project: "a" },
                    { id: "c", project: "a" },
                ];
                const owner = yield* Scope.make();
                let replica = yield* Scope.provide(
                    makeReplica({
                        ...f,
                        namespace: "pin-offset",
                        ir,
                        live: false,
                    }),
                    owner
                );
                const subset = {
                    from: { source: { objectType: "Issue" }, binding: "i" },
                    orderBy: [{ expression: q.field("i", "id") }],
                    page: { offset: 1, limit: 1 },
                };
                yield* Effect.scoped(replica.demand.acquire(subset));
                expect((yield* replica.readSubset(subset)).map((row) => row.key)).toEqual(["b"]);
                // A prefix of two leaves room for two spare rows under the default factor.
                expect(f.loads[0]?.query).toMatchObject({ offset: 0, limit: 4 });
                yield* replica.demand.pins.set({
                    name: "page",
                    query: {
                        select: [
                            q.sub("issues", { ...subset, select: [q.selectField("id", q.field("i", "id"))] }),
                        ],
                    },
                });
                expect(yield* replica.demand.pins.list).toMatchObject([{ ready: true }]);
                yield* Scope.close(owner, Exit.void);
                replica = yield* makeReplica({
                    ...f,
                    namespace: "pin-offset",
                    ir,
                    live: false,
                });
                yield* replica.collectGarbage({ minUnusedAgeMs: 0 });
                expect((yield* replica.readSubset(subset)).map((row) => row.key)).toEqual(["b"]);
                yield* replica.demand.pins.clear("page");
                yield* replica.collectGarbage({ minUnusedAgeMs: 0 });
                expect(yield* replica.readSubset(subset)).toEqual([]);
            })
        )
    );
});

test("object cache budgets override age but never evict the pinned graph", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture();
                const replica = yield* makeReplica({
                    ...f,
                    namespace: "budget-pins",
                    ir,
                    live: false,
                    cache: { objects: { maxBytes: 1, targetBytes: 0 } },
                });
                yield* Effect.scoped(
                    replica.demand.acquire({ from: { source: { objectType: "Project" }, binding: "p" } })
                );
                yield* replica.demand.pins.set({ name: "project", query: document("a") });
                expect(yield* replica.demand.pins.list).toMatchObject([{ ready: true }]);
                yield* replica.collectGarbage();
                expect(yield* replica.get("Project", "a")).toBeDefined();
                expect(yield* replica.get("Project", "b")).toBeUndefined();
                expect((yield* replica.usage).cache.objects.bytes).toBeGreaterThan(1);
                yield* replica.demand.pins.clear("project");
                yield* replica.collectGarbage();
                expect((yield* replica.usage).cache.objects.bytes).toBe(0);
            })
        )
    );
});

test("cache pressure releases idle demand before reclaiming its rows", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture();
                const replica = yield* makeReplica({
                    ...f,
                    namespace: "budget-idle",
                    ir,
                    live: false,
                    demand: { idleRetentionMs: 60_000 },
                    cache: { objects: { maxBytes: 1, targetBytes: 0 } },
                });
                yield* Effect.scoped(
                    replica.demand.acquire({ from: { source: { objectType: "Project" }, binding: "p" } })
                );
                expect((yield* replica.status.get).demands).toHaveLength(1);
                yield* replica.collectGarbage();
                expect((yield* replica.status.get).demands).toEqual([]);
                expect((yield* replica.usage).cache.objects.bytes).toBe(0);
            })
        )
    );
});

test("a definition reset clears only the changed type, and downloads drop and reinstall just its rows", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture();
                const options = { ...f, namespace: "reset-named-pins", ir, live: false };
                const table = (...parts: string[]) =>
                    Table.make<{ objectType?: string; owners?: string[] }>({
                        name: JSON.stringify(["replica", "reset-named-pins", ...parts]),
                    });
                const cached = (type: string) => f.tables.query(table(`base:${type}`));
                // Each named pin keeps its members in its own table, keyed like its state row.
                const members = Effect.gen(function* () {
                    const byType: Record<string, number> = {};
                    for (const { key } of yield* f.tables.query(table("query-pin")))
                        for (const member of yield* f.tables.query(table("pin-members", String(key))))
                            byType[member.value.objectType!] = (byType[member.value.objectType!] ?? 0) + 1;
                    return byType;
                });
                const owned = Effect.map(f.tables.query(table("pins")), (rows) =>
                    rows.map((row) => row.value.objectType)
                );
                const scope = yield* Scope.make();
                const original = yield* Scope.provide(makeReplica(options), scope);
                yield* original.demand.pins.set({ name: "folders", query: document("a") });
                yield* original.syncOnce;
                expect(yield* original.demand.pins.list).toMatchObject([{ name: "folders", ready: true }]);
                const issues = yield* cached("Issue");
                expect(issues.length).toBeGreaterThan(0);
                expect((yield* cached("Project")).length).toBeGreaterThan(0);
                const before = yield* members;
                expect(before.Project).toBeGreaterThan(0);
                expect(before.Issue).toBeGreaterThan(0);
                yield* Scope.close(scope, Exit.void);

                // An action-only change caches no rows differently: nothing is cleared.
                const withAction: OntologyIR = {
                    ...ir,
                    actionTypes: [{ name: "archive", displayName: "Archive", parameters: [] }],
                };
                yield* f.network.set(false);
                yield* Effect.scoped(
                    Effect.gen(function* () {
                        const reopened = yield* makeReplica({
                            ...options,
                            ir: withAction,
                            onDefinitionChange: "reset",
                        });
                        expect(yield* reopened.demand.pins.list).toMatchObject([
                            { name: "folders", ready: true },
                        ]);
                        expect(yield* cached("Project")).not.toEqual([]);
                        expect(yield* members).toEqual(before);
                    })
                );

                // A property added to Project clears Project only.
                const changed: OntologyIR = {
                    ...withAction,
                    objectTypes: ir.objectTypes.map((type) =>
                        type.name === "Project"
                            ? {
                                  ...type,
                                  properties: [
                                      ...type.properties,
                                      {
                                          name: "title",
                                          displayName: "Title",
                                          type: Type.optional({ type: Type.string({}) }),
                                      },
                                  ],
                              }
                            : type
                    ),
                };
                expect(yield* Effect.result(makeReplica({ ...options, ir: changed }))).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "SchemaMismatch" },
                });
                const reset = yield* makeReplica({ ...options, ir: changed, onDefinitionChange: "reset" });
                // Still wanted, but no longer fully installed: its Project rows are gone.
                expect(yield* reset.demand.pins.list).toMatchObject([{ name: "folders", ready: false }]);
                expect(yield* cached("Project")).toEqual([]);
                expect(yield* cached("Issue")).toEqual(issues);
                // Membership and the shared ownership rows lose exactly the cleared type, so no
                // member outlives the rows and owners it referred to.
                expect(yield* members).toEqual({ Issue: before.Issue });
                expect(new Set(yield* owned)).toEqual(new Set(["Issue"]));
                yield* f.network.set(true);
                yield* reset.syncOnce;
                expect(yield* reset.demand.pins.list).toMatchObject([{ name: "folders", ready: true }]);
                // Installed again locally, not just readable through the backend.
                expect((yield* cached("Project")).length).toBeGreaterThan(0);
                expect(yield* members).toEqual(before);
                expect(yield* reset.get("Issue", "one")).toBeDefined();
            })
        )
    );
});

test("a named value type that no object type reaches changes no cached rows", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture();
                const options = { ...f, namespace: "reset-shared", ir, live: false };
                const cached = (type: string) =>
                    f.tables.query(
                        Table.make({ name: JSON.stringify(["replica", "reset-shared", `base:${type}`]) })
                    );
                const scope = yield* Scope.make();
                const original = yield* Scope.provide(makeReplica(options), scope);
                yield* original.demand.pins.set({ name: "folders", query: document("a") });
                yield* original.syncOnce;
                expect((yield* cached("Issue")).length).toBeGreaterThan(0);
                yield* Scope.close(scope, Exit.void);
                const changed: OntologyIR = {
                    ...ir,
                    types: [{ name: "Unused", type: Type.string({}) }],
                };
                yield* f.network.set(false);
                const reset = yield* makeReplica({ ...options, ir: changed, onDefinitionChange: "reset" });
                // Only a type whose properties reach a changed value type is reset.
                expect((yield* cached("Issue")).length).toBeGreaterThan(0);
                expect(yield* reset.demand.pins.list).toMatchObject([{ name: "folders", ready: true }]);
            })
        )
    );
});

test("after a definition reset, a download whose query no longer fits reports an error instead of installing", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture();
                const options = { ...f, namespace: "reset-invalid-pin", ir, live: false };
                const scope = yield* Scope.make();
                const original = yield* Scope.provide(makeReplica(options), scope);
                yield* original.demand.pins.set({ name: "files", query: document("a", "all") });
                yield* original.syncOnce;
                expect(yield* original.demand.pins.list).toMatchObject([{ name: "files", ready: true }]);
                yield* Scope.close(scope, Exit.void);

                // The new definition drops the property the download selects.
                const changed: OntologyIR = {
                    ...ir,
                    objectTypes: ir.objectTypes.map((type) =>
                        type.name === "Issue"
                            ? {
                                  ...type,
                                  properties: type.properties.filter((property) => property.name !== "file"),
                              }
                            : type
                    ),
                };
                const reset = yield* makeReplica({ ...options, ir: changed, onDefinitionChange: "reset" });
                yield* reset.syncOnce.pipe(Effect.ignore);
                const [pin] = yield* reset.demand.pins.list;
                expect(pin).toMatchObject({ name: "files", ready: false });
                expect(pin?.error).toMatchObject({ kind: "InvalidRequest" });
            })
        )
    );
});

test("downloads that share rows of a reset type regain shared ownership, across a second restart", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture();
                const options = { ...f, namespace: "reset-shared-owners", ir, live: false };
                const owners = Effect.map(
                    f.tables.get(
                        Table.make<{ owners?: string[] }>({
                            name: JSON.stringify(["replica", "reset-shared-owners", "pins"]),
                        }),
                        JSON.stringify(["Issue", "one"])
                    ),
                    (row) => new Set(row?.owners ?? [])
                );
                const first = { name: "folders", query: document("a") };
                const second = { name: "favorites", query: document("a") };
                const both = new Set([pinRecordKey(first), pinRecordKey(second)]);
                yield* Effect.scoped(
                    Effect.gen(function* () {
                        const replica = yield* makeReplica(options);
                        yield* replica.demand.pins.update({ set: [first, second] });
                        yield* replica.syncOnce;
                        expect((yield* replica.demand.pins.list).every((pin) => pin.ready)).toBe(true);
                    })
                );
                expect(yield* owners).toEqual(both);
                const changed: OntologyIR = {
                    ...ir,
                    objectTypes: ir.objectTypes.map((type) =>
                        type.name === "Issue"
                            ? {
                                  ...type,
                                  properties: [
                                      ...type.properties,
                                      {
                                          name: "note",
                                          displayName: "Note",
                                          type: Type.optional({ type: Type.string({}) }),
                                      },
                                  ],
                              }
                            : type
                    ),
                };
                for (let launch = 0; launch < 2; launch++)
                    yield* Effect.scoped(
                        Effect.gen(function* () {
                            const replica = yield* makeReplica({
                                ...options,
                                ir: changed,
                                onDefinitionChange: "reset",
                            });
                            yield* replica.syncOnce;
                            expect((yield* replica.demand.pins.list).every((pin) => pin.ready)).toBe(true);
                            expect(yield* owners).toEqual(both);
                            if (launch === 1) {
                                yield* replica.demand.pins.remove(pinRecordKey(first));
                                expect(yield* owners).toEqual(new Set([pinRecordKey(second)]));
                            }
                        })
                    );
            })
        )
    );
});

it.effect("a relationship pin retains its witnesses, rechecks new keys and reopens offline", () =>
    Effect.gen(function* () {
        const f = yield* fixture();
        f.data.Project = Array.from({ length: 512 }, (_, n) => ({ id: "p" + n }));
        // The first page of issues references no project, so the plan reads projects first.
        f.data.Issue = [
            ...Array.from({ length: 20 }, (_, n) => ({
                id: `a${String(n).padStart(2, "0")}`,
                project: "absent",
            })),
            { id: "one", project: "p49" },
            { id: "other", project: "absent" },
        ];
        let groups = 0;
        const backend: OntologyBackendService = {
            ...f.backend,
            execute: (requestDocument, requestSettings) => {
                if (requestSettings?.coverage) return f.backend.execute(requestDocument, requestSettings);
                return (() => {
                    return Effect.sync(() => {
                        groups++;
                        return { groups: [{ key: "p49" }, { key: "absent" }] };
                    });
                })().pipe(Effect.map((data) => ({ data })));
            },
        };
        const query: QueryDocument = {
            select: [
                q.sub("issues", {
                    from: { source: { objectType: "Issue" }, binding: "i" },
                    where: q.exists({
                        from: { source: q.related(q.local("i"), "project"), binding: "p" },
                        select: [],
                    }),
                    select: [],
                }),
            ],
        };
        const options = { ...f, backend, namespace: "relationship-pin", ir, live: false };
        const scope = yield* Scope.make();
        const replica = yield* Scope.provide(makeReplica(options), scope);
        yield* replica.demand.pins.set({ name: "linked", query });
        const [first] = yield* replica.demand.pins.list;
        expect(first).toMatchObject({ ready: true, query });
        expect(groups).toBe(1);
        expect(
            f.loads.filter((s) => s.objectType === "Project").every((s) => (s.query?.limit ?? Infinity) < 64)
        ).toBe(true);
        yield* replica.collectGarbage({ minUnusedAgeMs: 0 });
        expect(yield* replica.get("Project", "p49")).toBeDefined();
        expect(yield* replica.get("Project", "p500")).toBeUndefined();
        expect(yield* replica.get("Issue", "one")).toBeDefined();
        expect(yield* replica.get("Issue", "other")).toBeUndefined();
        // So is the probe of issues that chose the plan, so that it can be chosen again offline.
        expect(yield* replica.get("Issue", "a00")).toBeDefined();

        f.data.Issue.push({ id: "two", project: "p500" });
        yield* replica.revalidate;
        yield* replica.collectGarbage({ minUnusedAgeMs: 0 });
        expect(yield* replica.get("Issue", "two")).toBeDefined();
        expect(yield* replica.get("Project", "p500")).toBeDefined();
        expect(yield* replica.demand.pins.list).toMatchObject([
            { ready: true, generation: first!.generation },
        ]);
        yield* Scope.close(scope, Exit.void);
        yield* f.network.set(false);
        const before = groups;
        const reopened = yield* makeReplica(options);
        expect(yield* reopened.demand.pins.list).toMatchObject([
            { ready: true, generation: first!.generation },
        ]);
        expect(yield* reopened.get("Issue", "two")).toBeDefined();
        expect(yield* reopened.get("Project", "p500")).toBeDefined();
        expect(groups).toBe(before);
    })
);

const contentFixture = Effect.fnUntraced(function* (idleRetentionMs = 0) {
    const f = yield* fixture();
    f.data.Issue![1]!.file = { id: "file-b" };
    const blobs = yield* makeBlobStorage({
        namespace: "pieces",
        tables: f.tables,
        bytes: new MemoryBlobBytesStore(),
    });
    const calls: unknown[] = [];
    const unavailable = new Set<string>();
    const replica = yield* makeReplica({
        ...f,
        ir,
        namespace: "content",
        demand: { idleRetentionMs },
        blobs,
        live: false,
        attachments: {
            read: (file, range) =>
                Effect.gen(function* () {
                    calls.push([file.id, range]);
                    if (unavailable.has(file.id))
                        return yield* new BackendError({
                            kind: "Forbidden",
                            retryable: false,
                            operation: "read",
                            message: "Cannot download " + file.id,
                        });
                    const { offset = 0, length = 8 } = range ?? {};
                    return {
                        ...byteSource(new Blob(["abcdefgh"]).slice(offset, offset + length)),
                        totalSize: 8,
                    };
                }),
        },
    });
    return { blobs, replica, calls, data: f.data, unavailable };
});
const issues = queryBuilder<{
    objectTypes: { Issue: { primaryKey: "id"; properties: { id: string; file?: attachment } } };
    actionTypes: {};
    functions: {};
}>();
const headerQuery = compileQuery(
    issues
        .from({ i: "Issue" })
        .orderBy(({ i }) => i.id)
        .limit(1)
        .select(({ i }) => ({ header: ensureContent(slice(i.file, { offset: 1, length: 3 })) }))
).document;

it.effect("pins keep metadata available offline without fetching file contents", () =>
    Effect.gen(function* () {
        const f = yield* fixture();
        const blobs = yield* makeBlobStorage({
            namespace: "facts",
            tables: f.tables,
            bytes: new MemoryBlobBytesStore(),
        });
        const calls: string[] = [];
        const replica = yield* makeReplica({
            ...f,
            ir,
            namespace: "meta",
            blobs,
            live: false,
            attachments: {
                read: () => Effect.die("unexpected byte read"),
                metadata: (file) =>
                    Effect.sync(() => {
                        calls.push(file.id);
                        return { size: 42 };
                    }),
            },
        });
        const query = compileQuery(
            issues
                .from({ i: "Issue" })
                .where(({ i }) => eq(metadata(i.file).size, 42))
                .select(({ i }) => ({ size: metadata(i.file).size }))
        ).document;
        yield* replica.demand.pins.set({ name: "facts", query });
        expect(yield* replica.query(query, { readFrom: "local" })).toMatchObject({ result: [{ size: 42 }] });
        expect(calls).toEqual(["file-a"]);
        const names = compileQuery(
            issues.from({ i: "Issue" }).select(({ i }) => ({ fileName: metadata(i.file).name }))
        ).document;
        yield* replica.demand.pins.set({ name: "missing", query: names });
        expect(calls).toEqual(["file-a", "file-a"]);
        expect(yield* blobs.usage).toBe(0);
    })
);
it.effect("content pins and local live reads share only the selected bytes after paging", () =>
    Effect.gen(function* () {
        const { blobs, replica, calls } = yield* contentFixture();
        yield* replica.demand.pins.set({ name: "headers", query: headerQuery });
        expect(calls).toEqual([["file-a", { offset: 1, length: 3 }]]);
        expect(yield* blobs.usage).toBe(3);
        expect(yield* blobs.read("file-a")).toBeUndefined();
        expect(yield* blobs.collectGarbage({ olderThanMs: 0, maxBytes: 0 })).toBe(0);
        const result = yield* replica.query(headerQuery, { readFrom: "local" });
        expect(result).toMatchObject({
            result: [{ header: { attachment: { id: "file-a" }, range: { offset: 1, length: 3 } } }],
        });
        const full = compileQuery(
            issues.from({ i: "Issue" }).select(({ i }) => ({ file: ensureContent(i.file) }))
        ).document;
        const miss = yield* Effect.result(replica.query(full, { readFrom: "local" }));
        expect(miss).toMatchObject({ _tag: "Failure", failure: { kind: "Unavailable" } });
        expect(calls).toHaveLength(1);
        yield* replica.demand.pins.clear("headers");
        expect(yield* blobs.collectGarbage({ olderThanMs: 0, maxBytes: 0 })).toBeGreaterThan(0);
    })
);

it.effect("conditional content obeys the chosen branch even when both arms return the same name", () =>
    Effect.gen(function* () {
        const { replica, calls } = yield* contentFixture();
        const query = {
            select: [
                q.sub("projects", {
                    from: { source: { objectType: "Project" }, binding: "p" },
                    select: [
                        q.sub("issues", {
                            from: { source: q.related(q.local("p"), "issues"), binding: "i" },
                            select: [
                                q.selectCase({
                                    branches: [
                                        {
                                            condition: q.eq(q.field("i", "id"), q.literal("two")),
                                            select: [
                                                q.selectField("file", q.field("i", "file"), {
                                                    ensureContent: true,
                                                }),
                                            ],
                                        },
                                    ],
                                    else: [q.selectField("file", q.field("i", "file"))],
                                }),
                            ],
                        }),
                    ],
                }),
            ],
        };
        const result = yield* replica.query(query);
        expect(result).toMatchObject({
            projects: [
                { issues: [{ file: { id: "file-a" } }] },
                { issues: [{ file: { id: "file-b" } }] },
                { issues: [] },
            ],
        });
        expect(calls).toEqual([["file-b", undefined]]);
        yield* replica.demand.pins.set({ name: "conditional", query });
        expect(calls).toHaveLength(1);
        expect(yield* replica.query(query, { readFrom: "replica", waitFor: "complete" })).toEqual(result);
    })
);

it.effect("replica pulls finish the cache fill before publishing the first page", () =>
    Effect.gen(function* () {
        const { replica, calls, blobs } = yield* contentFixture();
        yield* replica.query(headerQuery, { readFrom: "replica", waitFor: "complete" });
        expect(yield* blobs.usage).toBe(3);
        expect(calls).toEqual([["file-a", { offset: 1, length: 3 }]]);
    })
);

it.effect("live content follows changed rows, concurrent consumers and demand idle retention", () =>
    Effect.gen(function* () {
        const { blobs, replica, calls, data } = yield* contentFixture(100);
        const open = Effect.fnUntraced(function* () {
            const scope = yield* Scope.fork(yield* Effect.scope);
            const next = yield* Scope.provide(
                Stream.toPull(replica.liveQuery(headerQuery, { readFrom: "replica", waitFor: "complete" })),
                scope
            );
            yield* next;
            return { next, close: Scope.close(scope, Exit.void) };
        });
        const evict = blobs.collectGarbage({ olderThanMs: 0, maxBytes: 0 });
        const first = yield* open();
        const second = yield* open();
        yield* first.close;
        yield* TestClock.adjust(101);
        expect(yield* evict).toBe(0);
        expect(calls).toHaveLength(1);
        data.Issue = [data.Issue![1]!];
        yield* replica.revalidate;
        for (let i = 0; i < 8 && calls.length < 2; i++) yield* second.next;
        expect(calls).toEqual([
            ["file-a", { offset: 1, length: 3 }],
            ["file-b", { offset: 1, length: 3 }],
        ]);
        expect(yield* evict).toBe(0);
        yield* TestClock.adjust(101);
        expect(yield* evict).toBe(1);
        expect(yield* blobs.usage).toBe(3);
        yield* second.close;
        expect(yield* evict).toBe(0);
        yield* TestClock.adjust(101);
        expect(yield* evict).toBe(1);
        expect(yield* blobs.usage).toBe(0);
    })
);

it.effect("an empty slice at EOF can be pinned without claiming the whole file", () =>
    Effect.gen(function* () {
        const { blobs, replica, calls } = yield* contentFixture();
        const query = compileQuery(
            issues
                .from({ i: "Issue" })
                .orderBy(({ i }) => i.id)
                .limit(1)
                .select(({ i }) => ({ tail: ensureContent(slice(i.file, { offset: 8, length: 5 })) }))
        ).document;
        yield* replica.demand.pins.set({ name: "tail", query });
        expect(calls).toEqual([["file-a", { offset: 8, length: 5 }]]);
        expect(yield* blobs.usage).toBe(0);
        expect(yield* blobs.read("file-a")).toBeUndefined();
        yield* replica.query(query, { readFrom: "local" });
        expect(calls).toHaveLength(1);
    })
);

it.effect("a pin and a live view retain only their union, then give back the expired window", () =>
    Effect.gen(function* () {
        const { blobs, replica, calls } = yield* contentFixture(100);
        yield* blobs.cache("file-a", new Blob(["abcdefgh"]));
        yield* replica.demand.pins.set({ name: "header", query: headerQuery });
        const body = compileQuery(
            issues
                .from({ i: "Issue" })
                .orderBy(({ i }) => i.id)
                .limit(1)
                .select(({ i }) => ({ body: ensureContent(slice(i.file, { offset: 3, length: 4 })) }))
        ).document;
        const scope = yield* Scope.fork(yield* Effect.scope);
        const next = yield* Scope.provide(
            Stream.toPull(replica.liveQuery(body, { readFrom: "local" })),
            scope
        );
        yield* next;
        const evict = blobs.collectGarbage({ olderThanMs: 0, maxBytes: 0 });
        expect(yield* evict).toBe(1);
        expect(yield* blobs.usage).toBe(6);
        yield* Scope.close(scope, Exit.void);
        expect(yield* evict).toBe(0);
        yield* TestClock.adjust(101);
        expect(yield* evict).toBe(1);
        expect(yield* blobs.usage).toBe(3);
        yield* replica.query(headerQuery, { readFrom: "local" });
        expect(yield* Effect.result(replica.query(body, { readFrom: "local" }))).toMatchObject({
            _tag: "Failure",
            failure: { kind: "Unavailable" },
        });
        expect(calls).toEqual([]);
        yield* replica.demand.pins.clear("header");
        // The local snapshot above also acquired the header for the idle window.
        expect(yield* evict).toBe(0);
        yield* TestClock.adjust(101);
        yield* evict;
        expect(yield* blobs.usage).toBe(0);
    })
);

it.effect("named sources scope identical attachment IDs to the selecting replica", () =>
    Effect.gen(function* () {
        const a = yield* contentFixture();
        const b = yield* contentFixture();
        const named = queryBuilder<{
            objectTypes: { Issue: { primaryKey: "id"; properties: { id: string; file?: attachment } } };
            functions: {};
            actionTypes: {};
        }>("other");
        const projection = compileQuery(
            issues
                .from({ i: "Issue" })
                .limit(1)
                .select(({ i }) => ({
                    header: ensureContent(slice(i.file, { offset: 2, length: 3 })),
                    match: named
                        .from({ j: "Issue" })
                        .where(({ j }) => eq(j.id, i.id))
                        .select(({ j }) => ({
                            header: ensureContent(slice(j.file, { offset: 2, length: 3 })),
                            original: ensureContent(slice(i.file, { offset: 2, length: 3 })),
                        }))
                        .first(),
                }))
        ).document;
        const sources = { other: b.replica };
        const expected = [["file-a", { offset: 2, length: 3 }]];
        const result = yield* a.replica.query(projection, {
            sources,
            readFrom: "replica",
            waitFor: "complete",
        });
        expect(a.calls).toEqual(expected);
        expect(b.calls).toEqual(expected);
        expect(yield* a.blobs.usage).toBe(3);
        expect(yield* b.blobs.usage).toBe(3);
        expect(yield* a.replica.query(projection, { sources })).toEqual(result);
        expect(yield* a.replica.query(projection, { sources, readFrom: "local" })).toEqual(result);
        expect(a.calls).toEqual(expected);
        expect(b.calls).toEqual(expected);
    })
);

const crossPin: import("./systemOntology.js").PinWrite = {
    name: "saved",
    query: {
        select: [
            q.sub("projects", {
                from: { source: { objectType: "Project" }, binding: "p" },
                where: q.exists({
                    from: { source: { objectType: "Issue", ontology: "local" }, binding: "i" },
                    where: q.eq(q.field("i", "project"), q.field("p", "id")),
                }),
                select: [q.selectField("id", q.field("p", "id"))],
            }),
        ],
    },
};
it.effect("a durable pin follows another replica's complete selection and resumes without its process", () =>
    Effect.gen(function* () {
        const a = yield* contentFixture();
        const b = yield* contentFixture();
        const sources = { local: b.replica };
        const pin = followPin(a.replica, crossPin, sources);
        const ready = yield* Stream.runHead(
            Stream.filter(pin, (s) => s.keys.get("a") === "ready" && s.keys.get("b") === "ready")
        );
        expect(ready._tag).toBe("Some");
        const records = a.replica.demand.pins.list;
        const before = yield* records;
        expect(before).toHaveLength(1);
        expect(before[0]!.inputs).toEqual({ ids: ["a", "b"] });
        expect(JSON.stringify(before)).not.toContain('"Issue"');
        // A fresh process can derive a different set from regular local objects.
        b.data.Issue = [
            { id: "one", project: "a" },
            { id: "two", project: "missing" },
            { id: "three", project: "a" },
        ];
        const next = yield* reconcilePin(a.replica, crossPin, sources);
        expect([...next.keys]).toEqual([
            ["a", "ready"],
            ["missing", "pending"],
        ]);
        const settled = yield* reconcilePin(a.replica, crossPin, sources);
        expect([...settled.keys]).toEqual([
            ["a", "ready"],
            ["missing", "missing"],
        ]);
        expect(yield* records).toHaveLength(1);
        expect(yield* Effect.isFailure(reconcilePin(a.replica, crossPin, {}))).toBe(true);
        expect(
            yield* Effect.isFailure(reconcilePin(a.replica, { ...crossPin, query: document("a") }, sources))
        ).toBe(true);
        expect(yield* records).toHaveLength(1);
        b.data.Issue = [];
        expect((yield* reconcilePin(a.replica, crossPin, sources)).keys.size).toBe(0);
        expect(yield* records).toEqual([]);
    })
);

const projectsFrom = (where: import("@party-stack/ontology-spec").Expression) => ({
    name: "saved",
    attachments: "all" as const,
    query: {
        select: [
            q.sub("projects", {
                from: { source: { objectType: "Project" }, binding: "p" },
                where,
                select: [
                    q.sub("issues", {
                        from: { source: q.related(q.local("p"), "issues"), binding: "child" },
                        select: [],
                    }),
                ],
            }),
        ],
    },
});
const choice = (where: import("@party-stack/ontology-spec").Expression, ontology = "local") =>
    q.exists({ from: { source: { objectType: "Issue", ontology }, binding: "i" }, where });

it.effect("a joined pin unions selected keys and isolates errors in nested downloads during rollback", () =>
    Effect.gen(function* () {
        const target = yield* contentFixture();
        const source = yield* contentFixture();
        target.unavailable.add("file-b");
        const id = q.field("p", "id");
        const current = q.field("i", "id");
        const next = q.field("i", "project");
        const selection = projectsFrom(
            choice(
                q.and(
                    q.ne(next, q.literal("removed")),
                    q.or(q.eq(current, id), q.and(q.ne(next, q.literal("none")), q.eq(id, next)))
                )
            )
        );
        const sync = reconcilePin(
            target.replica,
            selection,
            { local: source.replica },
            { readiness: "perRoot" }
        );
        const inventory = target.replica.demand.pins.list;
        source.data.Issue = [
            { id: "a", project: "b" },
            { id: "c", project: "removed" },
        ];
        expect([...(yield* sync).keys]).toEqual([
            ["a", "pending"],
            ["b", "pending"],
        ]);
        const failed = yield* sync;
        expect([...failed.keys]).toEqual([
            ["a", "ready"],
            ["b", "failed"],
        ]);
        expect([...failed.errors.keys()]).toEqual(["b"]);
        const original = (yield* inventory).find((r) => r.inputs.id === "a")!;
        expect(original.ready).toBe(true);
        expect(JSON.stringify(original.query)).not.toContain('"ontology":"local"');

        // Another root, and a covered miss, settle while b still fails.
        source.data.Issue = [
            { id: "a", project: "b" },
            { id: "c", project: "a" },
            { id: "missing", project: "none" },
        ];
        yield* sync;
        expect([...(yield* sync).keys]).toEqual([
            ["a", "ready"],
            ["b", "failed"],
            ["c", "ready"],
            ["missing", "missing"],
        ]);
        expect(yield* inventory).toHaveLength(4);
        source.data.Issue = [{ id: "a", project: "a" }];
        const rollback = yield* sync;
        expect([...rollback.keys]).toEqual([["a", "ready"]]);
        expect(rollback.errors.size).toBe(0);
        expect(yield* inventory).toEqual([original]);
        expect(target.calls.filter((call) => Array.isArray(call) && call[0] === "file-a")).toHaveLength(1);
        source.data.Issue = [{ id: "a", project: "removed" }];
        expect((yield* sync).keys.size).toBe(0);
        expect(yield* inventory).toEqual([]);
    })
);

it.effect(
    "every arm of a joined pin must prove a positive equality from one source before replacing demand",
    () =>
        Effect.gen(function* () {
            const { replica } = yield* contentFixture();
            const source = yield* contentFixture();
            source.data.Issue = [
                { id: "a", project: "b" },
                { id: "b", project: "c" },
            ];
            const sources = { local: source.replica, other: source.replica };
            const id = q.field("p", "id");
            const current = q.eq(id, q.field("i", "id"));
            const next = q.eq(q.field("i", "project"), id);
            const valid = projectsFrom(q.and(q.ne(id, q.literal("b")), q.or(choice(current), choice(next))));
            const sync = reconcilePin(replica, valid, sources);
            yield* sync;
            expect([...(yield* sync).keys]).toEqual([
                ["a", "ready"],
                ["b", "missing"],
                ["c", "ready"],
            ]);
            const before = yield* replica.demand.pins.list;
            expect(before.map((p) => p.inputs)).toEqual([{ ids: ["a", "b", "c"] }]);
            for (const invalid of [
                q.or(choice(current), choice(next, "other")),
                choice(q.or(current, q.not(next))),
                choice(q.or(current, q.eq(q.field("i", "id"), q.literal("a")))),
                q.or(choice(current), q.eq(id, q.literal("a"))),
            ])
                expect(yield* Effect.isFailure(reconcilePin(replica, projectsFrom(invalid), sources))).toBe(
                    true
                );
            expect(yield* replica.demand.pins.list).toEqual(before);
        })
);
