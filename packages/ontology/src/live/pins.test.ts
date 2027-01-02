import { objectExecutor, makeOntologyBackend } from "@party-stack/ontology-backend";
import { makeReplica } from "@party-stack/ontology-replica";
import { Type, type OntologyIR } from "@party-stack/ontology-spec";
import { eq as typedEq, queryBuilder } from "@party-stack/ontology-spec/query";
import { field, selectField, sub, input, eq as queryEq } from "@party-stack/ontology-spec/query/ir";
import { MemoryRuntime, Platform, Runtime } from "@party-stack/runtime";
import { Deferred, Effect } from "effect";
import { expect, expectTypeOf, test, vi } from "vite-plus/test";
import { observe } from "./observe.test-support.js";
import { createOntologyReplica } from "./OntologyReplica.js";
import { definePin, makeOntologyPins } from "./pins.js";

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
            properties: [{ name: "id", displayName: "Id", type: Type.string({}) }],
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

test("pin entries use ordinary optimistic replica writes before the owner confirms", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const platform = yield* Platform;
                const runtime = yield* platform.acquire({ owner: "device", namespace: "pin-sdk" });
                const source = makeOntologyBackend({
                    ir,
                    name: "notes",
                    sourceId: "notes",
                    supportsIdempotency: true,
                    execute: objectExecutor(() =>
                        Effect.succeed({ complete: true, rows: [{ key: "one", value: { id: "one" } }] })
                    ),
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
                const { pins } = yield* makeOntologyPins({ backend: Effect.succeed(delayed) }).pipe(
                    Effect.provideService(Runtime, runtime)
                );
                const definition = definePin("allNotes", { query: document });
                const family = pins(definition);
                const entries = yield* Effect.promise(() => observe(family.entries));
                expect(entries()).toEqual([]);
                let setting: Promise<void>;
                let removing: Promise<void>;
                yield* Effect.promise(async () => {
                    setting = family.set();
                    await vi.waitFor(() => {
                        expect(starts).toBe(1);
                        expect(entries().find((entry) => entry.id === family.id())).toMatchObject({
                            ready: false,
                            name: "allNotes",
                        });
                    });
                    removing = family.remove();
                    await vi.waitFor(() => expect(entries()).toEqual([]));
                });
                expect(yield* owner.demand.pins.list).toEqual([]);
                yield* Deferred.succeed(release, undefined);
                yield* Effect.promise(() => Promise.all([setting!, removing!]));
                expect(yield* owner.demand.pins.list).toEqual([]);
            })
        ).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
    );
});

test("descriptor input types and canonical identity do not need registration", () => {
    const folders = definePin<{ folderId: string }>("folder", { query: document });
    expectTypeOf(folders).toEqualTypeOf<import("./pins.js").PinDescriptor<{ folderId: string }>>();
    expect(folders.name).toBe("folder");
});

test("pins take typed queries, with the inputs they require", () => {
    const query = queryBuilder<{
        objectTypes: { Note: { primaryKey: "id"; properties: { id: string } } };
        actionTypes: {};
        functions: {};
    }>();
    const notes = definePin("note", {
        attachments: "all",
        query: {
            note: query({ inputs: { noteId: Type.string({}) } })
                .from({ note: "Note" })
                .where(({ note, $inputs }) => typedEq(note.id, $inputs.noteId)),
        },
    });
    expectTypeOf(notes).toEqualTypeOf<import("./pins.js").PinDescriptor<{ noteId: string }>>();
    expect(notes.query).toEqual({
        inputs: [{ name: "noteId", displayName: "noteId", type: Type.string({}) }],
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
        execute: objectExecutor(() =>
            Effect.succeed({ complete: true, rows: [{ key: "one", value: { id: "one" } }] })
        ),
        applyAction: () => Effect.die("Unexpected application action"),
        executeFunction: () => Effect.void,
    });
    const ontology = await createOntologyReplica({ ir, backend });
    const definition = definePin<{ noteId: string }>("notes", {
        query: {
            inputs: [{ name: "noteId", displayName: "Note", type: Type.string({}) }],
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
    const notes = queryBuilder<{
        objectTypes: { Note: { primaryKey: "id"; properties: { id: string } } };
        actionTypes: {};
        functions: {};
    }>().from({ note: "Note" });
    const entries = await observe(downloads.entries);
    const all = await observe(ontology.pins.entries);
    const read = async () =>
        (await ontology.query(notes, { readFrom: "replica" })).map((note) => {
            const pin = entries().find((pin) => pin.inputs.noteId === note.id);
            return { id: note.id, pinId: pin?.id, ready: pin?.ready };
        });
    try {
        expect(await read()).toMatchObject([{ id: "one", pinId: undefined }]);
        await downloads.set({ noteId: "one" });
        await vi.waitFor(async () =>
            expect(await read()).toMatchObject([
                { id: "one", pinId: downloads.id({ noteId: "one" }), ready: true },
            ])
        );
        await ontology.pins(definePin("other", { query: document })).set();
        await vi.waitFor(() => expect(all()).toHaveLength(2));
        expect(entries()).toHaveLength(1);
        expect(await read()).toHaveLength(1);
        await downloads.remove({ noteId: "one" });
        expect(await read()).toMatchObject([{ id: "one", pinId: undefined }]);
    } finally {
        await ontology.cleanup();
    }
});
