import { it } from "@effect/vitest";
import { queryData, readObjects } from "@party-stack/ontology-backend";
import { materializeQuery } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeReplica } from "@party-stack/ontology-replica";
import { owned, memory, pooled } from "@party-stack/ontology-spec";
import {
    compose,
    implementOntology,
    provide,
    parentObject,
    schema as s,
    type OntologyReference,
} from "@party-stack/ontology-spec";
import { createOntology, deleteObject, updateObject } from "@party-stack/ontology-spec/program";
import { add, queryBuilder } from "@party-stack/ontology-spec/query";
import {
    user as currentUser,
    field,
    eq,
    selectField,
    sub,
    literal,
    input,
    and,
    exists,
    ilike,
} from "@party-stack/ontology-spec/query/ir";
import { collectByteBlob } from "@party-stack/ontology-storage/blobs";
import {
    build,
    buildModule,
    decodeRelease,
    encodeRelease,
    decodeGraph,
    encodeGraph,
} from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform, RuntimePartition } from "@party-stack/runtime";
import { Effect, Stream, Scope } from "effect";
import { expect } from "vite-plus/test";
import { makeHost, type BoundOntology } from "./index.js";

const id = s.string();
const summary = { id, title: s.string() };
const checkpoint = { ...summary, content: s.string(), revision: s.integer() };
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
    user: s.string(),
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
                bind: [{ parameter: "user", expression: currentUser() }],
            },
        ],
    },
});

// One client contract. The editor's caller does not get to select a workspace
// document by key, supply another user's identity or see private document fields.
const editor = s.ontology({
    id: "editor",
    objectTypes: { Document: s.objectType({ primaryKey: "id", properties: checkpoint }), TextRun, Presence },
    actionTypes: { append: s.actionType({ parameters: text }), join: s.actionType({ parameters: position }) },
});
const document = s.ontology({
    id: "document",
    objectTypes: { Document: s.objectType({ primaryKey: "id", properties: checkpoint }) },
});
const editing = compose({ ontology: editor, imports: { document, writing, cursors } });
const handle = s.ontologyReference(editor);
const workspace = s.ontology({
    id: "workspace",
    user: s.string(),
    context: { type: s.struct({ tenant: s.string() }) },
    objectTypes: {
        Document: s.objectType({
            primaryKey: "id",
            properties: { ...checkpoint, editor: handle, privateNote: s.string() },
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
                    content: "",
                    revision: 0,
                    editor: createOntology(editor),
                }),
            ],
        }),
        copy: s.actionType({
            parameters: { ...summary, editor: handle },
            program: ({ id, title, editor }) => [
                createObject("Document", {
                    id,
                    title,
                    content: "",
                    revision: 0,
                    privateNote: "copy",
                    editor,
                }),
            ],
        }),
        save: s.actionType({
            parameters: { doc: objectReference("Document"), expected: s.integer(), content: s.string() },
            program: ({ doc, expected, content }) => [
                updateObject(doc, { content, revision: add(expected, 1) }),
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
    policy: {
        objects: {
            select: [
                sub("documents", {
                    from: { source: { objectType: "Document" }, binding: "d" },
                    select: [...Object.keys(checkpoint), "editor", "privateNote"].map((key) =>
                        selectField(key, field("d", key))
                    ),
                }),
            ],
        },
        actions: [
            ...["create", "copy", "rename", "close"].map((actionType) => ({
                actionType,
                check: literal(true),
            })),
            // Owned actions check the revision inside the same transaction as the write.
            {
                actionType: "save",
                check: exists({
                    from: { source: { objectType: "Document" }, binding: "d" },
                    where: and(
                        eq(field("d", "id"), input("doc")),
                        eq(field("d", "revision"), input("expected"))
                    ),
                }),
            },
        ],
    },
});
const app = provide(implementOntology(workspace), ({ self }) => ({
    editor: provide(editing, {
        document: parentObject(self),
        writing: owned(implementOntology(writing), { storage: pooled() }),
        cursors: owned(implementOntology(cursors), { storage: memory() }),
    }),
}));
const session = app.bindings.editor;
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
    const { rows } = yield* queryData(workspace.backend, {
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
const write = { name: "append", id: "write", parameters: { id: "r", text: "draft" } };
const cursor = { name: "join", id: "here", parameters: { runId: "r", offset: 2 } };
const initial = { document: [{ title: "Contract" }], runs: [] };
const written = { ...initial, runs: [{ text: "draft", cursors: [] }] };
const here = { ...initial, runs: [{ text: "draft", cursors: [{ user: "bob", offset: 2 }] }] };

it.live(
    "a document, durable runs and transient cursors participate in the same live query",
    () =>
        Effect.gen(function* () {
            const host = yield* makeHost();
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
            const a = yield* home.open(ref);
            const b = yield* peer.open(yield* getRef(peer, "one"));
            expect((yield* readObjects(a.backend, objectSubset("Document"))).rows).toEqual([
                { key: "one", value: { id: "one", title: "Contract", content: "", revision: 0 } },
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
            expect(yield* queryData(b.backend, readEditor)).toEqual(here);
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
            const other = yield* home.open(yield* getRef(home, "two"));
            expect(yield* queryData(other.backend, readEditor)).toEqual(initial);
            expect((yield* readObjects(other.backend, objectSubset("Presence"))).rows).toEqual([]);
            // The same principal can use a second document pointing at the same text.
            yield* home.backend.applyAction({
                id: "copy",
                name: "copy",
                parameters: { id: "three", title: "Shared", editor: ref },
            });
            const copy = yield* home.open(yield* getRef(home, "three"));
            expect(copy.backend.sourceId).not.toBe(a.backend.sourceId);
            expect(yield* queryData(copy.backend, readEditor)).toEqual({
                ...here,
                document: [{ title: "Shared" }],
            });
            yield* home.backend.applyAction({ name: "close", id: "revoke", parameters: { doc: "one" } });
            expect(yield* Effect.isFailure(queryData(a.backend, readEditor))).toBe(true);
            expect(yield* queryData(copy.backend, readEditor)).toEqual({
                ...here,
                document: [{ title: "Shared" }],
            });
        }).pipe(
            Effect.scoped,
            Effect.provide(Platform.layer(MemoryRuntime.layer)),
            Effect.timeout("8 seconds")
        ),
    12000
);

it.live("a handler queries its one document without knowing the referring key", () =>
    Effect.gen(function* () {
        const inspector = s.ontology({
            id: "editor",
            functions: { describe: s.functionSignature({ parameters: {}, returnType: s.string() }) },
        });
        const settings = { ontology: inspector, imports: { document } };
        const handlers = implementOntology(settings.ontology, {
            ...settings,
            functions: {
                describe: async (_, { open, env, parentObject }) => {
                    const docs = await open(env.document);
                    const [doc, extra] = await docs.query(
                        queryBuilder<typeof document.Type>().from({ d: "Document" })
                    );
                    if (!doc || extra || doc.id !== parentObject?.primaryKey || "privateNote" in doc)
                        throw new Error("Expected one projected document.");
                    return doc.title;
                },
            },
        });
        const packaged = decodeRelease(
            encodeRelease(
                buildModule({
                    ...settings,
                    functions: { describe: { javascript: "describe" } },
                })
            )
        );
        const host = yield* makeHost({
            loadJavaScript: () => Effect.succeed(handlers.functions),
        });
        yield* host.deploy(
            "docs",
            decodeGraph(
                encodeGraph(
                    build(
                        provide(implementOntology(workspace), ({ self }) => ({
                            editor: provide(implementOntology({ release: packaged }), {
                                document: parentObject(self),
                            }),
                        }))
                    )
                )
            )
        );
        const home = yield* (yield* host.bind("docs", workspace)).get(alice);
        yield* home.backend.applyAction({
            name: "create",
            id: "first",
            parameters: { id: "one", title: "Original" },
        });
        const original = yield* getRef(home, "one");
        yield* home.backend.applyAction({
            name: "copy",
            id: "second",
            parameters: { id: "two", title: "Copy", editor: original },
        });
        const a = yield* home.open(original);
        const b = yield* home.open(yield* getRef(home, "two"));
        expect(yield* a.backend.executeFunction("describe", {})).toBe("Original");
        expect(yield* b.backend.executeFunction("describe", {})).toBe("Copy");
        yield* home.backend.applyAction({ name: "close", id: "delete", parameters: { doc: "one" } });
        expect(yield* Effect.isFailure(a.backend.executeFunction("describe", {}))).toBe(true);
        expect(yield* b.backend.executeFunction("describe", {})).toBe("Copy");
    }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
);

it.live(
    "a cold editor keeps runs and forgets presence without touching a durable presence store",
    () =>
        Effect.gen(function* () {
            // Only the platform's storage survives. Recreate the host, deployment
            // lookup and editor from the saved workspace reference.
            const disk = yield* Effect.scope;
            const platform = yield* Platform;
            const opened = new Map<string, RuntimePartition["Service"]>();
            const retainStorage = Platform.of({
                acquire: (partition) => {
                    opened.set(partition.namespace, partition);
                    return Scope.provide(platform.acquire(partition), disk);
                },
            });
            const start = makeHost({ idleRetentionMs: 0 }).pipe(
                Effect.provideService(Platform, retainStorage)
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
                    const view = yield* home.open(ref);
                    // The composition and presence need no additional disk. Only writing does.
                    expect(opened.size - before).toBe(1);
                    const stores = Array.from(opened.values());
                    expect(stores.at(-1)?.layout).toBeDefined();
                    expect(stores.at(-1)?.owner).toBe(stores.at(-2)?.owner);
                    yield* view.backend.applyAction(write);
                    yield* view.backend.applyAction(cursor);
                    expect(
                        (yield* readObjects(view.backend, objectSubset("Presence"))).rows.map((r) => r.key)
                    ).toEqual(["alice"]);
                    expect(opened.size - before).toBe(1);
                    return ref;
                })
            );
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const host = yield* start;
                    const home = yield* (yield* host.bind("docs", workspace)).get(alice);
                    const view = yield* home.open(ref);
                    expect(yield* queryData(view.backend, readEditor)).toEqual(written);
                    expect((yield* readObjects(view.backend, objectSubset("Presence"))).rows).toEqual([]);
                    // The deployment cannot accidentally turn temporary state into a permanent store.
                    const persisted = provide(editing, {
                        document: session.bindings.document,
                        writing: owned(implementOntology(writing), { storage: pooled() }),
                        cursors: implementOntology(cursors),
                    });
                    const result = yield* Effect.flip(
                        host.deploy("docs", build({ ...app, bindings: { editor: persisted } }))
                    );
                    expect(result.kind).toBe("Conflict");
                    const renamed = provide(
                        compose({
                            ontology: editor,
                            imports: { document, savedText: writing, cursors },
                        }),
                        {
                            document: session.bindings.document,
                            savedText: implementOntology(writing),
                            cursors: owned(implementOntology(cursors), { storage: memory() }),
                        }
                    );
                    const moved = yield* Effect.flip(
                        host.deploy("docs", build({ ...app, bindings: { editor: renamed } }))
                    );
                    expect(moved.kind).toBe("Conflict");
                    expect(yield* queryData(view.backend, readEditor)).toEqual(written);
                })
            );
        }).pipe(
            Effect.scoped,
            Effect.provide(Platform.layer(MemoryRuntime.layer)),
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
            const restricted = provide(implementOntology(docs), ({ self }) => ({
                editor: provide(editing, {
                    document: parentObject(self),
                    writing: owned(implementOntology(writing), { storage: pooled() }),
                    cursors: owned(implementOntology(limited), { storage: memory() }),
                }),
            }));
            const host = yield* makeHost();
            yield* host.deploy("private", build(restricted));
            const root = yield* host.bind("private", docs);
            const home = yield* root.get(alice);
            yield* home.backend.applyAction({
                id: "create",
                name: "create",
                parameters: { id: "a", title: "private" },
            });
            const view = yield* home.open(yield* getRef(home, "a"));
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
            Effect.provide(Platform.layer(MemoryRuntime.layer)),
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

        const host = yield* makeHost();
        // A consumer of a release never needs to repeat the expected object shape.
        const release = decodeRelease(
            encodeRelease(buildModule({ ontology: library, imports: { editor: preview } }))
        );
        yield* host.deploy(
            "library",
            build(
                provide(implementOntology({ release }), ({ self }) => ({
                    editor: parentObject(self),
                }))
            )
        );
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
        const view = yield* root.open(yield* getRef(root, "a"));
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
    }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
);

it("rejects missing, ambiguous and incompatible composition sources before deployment", () => {
    expect(() => build(session)).toThrow(/lexical scope/);
    const ambiguous = provide(
        compose({
            ontology: editor,
            imports: { document, first: writing, second: writing, cursors },
        }),
        {
            document: session.bindings.document,
            first: implementOntology(writing),
            second: implementOntology(writing),
            cursors: implementOntology(cursors),
        }
    );
    expect(() => build({ ...app, bindings: { editor: ambiguous } })).toThrow(/Ambiguous/);
    const missing = provide(compose({ ontology: editor, imports: { document, writing } }), {
        document: session.bindings.document,
        writing: owned(implementOntology(writing), { storage: pooled() }),
    });
    expect(() => build({ ...app, bindings: { editor: missing } })).toThrow(/Missing composed member/);
    const changed = structuredClone(editor);
    changed.objectTypes.find((o) => o.name === "Document")!.properties.find((p) => p.name === "title")!.type =
        s.integer().ir;
    expect(() => build({ ...app, bindings: { editor: { ...session, ontology: changed } } })).toThrow(
        /does not match/
    );
});

it.live(
    "the workspace indexes saved content, while competing editors cannot replace a newer checkpoint",
    () =>
        Effect.gen(function* () {
            const host = yield* makeHost();
            yield* host.deploy("docs", build(app));
            const library = yield* host.bind("docs", workspace);
            const home = yield* library.get(alice);
            const peer = yield* library.get({ ...alice, user: "bob" });
            yield* home.backend.applyAction({
                name: "create",
                id: "new",
                parameters: { id: "one", title: "Contract" },
            });
            const view = yield* home.open(yield* getRef(home, "one"));
            const search = {
                select: [
                    sub("matches", {
                        from: { source: { objectType: "Document" }, binding: "d" },
                        where: ilike(field("d", "content"), literal("%DRAFT%")),
                        select: ["id", "content", "revision"].map((name) =>
                            selectField(name, field("d", name))
                        ),
                    }),
                ],
            };
            yield* view.backend.applyAction(write);
            expect(yield* queryData(home.backend, search)).toEqual({ matches: [] });
            const { runs } = yield* queryData(view.backend, readEditor);
            const content = (runs as { text: string }[]).map((run) => run.text).join("");
            const save = (id: string, expected: number, content: string) => ({
                name: "save",
                id,
                parameters: { doc: "one", expected, content },
            });
            const first = save("checkpoint", 0, content);
            yield* home.backend.applyAction(first);
            // A retry of the original action is safe even after its precondition stopped matching.
            yield* home.backend.applyAction(first);
            const expected = { matches: [{ id: "one", content: "draft", revision: 1 }] };
            expect(yield* queryData(peer.backend, search)).toEqual(expected);
            expect(yield* queryData(view.backend, search)).toEqual(expected);
            expect(yield* Effect.isFailure(peer.backend.applyAction(save("stale", 0, "older")))).toBe(true);

            const attempts = yield* Effect.all(
                [
                    Effect.result(home.backend.applyAction(save("mine", 1, "draft A"))),
                    Effect.result(peer.backend.applyAction(save("theirs", 1, "draft B"))),
                ],
                { concurrency: "unbounded" }
            );
            expect(attempts.filter((result) => result._tag === "Success")).toHaveLength(1);
            const winner = {
                matches: [
                    {
                        id: "one",
                        content: attempts[0]._tag === "Success" ? "draft A" : "draft B",
                        revision: 2,
                    },
                ],
            };
            expect(yield* queryData(home.backend, search)).toEqual(winner);
            expect(yield* queryData(view.backend, search)).toEqual(winner);
            expect(yield* Effect.isFailure(view.backend.applyAction(save("direct", 2, "bad")))).toBe(true);
        }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
);
