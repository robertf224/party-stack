import { it } from "@effect/vitest";
import { BackendError, makeOntologyBackend } from "@party-stack/ontology-backend";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { executeQuery } from "@party-stack/ontology-backend/query";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { o, type OntologyIR } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { makeBlobStorage, byteSource, digestBytesSync } from "@party-stack/ontology-storage/blobs";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Table } from "@party-stack/ontology-storage/tables";
import { makeNetworkConnectivity, MemoryBlobBytesStore, RuntimeError } from "@party-stack/runtime";
import { Effect, Exit, Option, Scope, Stream, Deferred, Schema, PubSub } from "effect";
import { TestClock } from "effect/testing";
import { Temporal } from "temporal-polyfill";
import { expect, test } from "vitest";
import { makeReplicaKernel } from "./engine.js";
import { replicaStateSource } from "./infrastructure.js";
import { makeQueryPin } from "./pins.js";
import { makeReplica } from "./service.js";
import { pinDefinitionKey, pinRecordKey } from "./systemOntology.js";
import type { PinInstallation, PinObserver, PinProgress } from "./pinObservers.js";
import type { ReplicaPins } from "./systemControl.js";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { OwnedBackendService } from "@party-stack/ontology-backend/owned";
import type { CompiledSubset } from "@party-stack/ontology-backend/subset";
import type { QueryDocument } from "@party-stack/ontology-spec";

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
            properties: [{ name: "id", displayName: "Id", type: o.string({}) }],
        },
        {
            name: "Issue",
            displayName: "Issue",
            pluralDisplayName: "Issues",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "Id", type: o.string({}) },
                { name: "project", displayName: "Project", type: o.string({}) },
                { name: "file", displayName: "File", type: o.optional({ type: o.attachment({}) }) },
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
        loadSubset: (request) =>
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
                let downloads = 0;
                const replica = yield* makeReplica({
                    ...f,
                    namespace: "plural-bytes",
                    ir,
                    live: false,
                    blobs,
                    attachments: {
                        read: () =>
                            Effect.sync(() => {
                                downloads++;
                                return byteSource(new Blob(["shared bytes"]));
                            }),
                    },
                });
                const a = { name: "folders", query: document("a"), attachments: "all" as const };
                const b = { ...a, name: "favorites" };
                yield* replica.demand.pins.update({ set: [a, b] });
                expect(downloads).toBe(1);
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

it.effect("named downloads accept missing and date literals in opaque query parameters", () =>
    Effect.gen(function* () {
        const f = yield* fixture();
        const replica = yield* makeReplica({ ...f, namespace: "typed-pins", ir, live: false });
        const day = Temporal.PlainDate.from("2026-05-02");
        const writes = [
            q.eq(q.field("i", "file"), q.literal(undefined)),
            q.eq(q.literal(day), q.literal(day)),
        ].map((where) => ({
            name: "issues",
            query: {
                select: [
                    q.sub("issues", {
                        from: { source: { objectType: "Issue" }, binding: "i" },
                        where,
                        select: [],
                    }),
                ],
            },
        }));
        yield* replica.demand.pins.update({ set: writes });
        const stored = yield* replica.demand.pins.list;
        expect(stored.map((row) => row.id).sort()).toEqual(writes.map(pinRecordKey).sort());
        for (const row of stored) {
            expect(row.ready).toBe(true);
            expect(pinRecordKey(row)).toBe(row.id);
        }
    })
);

/** Observe one download until the test ends. */
const observe = (pins: ReplicaPins, id: string, observer: PinObserver) =>
    Effect.forkScoped(Effect.andThen(pins.observe(id, observer), Effect.never));

it.effect("opening downloads leaves an unrecognized system schema untouched", () =>
    Effect.gen(function* () {
        const f = yield* fixture();
        const namespace = "unknown-system-schema";
        const system = JSON.stringify(["replica", namespace, "system-control"]);
        const stamp = Table.make<{ signature: string }>({
            name: JSON.stringify(["ontology", system, "model"]),
        });
        const future = { signature: "future-schema" };
        yield* f.tables.put(stamp, "definition", future);
        const opened = yield* Effect.result(
            Effect.flatMap(
                makeReplica({ ...f, namespace, ir, live: false }),
                (replica) => replica.demand.pins.list
            )
        );
        expect(opened).toMatchObject({ _tag: "Failure", failure: { kind: "SchemaMismatch" } });
        expect(yield* f.tables.get(stamp, "definition")).toEqual(future);
    })
);

it.effect("a version supersedes lower versions of its name, and an earlier release cannot restore one", () =>
    Effect.gen(function* () {
        const f = yield* fixture();
        const replica = yield* makeReplica({ ...f, namespace: "versions", ir, live: false });
        const { pins } = replica.demand;
        const ids = Effect.map(pins.list, (rows) => rows.map((row) => row.id).sort());
        const first = { name: "project", query: document("a") };
        const second = { name: "project", query: document("b") };
        const other = { name: "other", query: document("a") };
        // Unversioned revisions coexist, under the keys they had before versions existed.
        const identity = Table.make<unknown>({ name: "pin-identity" });
        expect(pinDefinitionKey(first)).toBe(
            digestBytesSync(
                new TextEncoder().encode(identity.encode({ query: first.query, attachments: "none" }))
            )
        );
        yield* pins.update({ set: [first, second, other] });
        expect(yield* ids).toEqual([first, second, other].map(pinRecordKey).sort());

        const upgraded = { ...first, version: 2 };
        expect(pinRecordKey(upgraded)).not.toBe(pinRecordKey(first));
        yield* pins.set(upgraded);
        expect(yield* ids).toEqual([upgraded, other].map(pinRecordKey).sort());
        expect((yield* pins.list).find((row) => row.name === "project")).toMatchObject({
            version: 2,
            ready: true,
        });
        // The superseded revision's rows are released with it.
        yield* replica.collectGarbage({ minUnusedAgeMs: 0 });
        expect(yield* replica.get("Issue", "two")).toBeUndefined();
        expect(yield* replica.get("Issue", "one")).toBeDefined();

        // A client of an earlier release writes older versions; a revision of the same version
        // coexists.
        const revision = { ...second, version: 2 };
        yield* pins.update({ set: [first, { ...second, version: 1 }, revision] });
        expect(yield* ids).toEqual([upgraded, revision, other].map(pinRecordKey).sort());
        // The highest version in one update wins.
        const latest = { ...first, version: 4 };
        yield* pins.update({ set: [latest, { ...first, version: 3 }] });
        expect(yield* ids).toEqual([latest, other].map(pinRecordKey).sort());
        const invalid = yield* Effect.flip(pins.set({ ...first, version: 1.5 }));
        expect(invalid.kind).toBe("InvalidRequest");
        const highest = { ...first, version: Number.MAX_SAFE_INTEGER };
        yield* pins.set(highest);
        expect((yield* pins.list).find((row) => row.name === "project")).toMatchObject({
            version: highest.version,
            ready: true,
        });
        expect((yield* Effect.flip(pins.set({ ...first, version: highest.version + 1 }))).kind).toBe(
            "InvalidRequest"
        );
    })
);

it.effect("an owner removes downloads a saved version supersedes before it restores any", () =>
    Effect.gen(function* () {
        const f = yield* fixture();
        const options = { ...f, namespace: "restore-versions", ir, live: false };
        const scope = yield* Scope.make();
        const previous = yield* Scope.provide(makeReplica(options), scope);
        const old = { name: "project", query: document("a") };
        const current = { name: "project", query: document("b") };
        const unrelated = { name: "other", query: document("c") };
        yield* previous.demand.pins.update({ set: [old, current, unrelated] });
        // An earlier release sharing this storage saved a version without removing older ones.
        const backend = (yield* previous.demand.pins.backend) as OwnedBackendService;
        yield* backend.storage.transaction((tx) =>
            tx.patch("Pin", pinRecordKey(current), [{ path: ["version"], value: 2 }])
        );
        yield* Scope.close(scope, Exit.void);
        f.loads.length = 0;
        const reopened = yield* makeReplica({ ...options, demand: { refresh: { maxCoverageAgeMs: 0 } } });
        yield* reopened.revalidate;
        expect((yield* reopened.demand.pins.list).map((row) => row.id).sort()).toEqual(
            [current, unrelated].map(pinRecordKey).sort()
        );
        expect(f.loads.some((load) => JSON.stringify(load.query).includes('"a"'))).toBe(false);
        yield* reopened.collectGarbage({ minUnusedAgeMs: 0 });
        expect(yield* reopened.get("Issue", "one")).toBeUndefined();
        expect(yield* reopened.get("Issue", "two")).toBeDefined();
    })
);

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

it.effect("live pins share the replica's load slots and count a repeated attachment once per graph", () =>
    Effect.gen(function* () {
        const f = yield* fixture();
        f.data.Issue = ["x", "x", "y", "z", "x", "q", "r"].map((id, index) => ({
            id: String(index),
            project: index < 4 ? "a" : "b",
            file: { id },
        }));
        const bytes = new MemoryBlobBytesStore();
        const blobs = yield* makeBlobStorage({
            namespace: "shared-files",
            tables: f.tables,
            bytes: Object.assign(bytes, {
                localUri: (key: string) =>
                    Effect.succeed(bytes.blobs.has(key) ? "file:///cache/" + key : undefined),
            }),
        });
        const installed: PinInstallation[] = [];
        const transfers: string[] = [];
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const progress: PinProgress[] = [];
        let active = 0;
        let peak = 0;
        const {
            demand: { pins },
        } = yield* makeReplica({
            ...f,
            ir,
            namespace: "shared",
            blobs,
            // Two background slots, and one for reads.
            demand: { maxConcurrentLoads: 3 },
            attachments: {
                read: (file) =>
                    Effect.gen(function* () {
                        transfers.push(file.id);
                        peak = Math.max(peak, ++active);
                        yield* Effect.addFinalizer(() =>
                            Effect.sync(() => {
                                active--;
                            })
                        );
                        if (active === 2) yield* Deferred.succeed(entered, undefined);
                        yield* Deferred.await(release);
                        return byteSource(new Blob([file.id]));
                    }),
            },
        });
        const writes = ["a", "b"].map((key) => ({
            name: key,
            query: document(key),
            attachments: "all" as const,
        }));
        const observer: PinObserver = {
            onInstalled: (event) => {
                installed.push(event);
                throw new Error("Preview observer disconnected");
            },
            countResults: ({ projects }) => (Array.isArray(projects) ? projects.length : undefined),
            onProgress: (event) => {
                progress.push(event);
                if (event.downloaded === 0) throw new Error("observer disconnected");
            },
        };
        for (const write of writes) yield* observe(pins, pinRecordKey(write), observer);
        yield* pins.update({ set: writes });
        yield* Deferred.await(entered);
        expect(active).toBe(2);
        expect(installed).toEqual([]);
        expect((yield* pins.list).every((row) => !row.ready)).toBe(true);
        const readyCount = (count: number) =>
            pins.changes.pipe(
                Stream.filter((rows) => rows.length === count && rows.every((row) => row.ready)),
                Stream.runHead
            );
        yield* TestClock.adjust(2000);
        yield* Deferred.succeed(release, undefined);
        yield* readyCount(2);
        const rows = yield* pins.list;
        expect(rows).toHaveLength(2);
        for (const { id, generation, ready, name } of rows) {
            expect(ready).toBe(true);
            const events = installed.filter((event) => event.id === id && event.generation === generation);
            expect(events).toHaveLength(1);
            const { files, localUri } = events[0]!;
            expect([...files.keys()].sort()).toEqual(name === "a" ? ["x", "y", "z"] : ["q", "r", "x"]);
            expect(files.get("x")).toMatchObject({ id: "x" });
            expect(yield* localUri("x")).toBe("file:///cache/" + (yield* blobs.metadata("x"))!.byteKey);
            expect(yield* localUri(name === "a" ? "q" : "y")).toBeUndefined();
            const updates = progress.filter((event) => event.id === id && event.generation === generation);
            const counts = { id, generation, results: 1, files: 3 };
            expect(updates[0]).toEqual({ ...counts, downloaded: 0, installed: false });
            expect(updates.at(-1)).toEqual({ ...counts, downloaded: 3, installed: true });
            expect(updates.filter((event) => event.installed)).toHaveLength(1);
        }
        expect(progress.some((event) => !event.installed && event.downloaded > 0)).toBe(true);
        expect(peak).toBe(2);
        expect(transfers.sort()).toEqual(["q", "r", "x", "y", "z"]);
        expect(active).toBe(0);
        const cached = { ...writes[0]!, name: "cached" };
        const rowsOnly = { name: "rows", query: document("a") };
        yield* observe(pins, pinRecordKey(cached), observer);
        yield* observe(pins, pinRecordKey(rowsOnly), observer);
        yield* pins.update({ set: [cached, rowsOnly] });
        yield* readyCount(4);
        expect(transfers).toHaveLength(5);
        expect(installed.some(({ id }) => id === pinRecordKey(cached))).toBe(true);
        expect(installed.some(({ id }) => id === pinRecordKey(rowsOnly))).toBe(false);
    })
);

test("cancelling a pin releases its load slot and lets a peer retain the shared file", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const f = yield* fixture();
                const blobs = yield* makeBlobStorage({
                    namespace: "cancel-files",
                    tables: f.tables,
                    bytes: new MemoryBlobBytesStore(),
                });
                const entered = yield* Deferred.make<void>();
                const interrupted = yield* Deferred.make<void>();
                const installed: string[] = [];
                let reads = 0;
                const {
                    demand: { pins },
                } = yield* makeReplica({
                    ...f,
                    namespace: "cancel-files",
                    ir,
                    blobs,
                    // One background slot.
                    demand: { maxConcurrentLoads: 2 },
                    attachments: {
                        read: () =>
                            Effect.suspend(() =>
                                ++reads === 1
                                    ? Deferred.succeed(entered, undefined).pipe(
                                          Effect.andThen(Effect.never),
                                          Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined))
                                      )
                                    : Effect.succeed(byteSource(new Blob(["file"])))
                            ),
                    },
                });
                const first = { name: "first", query: document("a"), attachments: "all" as const };
                const second = { ...first, name: "second" };
                const onProgress = (event: PinProgress) => {
                    if (event.installed) installed.push(event.id);
                };
                for (const pin of [first, second]) yield* observe(pins, pinRecordKey(pin), { onProgress });
                yield* pins.set(first);
                yield* Deferred.await(entered);
                yield* pins.set(second);
                yield* pins.remove(pinRecordKey(first));
                yield* Deferred.await(interrupted);
                yield* pins.changes.pipe(
                    Stream.filter((rows) => rows.length === 1 && rows[0]!.ready),
                    Stream.runHead
                );
                expect(installed).toEqual([pinRecordKey(second)]);
                expect(reads).toBe(2);
                expect((yield* blobs.metadata("file-a"))?.byteKey).toBeDefined();
            })
        )
    );
});

it.effect.each([
    { live: true, retryable: true },
    { live: true, retryable: false },
    { live: false, retryable: true },
])("pin errors report automatic retries with live=$live and retryable=$retryable", ({ live, retryable }) =>
    Effect.gen(function* () {
        const f = yield* fixture();
        const blobs = yield* makeBlobStorage({
            namespace: "retry-files",
            tables: f.tables,
            bytes: new MemoryBlobBytesStore(),
        });
        const installed: string[] = [];
        let unavailable = true;
        const {
            demand: { pins },
        } = yield* makeReplica({
            ...f,
            ir,
            namespace: "retry-files",
            blobs,
            live,
            attachments: {
                read: () =>
                    unavailable
                        ? Effect.fail(
                              new BackendError({
                                  operation: "attachment.read",
                                  kind: retryable ? "Unavailable" : "Forbidden",
                                  message: "File unavailable",
                                  retryable,
                              })
                          )
                        : Effect.succeed(byteSource(new Blob(["file"]))),
            },
        });
        const write = { name: "files", query: document("a"), attachments: "all" as const };
        yield* observe(pins, pinRecordKey(write), { onInstalled: ({ id }) => installed.push(id) });
        yield* pins.set(write);
        const failed = yield* pins.changes.pipe(
            Stream.filter((rows) => !!rows[0]?.error),
            Stream.runHead
        );
        expect(Option.getOrThrow(failed)).toMatchObject([
            { ready: false, error: { retrying: live && retryable } },
        ]);
        expect(installed).toEqual([]);
        // A new visible revision can also wake any live pin, independently of the retry timer.
        if (!live || !retryable) return;
        unavailable = false;
        yield* TestClock.adjust(5000);
        const ready = yield* pins.changes.pipe(
            Stream.filter((rows) => !!rows[0]?.ready),
            Stream.runHead
        );
        expect(Option.getOrThrow(ready)[0]?.error).toBeUndefined();
        expect(installed).toEqual([pinRecordKey(write)]);
    })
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
                        loadSubset: (request) =>
                            Effect.flatMap(compileObjectSubset(ir, request), (subset) =>
                                JSON.stringify(subset.query).includes('"b"')
                                    ? Deferred.succeed(entered, undefined).pipe(
                                          Effect.andThen(Effect.never),
                                          Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined))
                                      )
                                    : f.backend.loadSubset(request)
                            ),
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
                                    f.backend.loadSubset(objectSubset(type, scan)),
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
    { arbitrary: { runs: 25 } }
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
                        watchSubset: () => {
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
                    const authority = yield* makeOwnedBackend({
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
                        ...(parent
                            ? {
                                  source: {
                                      ...replicaStateSource(parent),
                                      ...(kind === "snapshot" ? { subscribe: undefined } : {}),
                                  },
                              }
                            : { backend: authority }),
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
                    backend: { ...f.backend, watchSubset: () => Effect.succeed(Stream.never) },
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
                // The page's offset and limit, plus the replica's headroom (4 rows at least).
                expect(f.loads[0]?.query).toMatchObject({ offset: 0, limit: 6 });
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
                    actionTypes: [{ name: "archive", displayName: "Archive", parameters: [], logic: [] }],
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
                                          type: o.optional({ type: o.string({}) }),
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
                    types: [{ name: "Unused", type: o.string({}) }],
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
                                          type: o.optional({ type: o.string({}) }),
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
