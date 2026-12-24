import { it } from "@effect/vitest";
import { materializeQuery } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeReplica } from "@party-stack/ontology-replica";
import {
    compose,
    defineModule,
    provide,
    schema as s,
    type OntologyReference,
} from "@party-stack/ontology-spec";
import { createOntology, deleteObject, updateObject } from "@party-stack/ontology-spec/program";
import { context, field, eq, selectField, sub, literal } from "@party-stack/ontology-spec/query/ir";
import { collectByteBlob } from "@party-stack/ontology-storage/blobs";
import { build, decodeGraph, encodeGraph } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Runtimes, RuntimePartition } from "@party-stack/runtime";
import { Effect, Stream, Scope } from "effect";
import { expect } from "vite-plus/test";
import { makeHost, type BoundOntology } from "./index.js";

const id = s.string();
const summary = { id, title: s.string() };
const position = { runId: s.string(), offset: s.integer() };
const text = { id, text: s.string() };
const TextRun = s.objectType({ primaryKey: "id", properties: text });
const Presence = s.objectType({ primaryKey: "user", properties: { user: s.string(), ...position } });

const writing = s.ontology({
    id: "writing",
    objectTypes: { TextRun },
    actionTypes: ({ createObject }) => ({
        append: s.actionType({
            parameters: text,
            program: ({ id, text }) => [createObject("TextRun", { id, text })],
        }),
    }),
});
const cursors = s.ontology({
    id: "cursors",
    context: { type: s.struct({ user: s.string() }) },
    objectTypes: { Presence },
    actionTypes: ({ createObject }) => ({
        join: s.actionType({
            parameters: { user: s.string(), ...position },
            program: ({ user, runId, offset }) => [createObject("Presence", { user, runId, offset })],
        }),
    }),
    policy: {
        objects: {
            select: [
                sub("cursors", {
                    from: { source: { objectType: "Presence" }, binding: "p" },
                    select: ["user", "runId", "offset"].map((k) => selectField(k, field("p", k))),
                }),
            ],
        },
        actions: [
            {
                actionType: "join",
                check: literal(true),
                bind: [{ parameter: "user", expression: context("user") }],
            },
        ],
    },
});

// One client contract. The editor's caller does not get to select a workspace
// document by key, supply another user's identity or see private document fields.
const editor = s.ontology({
    id: "editor",
    objectTypes: { Document: s.objectType({ primaryKey: "id", properties: summary }), TextRun, Presence },
    actionTypes: { append: s.actionType({ parameters: text }), join: s.actionType({ parameters: position }) },
});
const editing = compose({ ontology: editor, fromParent: "Document", imports: { writing, cursors } });
const session = provide(editing, {
    writing: defineModule({ ontology: writing }),
    cursors: defineModule({ ontology: cursors, storage: "memory" }),
});
const handle = s.ontologyReference(editor);
const workspace = s.ontology({
    id: "workspace",
    context: { type: s.struct({ tenant: s.string(), user: s.string() }) },
    objectTypes: {
        Document: s.objectType({
            primaryKey: "id",
            properties: { ...summary, editor: handle, privateNote: s.string() },
        }),
    },
    actionTypes: ({ createObject, objectReference }) => ({
        create: s.actionType({
            parameters: summary,
            program: ({ id, title }) => [
                createObject("Document", {
                    id,
                    title,
                    privateNote: "hidden",
                    editor: createOntology(editor),
                }),
            ],
        }),
        copy: s.actionType({
            parameters: { ...summary, editor: handle },
            program: ({ id, title, editor }) => [
                createObject("Document", { id, title, privateNote: "copy", editor }),
            ],
        }),
        rename: s.actionType({
            parameters: { doc: objectReference("Document"), title: s.string() },
            program: ({ doc, title }) => [updateObject(doc, { title })],
        }),
        close: s.actionType({
            parameters: { doc: objectReference("Document") },
            program: ({ doc }) => [deleteObject(doc)],
        }),
    }),
});
const app = defineModule({ ontology: workspace, key: ["tenant"], references: [session] });
const readEditor = {
    select: [
        sub("document", {
            from: { source: { objectType: "Document" }, binding: "d" },
            select: [selectField("title", field("d", "title"))],
        }),
        sub("runs", {
            from: { source: { objectType: "TextRun" }, binding: "r" },
            select: [
                selectField("text", field("r", "text")),
                sub("cursors", {
                    from: { source: { objectType: "Presence" }, binding: "p" },
                    where: eq(field("p", "runId"), field("r", "id")),
                    select: [
                        selectField("user", field("p", "user")),
                        selectField("offset", field("p", "offset")),
                    ],
                }),
            ],
        }),
    ],
};
const getRef = Effect.fnUntraced(function* (workspace: BoundOntology, id: string) {
    const { rows } = yield* workspace.backend.query({
        select: [
            sub("rows", {
                from: { source: { objectType: "Document" }, binding: "doc" },
                where: eq(field("doc", "id"), literal(id)),
                select: [selectField("editor", field("doc", "editor"))],
            }),
        ],
    });
    return (rows as { editor: OntologyReference<"editor"> }[])[0]!.editor;
});
const onDevice = (view: BoundOntology) =>
    makeReplica({
        definition: { kind: "static", ir: view.ir },
        context: view.context,
        backend: view.backend,
    }).pipe(
        Effect.provide(MemoryRuntime.layer),
        Effect.provideService(RuntimePartition, { owner: "alice", namespace: "offline" })
    );
const alice = { tenant: "company", user: "alice" };
const allow = () => Effect.succeed(true);
const write = { name: "append", id: "write", parameters: { id: "r", text: "draft" } };
const cursor = { name: "join", id: "here", parameters: { runId: "r", offset: 2 } };
const initial = { document: [{ title: "Contract" }], runs: [] };
const written = { ...initial, runs: [{ text: "draft", cursors: [] }] };
const here = { ...initial, runs: [{ text: "draft", cursors: [{ user: "bob", offset: 2 }] }] };

it.live(
    "a document, durable runs and transient cursors participate in the same live query",
    () =>
        Effect.gen(function* () {
            const host = yield* makeHost({ authorize: allow });
            yield* host.deploy("docs", decodeGraph(encodeGraph(build(app))));
            const root = yield* host.bind("docs", workspace);
            const home = yield* root.get(alice);
            const peer = yield* root.get({ ...alice, user: "bob" });
            for (const id of ["one", "two"])
                yield* home.backend.applyAction({
                    id,
                    name: "create",
                    parameters: { id, title: "Contract" },
                });
            const ref = yield* getRef(home, "one");
            const a = yield* home.ontologies.open(ref);
            const b = yield* peer.ontologies.open(yield* getRef(peer, "one"));
            expect((yield* a.backend.query(objectSubset("Document"))).rows).toEqual([
                { key: "one", value: { id: "one", title: "Contract" } },
            ]);
            const device = yield* onDevice(a);
            // Keep this mixed live view in the observer. Acquire offline
            // demand separately for text, without persisting stale cursors.
            const pull = yield* Stream.toPull(
                materializeQuery(device.liveQuery(readEditor, { readFrom: "committed" }))
            );
            expect(yield* pull).toEqual([initial]);
            yield* a.backend.applyAction(write);
            expect(yield* pull).toEqual([written]);
            yield* b.backend.applyAction(cursor);
            expect(yield* pull).toEqual([here]);
            expect(yield* b.backend.query(readEditor)).toEqual(here);
            const content = {
                select: [
                    sub("runs", {
                        from: { source: { objectType: "TextRun" }, binding: "r" },
                        select: [selectField("text", field("r", "text"))],
                    }),
                ],
            };
            expect(yield* device.query(content, { readFrom: "replica", waitFor: "complete" })).toEqual({
                runs: [{ text: "draft" }],
            });
            expect(yield* device.get("TextRun", "r")).toEqual({ id: "r", text: "draft" });
            expect(yield* device.get("Presence", "bob")).toBeUndefined();
            expect(a.backend.actionCapabilities).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({ name: "append", supportsIdempotency: true }),
                    expect.objectContaining({ name: "join", supportsIdempotency: false }),
                ])
            );
            yield* home.backend.applyAction({
                id: "rename",
                name: "rename",
                parameters: { doc: "one", title: "Revised" },
            });
            expect(yield* pull).toEqual([{ ...here, document: [{ title: "Revised" }] }]);
            const other = yield* home.ontologies.open(yield* getRef(home, "two"));
            expect(yield* other.backend.query(readEditor)).toEqual(initial);
            expect((yield* other.backend.query(objectSubset("Presence"))).rows).toEqual([]);
            // The same principal can use a second document pointing at the same text.
            yield* home.backend.applyAction({
                id: "copy",
                name: "copy",
                parameters: { id: "three", title: "Shared", editor: ref },
            });
            const copy = yield* home.ontologies.open(yield* getRef(home, "three"));
            expect(copy.backend.sourceId).not.toBe(a.backend.sourceId);
            expect(yield* copy.backend.query(readEditor)).toEqual({
                ...here,
                document: [{ title: "Shared" }],
            });
            yield* home.backend.applyAction({ name: "close", id: "revoke", parameters: { doc: "one" } });
            expect(yield* Effect.isFailure(a.backend.query(readEditor))).toBe(true);
            expect(yield* copy.backend.query(readEditor)).toEqual({
                ...here,
                document: [{ title: "Shared" }],
            });
        }).pipe(
            Effect.scoped,
            Effect.provide(Runtimes.layer(MemoryRuntime.layer)),
            Effect.timeout("8 seconds")
        ),
    12000
);

it.live(
    "a cold editor keeps runs and forgets presence without touching a durable presence store",
    () =>
        Effect.gen(function* () {
            // Only the platform's storage survives. Recreate the host, deployment
            // lookup and editor from the saved workspace reference.
            const disk = yield* Effect.scope;
            const platform = yield* Runtimes;
            const opened = new Set<string>();
            const retainStorage = Runtimes.of({
                acquire: (partition) => {
                    opened.add(partition.namespace);
                    return Scope.provide(platform.acquire(partition), disk);
                },
            });
            const start = makeHost({ authorize: allow, idleRetentionMs: 0 }).pipe(
                Effect.provideService(Runtimes, retainStorage)
            );
            const ref = yield* Effect.scoped(
                Effect.gen(function* () {
                    const host = yield* start;
                    yield* host.deploy("docs", build(app));
                    const home = yield* (yield* host.bind("docs", workspace)).get(alice);
                    yield* home.backend.applyAction({
                        id: "create",
                        name: "create",
                        parameters: { id: "one", title: "Contract" },
                    });
                    const ref = yield* getRef(home, "one");
                    const before = opened.size;
                    const view = yield* home.ontologies.open(ref);
                    // The composition and presence need no additional disk. Only writing does.
                    expect(opened.size - before).toBe(1);
                    yield* view.backend.applyAction(write);
                    yield* view.backend.applyAction(cursor);
                    expect(
                        (yield* view.backend.query(objectSubset("Presence"))).rows.map((r) => r.key)
                    ).toEqual(["alice"]);
                    expect(opened.size - before).toBe(1);
                    return ref;
                })
            );
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const host = yield* start;
                    const home = yield* (yield* host.bind("docs", workspace)).get(alice);
                    const view = yield* home.ontologies.open(ref);
                    expect(yield* view.backend.query(readEditor)).toEqual(written);
                    expect((yield* view.backend.query(objectSubset("Presence"))).rows).toEqual([]);
                    // The deployment cannot accidentally turn temporary state into a permanent store.
                    const persisted = provide(editing, {
                        writing: defineModule({ ontology: writing }),
                        cursors: defineModule({ ontology: cursors }),
                    });
                    const result = yield* Effect.flip(
                        host.deploy("docs", build({ ...app, references: [persisted] }))
                    );
                    expect(result.kind).toBe("Conflict");
                    const renamed = provide(
                        compose({
                            ontology: editor,
                            fromParent: "Document",
                            imports: { savedText: writing, cursors },
                        }),
                        {
                            savedText: defineModule({ ontology: writing }),
                            cursors: defineModule({ ontology: cursors, storage: "memory" }),
                        }
                    );
                    const moved = yield* Effect.flip(
                        host.deploy("docs", build({ ...app, references: [renamed] }))
                    );
                    expect(moved.kind).toBe("Conflict");
                    expect(yield* view.backend.query(readEditor)).toEqual(written);
                })
            );
        }).pipe(
            Effect.scoped,
            Effect.provide(Runtimes.layer(MemoryRuntime.layer)),
            Effect.timeout("6 seconds")
        ),
    10000
);

it.live(
    "a local replica receives only fields and actions granted by the individual sources",
    () =>
        Effect.gen(function* () {
            const docs = {
                ...workspace,
                policy: {
                    objects: {
                        select: [
                            sub("docs", {
                                from: { source: { objectType: "Document" }, binding: "d" },
                                select: ["id", "editor"].map((k) => selectField(k, field("d", k))),
                            }),
                        ],
                    },
                    actions: [{ actionType: "create", check: literal(true) }],
                },
            };
            const limited = {
                ...cursors,
                policy: {
                    ...cursors.policy!,
                    actions: cursors.policy!.actions!.map((a) => ({ ...a, check: literal(false) })),
                },
            };
            const restricted = provide(editing, {
                writing: defineModule({ ontology: writing }),
                cursors: defineModule({ ontology: limited, storage: "memory" }),
            });
            const host = yield* makeHost({ authorize: allow });
            yield* host.deploy("private", build({ ...app, ontology: docs, references: [restricted] }));
            const root = yield* host.bind("private", docs);
            const home = yield* root.get(alice);
            yield* home.backend.applyAction({
                id: "create",
                name: "create",
                parameters: { id: "a", title: "private" },
            });
            const view = yield* home.ontologies.open(yield* getRef(home, "a"));
            expect(
                view.ir.objectTypes.find((t) => t.name === "Document")?.properties.map((p) => p.name)
            ).toEqual(["id"]);
            expect(view.ir.actionTypes.map((a) => a.name)).toEqual(["append"]);
            expect(yield* Effect.flip(view.backend.applyAction(cursor))).toMatchObject({
                actionOutcome: "not-committed",
            });
            yield* view.backend.applyAction(write);
            const replica = yield* onDevice(view);
            const read = {
                select: [
                    sub("document", {
                        from: { source: { objectType: "Document" }, binding: "d" },
                        select: [selectField("id", field("d", "id"))],
                    }),
                    readEditor.select[1]!,
                ],
            };
            const result = { ...written, document: [{ id: "a" }] };
            expect(yield* replica.query(read, { readFrom: "replica", waitFor: "complete" })).toEqual(result);
            expect(yield* replica.query(read, { readFrom: "local" })).toEqual(result);
            expect(yield* replica.get("Document", "a")).toEqual({ id: "a" });
        }).pipe(
            Effect.scoped,
            Effect.provide(Runtimes.layer(MemoryRuntime.layer)),
            Effect.timeout("7 seconds")
        ),
    10000
);

it.effect("a parent attachment can only be read through the projected document and property", () =>
    Effect.gen(function* () {
        const fields = { id, cover: s.attachment() };
        const preview = s.ontology({
            id: "editor",
            objectTypes: { Document: s.objectType({ primaryKey: "id", properties: fields }) },
        });
        const library = s.ontology({
            id: "library",
            objectTypes: {
                Document: s.objectType({
                    primaryKey: "id",
                    properties: { ...fields, editor: s.ontologyReference(preview), notes: s.attachment() },
                }),
            },
            actionTypes: ({ createObject }) => ({
                add: s.actionType({
                    parameters: { ...fields, notes: s.attachment() },
                    program: ({ id, cover, notes }) => [
                        createObject("Document", { id, cover, notes, editor: createOntology(preview) }),
                    ],
                }),
            }),
        });
        const viewer = compose({ ontology: preview, imports: {}, fromParent: "Document" });
        const host = yield* makeHost({ authorize: allow });
        yield* host.deploy("library", build(defineModule({ ontology: library, references: [viewer] })));
        const root = yield* (yield* host.bind("library", library)).get({});
        for (const id of ["a", "b"]) {
            const cover = { id: id + "-cover" };
            const notes = { id: id + "-notes" };
            yield* root.backend.applyAction({
                id,
                name: "add",
                parameters: { id, cover, notes },
                attachmentUploads: [cover, notes].map((attachment) => ({
                    attachment,
                    blob: new Blob([attachment.id]),
                })),
            });
        }
        const view = yield* root.ontologies.open(yield* getRef(root, "a"));
        const read = (id: string, property: string, key = id) =>
            view.backend
                .attachments!.read({
                    id: id + "-" + property,
                    source: { objectType: "Document", primaryKey: key, property },
                })
                .pipe(Effect.flatMap(collectByteBlob));
        const bytes = yield* read("a", "cover");
        expect(yield* Effect.promise(() => bytes.text())).toBe("a-cover");
        expect(yield* Effect.isFailure(read("b", "cover"))).toBe(true);
        expect(yield* Effect.isFailure(read("b", "cover", "a"))).toBe(true);
        expect(yield* Effect.isFailure(read("a", "notes"))).toBe(true);
    }).pipe(Effect.provide(Runtimes.layer(MemoryRuntime.layer)))
);

it("rejects missing, ambiguous and incompatible composition sources before deployment", () => {
    expect(() => build(session)).toThrow(/parent projection/);
    const ambiguous = provide(
        compose({
            ontology: editor,
            fromParent: "Document",
            imports: { first: writing, second: writing, cursors },
        }),
        {
            first: defineModule({ ontology: writing }),
            second: defineModule({ ontology: writing }),
            cursors: defineModule({ ontology: cursors }),
        }
    );
    expect(() => build({ ...app, references: [ambiguous] })).toThrow(/Ambiguous/);
    const missing = provide(compose({ ontology: editor, fromParent: "Document", imports: { writing } }), {
        writing: defineModule({ ontology: writing }),
    });
    expect(() => build({ ...app, references: [missing] })).toThrow(/Missing composed member/);
    const changed = structuredClone(editor);
    changed.objectTypes.find((o) => o.name === "Document")!.properties.find((p) => p.name === "title")!.type =
        s.integer().ir;
    expect(() => build({ ...app, references: [{ ...session, ontology: changed }] })).toThrow(
        /does not match/
    );
});
