import { makeOntologyBackend } from "@party-stack/ontology-backend";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { makeReplica, pinDefinitionKey, systemOntology } from "@party-stack/ontology-replica";
import { o, type OntologyIR } from "@party-stack/ontology-spec";
import { eq as typedEq, queryBuilder } from "@party-stack/ontology-spec/query";
import { field, selectField, sub, input, eq as queryEq } from "@party-stack/ontology-spec/query/ir";
import { MemoryRuntime, Runtimes, Runtime } from "@party-stack/runtime";
import { DbClient, queryOnce, eq } from "@tanstack/db";
import { Deferred, Effect, Exit, Scope } from "effect";
import { expect, expectTypeOf, test, vi } from "vite-plus/test";
import { createLiveOntology } from "./LiveOntology.js";
import { definePin, makeOntologyPins } from "./pins.js";
import type { PinInstallation, PinProgress } from "./pins.js";

const ir: OntologyIR = {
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
            properties: [{ name: "id", displayName: "Id", type: o.string({}) }],
        },
    ],
};
const document = {
    select: [
        sub("notes", {
            from: { source: { objectType: "Note" }, binding: "note" },
            select: [selectField("id", field("note", "id"))],
        }),
    ],
};

test("pin collections use ordinary optimistic replica writes before the owner confirms", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const runtimes = yield* Runtimes;
                const runtime = yield* runtimes.acquire({ owner: "device", namespace: "pin-sdk" });
                const source = makeOntologyBackend({
                    ir,
                    name: "notes",
                    sourceId: "notes",
                    supportsIdempotency: true,
                    loadSubset: () =>
                        Effect.succeed({ complete: true, rows: [{ key: "one", value: { id: "one" } }] }),
                    applyAction: () => Effect.die("Unexpected application action"),
                    executeFunction: () => Effect.void,
                });
                const owner = yield* makeReplica({
                    definition: { kind: "static", ir },
                    backend: source,
                }).pipe(Effect.provideService(Runtime, runtime));
                const backend = yield* owner.demand.pins.backend;
                const release = yield* Deferred.make<void>();
                let starts = 0;
                const delayed = {
                    ...backend,
                    applyAction: (request: Parameters<typeof backend.applyAction>[0]) =>
                        Effect.sync(() => {
                            starts++;
                        }).pipe(
                            Effect.andThen(Deferred.await(release)),
                            Effect.andThen(backend.applyAction(request))
                        ),
                };
                const dbClient = new DbClient();
                yield* Effect.addFinalizer(() => Effect.promise(() => dbClient.cleanup()));
                const { pins } = yield* makeOntologyPins({ backend: Effect.succeed(delayed), dbClient }).pipe(
                    Effect.provideService(Runtime, runtime)
                );
                const definition = definePin("allNotes", { query: document });
                const family = pins(definition);
                const subscription = family.collection.subscribeChanges(() => {}, {
                    includeInitialState: true,
                });
                yield* Effect.addFinalizer(() => Effect.sync(() => subscription.unsubscribe()));
                yield* Effect.promise(() => queryOnce((q) => q.from({ pin: family.collection })));
                let setting: Promise<void>;
                let removing: Promise<void>;
                yield* Effect.promise(async () => {
                    setting = family.set();
                    await vi.waitFor(() => {
                        expect(starts).toBe(1);
                        expect(family.collection.get(family.id())).toMatchObject({
                            ready: false,
                            name: "allNotes",
                        });
                    });
                    removing = family.remove();
                    await vi.waitFor(() => expect(family.collection.has(family.id())).toBe(false));
                });
                expect(yield* owner.demand.pins.list).toEqual([]);
                yield* Deferred.succeed(release, undefined);
                yield* Effect.promise(() => Promise.all([setting!, removing!]));
                expect(yield* owner.demand.pins.list).toEqual([]);
            })
        ).pipe(Effect.provide(Runtimes.layer(MemoryRuntime.layer)))
    );
});

test("descriptor input types and canonical identity do not need registration", () => {
    const folders = definePin<{ folderId: string }>("folder", { query: document });
    expectTypeOf(folders).toEqualTypeOf<import("./pins.js").PinDescriptor<{ folderId: string }>>();
    expect(folders.name).toBe("folder");
});

test("pins take typed queries, with the inputs they require", () => {
    const query = queryBuilder<{
        objectTypes: { Note: { id: string } };
        actionTypes: {};
        functions: {};
    }>();
    const notes = definePin("note", {
        attachments: "all",
        query: {
            note: query({ inputs: { noteId: o.string({}) } })
                .from({ note: "Note" })
                .where(({ note, $inputs }) => typedEq(note.id, $inputs.noteId)),
        },
    });
    expectTypeOf(notes).toEqualTypeOf<import("./pins.js").PinDescriptor<{ noteId: string }>>();
    expect(notes.query).toEqual({
        inputs: [{ name: "noteId", displayName: "noteId", type: o.string({}) }],
        select: [
            sub("note", {
                from: { source: { objectType: "Note" }, binding: "note" },
                where: queryEq(field("note", "id"), input("noteId")),
                select: [],
            }),
        ],
    });
    // Pins retain whole objects, so a query needs no selection.
    const all = definePin("all", { query: query.from({ note: "Note" }) });
    expectTypeOf(all).toEqualTypeOf<import("./pins.js").PinDescriptor<Record<string, never>>>();
});

test("applications can join typed pin inputs to objects and command the family without a hook", async () => {
    const backend = makeOntologyBackend({
        ir,
        name: "notes",
        sourceId: "notes",
        supportsIdempotency: true,
        loadSubset: () => Effect.succeed({ complete: true, rows: [{ key: "one", value: { id: "one" } }] }),
        applyAction: () => Effect.die("Unexpected application action"),
        executeFunction: () => Effect.void,
    });
    const ontology = await createLiveOntology({ ir, backend });
    const definition = definePin<{ noteId: string }>("notes", {
        query: {
            inputs: [{ name: "noteId", displayName: "Note", type: o.string({}) }],
            select: [
                sub("note", {
                    from: { source: { objectType: "Note" }, binding: "note" },
                    where: queryEq(field("note", "id"), input("noteId")),
                    select: [selectField("id", field("note", "id"))],
                }),
            ],
        },
    });
    const downloads = ontology.pins(definition);
    expectTypeOf(downloads.set).parameters.toEqualTypeOf<[inputs: { noteId: string }]>();
    const read = () =>
        queryOnce((q) =>
            q
                .from({ note: ontology.objects.Note! })
                .leftJoin({ pin: downloads.collection }, ({ note, pin }) => eq(note.id, pin.inputs.noteId))
                .select(({ note, pin }) => ({ id: note.id, pinId: pin.id, ready: pin.ready }))
        );
    try {
        expect(await read()).toMatchObject([{ id: "one", pinId: undefined }]);
        await downloads.set({ noteId: "one" });
        await vi.waitFor(async () =>
            expect(await read()).toMatchObject([
                { id: "one", pinId: downloads.id({ noteId: "one" }), ready: true },
            ])
        );
        await ontology.pins(definePin("other", { query: document })).set();
        expect(await read()).toHaveLength(1);
        await downloads.remove({ noteId: "one" });
        expect(await read()).toMatchObject([{ id: "one", pinId: undefined }]);
    } finally {
        await ontology.cleanup();
    }
});

const withFiles: OntologyIR = {
    ...ir,
    objectTypes: [
        {
            ...ir.objectTypes[0]!,
            properties: [
                ...ir.objectTypes[0]!.properties,
                { name: "file", displayName: "File", type: o.optional({ type: o.attachment({}) }) },
            ],
        },
    ],
};

test("a pin handle observes one download, on its owner or through the counts the owner saves", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const runtimes = yield* Runtimes;
                const device = yield* runtimes.acquire({ owner: "device", namespace: "pin-progress" });
                const tab = yield* runtimes.acquire({ owner: "tab", namespace: "pin-progress-tab" });
                const source = makeOntologyBackend({
                    ir: withFiles,
                    name: "notes",
                    sourceId: "notes",
                    supportsIdempotency: true,
                    loadSubset: () =>
                        Effect.succeed({
                            complete: true,
                            rows: ["one", "two"].map((id) => ({
                                key: id,
                                value: { id, file: { id: `file-${id}` } },
                            })),
                        }),
                    applyAction: () => Effect.die("Unexpected application action"),
                    executeFunction: () => Effect.void,
                    attachments: {
                        read: (file) => Effect.succeed(new Blob([file.id])),
                        metadata: () => Effect.succeed({}),
                    },
                });
                const owner = yield* makeReplica({
                    definition: { kind: "static", ir: withFiles },
                    backend: source,
                }).pipe(Effect.provideService(Runtime, device));
                const view = Effect.fnUntraced(function* (runtime: typeof device, local: boolean) {
                    const dbClient = new DbClient();
                    yield* Effect.addFinalizer(() => Effect.promise(() => dbClient.cleanup()));
                    const { pins } = yield* makeOntologyPins({
                        backend: owner.demand.pins.backend,
                        owned: local ? owner.demand.pins : undefined,
                        dbClient,
                    }).pipe(Effect.provideService(Runtime, runtime));
                    return pins(definePin("notes", { query: document, attachments: "all" }));
                });
                // The owner's own view, and a view in another process of the same device.
                const local = yield* view(device, true);
                const remote = yield* view(tab, false);
                const seen = {
                    local: [] as PinProgress[],
                    remote: [] as PinProgress[],
                    installed: [] as PinInstallation[],
                    remoteInstalled: [] as PinInstallation[],
                };
                const countResults = ({ notes }: Readonly<Record<string, unknown>>) =>
                    Array.isArray(notes) ? notes.length : undefined;
                const stopLocal = local.subscribe({
                    countResults,
                    onProgress: (event) => seen.local.push(event),
                    onInstalled: (event) => seen.installed.push(event),
                });
                remote.subscribe({
                    countResults,
                    onProgress: (event) => seen.remote.push(event),
                    onInstalled: (event) => seen.remoteInstalled.push(event),
                });
                const id = remote.id();
                yield* Effect.promise(async () => {
                    await remote.set();
                    await vi.waitFor(() =>
                        expect(seen.remote.at(-1)).toMatchObject({ files: 2, downloaded: 2, installed: true })
                    );
                });
                const { generation } = (yield* owner.demand.pins.list)[0]!;
                const installed = { id, generation, files: 2, downloaded: 2, installed: true };
                // Results and files stay with the owner.
                expect(seen.remote.at(-1)).toEqual(installed);
                expect(seen.remote.every((event) => event.results === undefined)).toBe(true);
                expect(seen.remoteInstalled).toEqual([]);
                expect(seen.local[0]).toEqual({ ...installed, results: 2, downloaded: 0, installed: false });
                expect(seen.local.at(-1)).toEqual({ ...installed, results: 2 });
                expect(seen.installed).toMatchObject([{ id, generation }]);
                expect([...seen.installed[0]!.files.keys()].sort()).toEqual(["file-one", "file-two"]);
                expect(yield* seen.installed[0]!.localUri("file-one")).toBeUndefined();

                // Later subscribers start from the current counts; earlier ones are unaffected
                // by them, and by each other stopping.
                stopLocal();
                const late = { local: [] as PinProgress[], remote: [] as PinProgress[] };
                const stopLate = local.subscribe({
                    countResults,
                    onProgress: (event) => late.local.push(event),
                });
                remote.subscribe({ onProgress: (event) => late.remote.push(event) });
                yield* Effect.promise(() =>
                    vi.waitFor(() => {
                        expect(late.local).toEqual([{ ...installed, results: 2 }]);
                        expect(late.remote).toEqual([installed]);
                    })
                );
                stopLate();
                stopLate();
                expect(seen.local.at(-1)).toEqual({ ...installed, results: 2 });
                expect((yield* owner.demand.pins.list)[0]).toMatchObject({ ready: true });
            })
        ).pipe(Effect.provide(Runtimes.layer(MemoryRuntime.layer)))
    );
});

test.each(["unversioned", "int32"])("a saved %s pin view survives an upgrade", async (format) => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const runtimes = yield* Runtimes;
                const runtime = yield* runtimes.acquire({ owner: "device", namespace: "pin-upgrade" });
                // A previous owner and view either lacked versions or stored them as 32-bit integers.
                const pin = systemOntology.objectTypes.find((type) => type.name === "Pin")!;
                const properties =
                    format === "unversioned"
                        ? pin.properties.filter(({ name }) => name !== "version" && name !== "progress")
                        : pin.properties.map((property) =>
                              property.name === "version"
                                  ? { ...property, type: o.optional({ type: o.integer({}) }) }
                                  : property
                          );
                const earlier = {
                    ...systemOntology,
                    objectTypes: systemOntology.objectTypes.map((type) =>
                        type === pin ? { ...pin, properties } : type
                    ),
                };
                const version = format === "int32" ? { version: 2 } : {};
                const definition = definePin("allNotes", { query: document, ...version });
                const previous = yield* Scope.make();
                yield* Effect.gen(function* () {
                    const backend = yield* makeOwnedBackend({
                        ir: earlier,
                        tables: runtime.tables,
                        namespace: JSON.stringify(["replica", runtime.namespace, "system-control"]),
                        maintenance: false,
                        mutators: {},
                    });
                    yield* backend.storage.transaction((tx) =>
                        tx.put("Pin", {
                            id: "saved",
                            name: definition.name,
                            definition: pinDefinitionKey(definition),
                            query: definition.query,
                            inputs: {},
                            attachments: "none",
                            generation: "first",
                            ready: true,
                            ...version,
                        })
                    );
                    const view = yield* makeReplica({
                        id: JSON.stringify([runtime.namespace, "system-view"]),
                        definition: { kind: "static", ir: earlier },
                        backend,
                        context: {},
                    }).pipe(Effect.provideService(Runtime, runtime));
                    const all = { from: { source: { objectType: "Pin" }, binding: "pin" } };
                    yield* Effect.scoped(view.demand.acquire(all, { resultType: "complete" }));
                    expect(yield* view.readSubset(all)).toHaveLength(1);
                }).pipe(Scope.provide(previous));
                yield* Scope.close(previous, Exit.void);

                const owner = yield* makeReplica({
                    definition: { kind: "static", ir },
                    backend: makeOntologyBackend({
                        ir,
                        name: "notes",
                        sourceId: "notes",
                        supportsIdempotency: true,
                        loadSubset: () => Effect.succeed({ complete: true, rows: [] }),
                        applyAction: () => Effect.die("Unexpected application action"),
                        executeFunction: () => Effect.void,
                    }),
                }).pipe(Effect.provideService(Runtime, runtime));
                const dbClient = new DbClient();
                yield* Effect.addFinalizer(() => Effect.promise(() => dbClient.cleanup()));
                const { pins } = yield* makeOntologyPins({
                    backend: owner.demand.pins.backend,
                    dbClient,
                }).pipe(Effect.provideService(Runtime, runtime));
                const rows = yield* Effect.promise(() =>
                    queryOnce((q) => q.from({ pin: pins(definition).collection }))
                );
                expect(rows).toMatchObject([{ id: "saved", name: "allNotes", ready: true, ...version }]);
            })
        ).pipe(Effect.provide(Runtimes.layer(MemoryRuntime.layer)))
    );
});
