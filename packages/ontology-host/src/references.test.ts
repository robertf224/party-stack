import { it } from "@effect/vitest";
import { queryData, readObjects } from "@party-stack/ontology-backend";
import { liveQuery, materializeQuery, objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import {
    implementOntology,
    owned,
    memory as volatileStorage,
    provide,
    cachedProxy,
    schema as s,
    requirements,
    type OntologyReference,
} from "@party-stack/ontology-spec";
import { createOntology, deleteObject, updateObject } from "@party-stack/ontology-spec/program";
import { user, field, eq, selectField, sub, literal } from "@party-stack/ontology-spec/query/ir";
import { build, decodeGraph, encodeGraph } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Runtime, Platform } from "@party-stack/runtime";
import { Deferred, Effect, Fiber, Layer, Schema, Stream } from "effect";
import { expect, expectTypeOf } from "vite-plus/test";
import { makeHost, type BoundOntology } from "./index.js";

const principal = { tenant: "one", user: "alice" };
const publicFields = (name: string, properties: string[]) => ({
    from: { source: { objectType: name }, binding: "row" },
    select: properties.map((p) => selectField(p, field("row", p))),
});
const text = { id: s.string(), text: s.string() };
const editor = s.ontology({
    id: "editor",
    user: s.string(),
    objectTypes: { Run: s.objectType({ primaryKey: "id", properties: text }) },
    actionTypes: ({ createObject }) => ({
        append: s.actionType({
            parameters: text,
            program: (args) => [createObject("Run", { id: args.id, text: args.text })],
        }),
    }),
    policy: {
        objects: { select: [sub("runs", publicFields("Run", ["id", "text"]))] },
        actions: [{ actionType: "append", check: eq(user(), literal("alice")) }],
    },
});
const editing = implementOntology(editor);
const handle = s.ontologyReference(editor);
const fields = { id: s.string(), owner: s.string() };
const documents = s.ontology({
    id: "workspace",
    user: s.string(),
    context: { type: s.struct({ tenant: s.string() }) },
    objectTypes: {
        Document: s.objectType({
            primaryKey: "id",
            properties: { ...fields, editor: handle, decoy: s.unknown() },
        }),
    },
    actionTypes: ({ createObject, objectReference }) => ({
        add: s.actionType({
            parameters: fields,
            program: ({ id, owner }) => [
                createObject("Document", {
                    id,
                    owner,
                    editor: createOntology(editor),
                    decoy: createOntology(editor),
                }),
            ],
        }),
        share: s.actionType({
            parameters: { ...fields, editor: handle },
            program: ({ id, owner, editor }) => [createObject("Document", { id, owner, editor, decoy: 0 })],
        }),
        replace: s.actionType({
            parameters: { document: objectReference("Document") },
            program: ({ document }) => [updateObject(document, { editor: createOntology(editor) })],
        }),
        remove: s.actionType({
            parameters: { document: objectReference("Document") },
            program: ({ document }) => [deleteObject(document)],
        }),
    }),
    policy: {
        objects: {
            select: [
                sub("documents", {
                    ...publicFields("Document", ["id", "owner", "editor", "decoy"]),
                    where: eq(field("row", "owner"), user()),
                }),
            ],
        },
        actions: [
            {
                actionType: "add",
                check: literal(true),
                bind: [{ parameter: "owner", expression: user() }],
            },
            ...["share", "replace", "remove"].map((actionType) => ({ actionType, check: literal(true) })),
        ],
    },
});
const workspace = implementOntology(documents);
const app = provide(workspace, { editor: editing });
const graph = decodeGraph(encodeGraph(build(app)));
const add = (id: string) => ({
    name: "add",
    id,
    parameters: { id },
    replay: { seed: "fixed", now: "2026-01-01T00:00:00Z" },
});
const append = { name: "append", id: "change", parameters: { id: "1", text: "hello" } };
const all = objectSubset("Run");
const handles = Effect.fnUntraced(function* (view: BoundOntology) {
    const value = yield* queryData(view.backend, {
        select: [sub("documents", publicFields("Document", ["id", "editor", "decoy"]))],
    });
    return value.documents as { id: string; editor: OntologyReference<"editor">; decoy: OntologyReference }[];
});
const memory = Platform.layer(MemoryRuntime.layer);

it("the property declares a reference without giving the application a selector for arbitrary instances", () => {
    expectTypeOf<typeof handle.Type>().toEqualTypeOf<OntologyReference<"editor", typeof editor.Type>>();
    expect(requirements(workspace)).toEqual([["editor"]]);
    expect(requirements(app)).toEqual([]);
    expect(graph.nodes[graph.root]!.imports.editor?.reference).toBe(true);
    // An implementation-only field must never turn a required version into a fixed grant.
    const hidden = provide(implementOntology(documents, { exports: {}, imports: { editor } }), {
        editor: editing,
    });
    const hiddenGraph = build(hidden);
    expect(hiddenGraph.nodes[hiddenGraph.root]!.imports.editor?.reference).toBe(true);
    expect(() => build(workspace)).toThrow(/Missing module import/);
    const ordinary = provide(
        implementOntology(workspace.ontology, { ...workspace, imports: { singleton: editor } }),
        {
            singleton: editing,
        }
    );
    expect(() => build(ordinary)).toThrow(/Missing module import/);
    // @ts-expect-error The declared reference slot is already satisfied.
    expect(() => provide(app, { editor: editing })).toThrow(/Already provided/);
    // @ts-expect-error An ordinary module without references has no editor slot.
    expect(() => provide(editing, { editor: editing })).toThrow(/Unknown import/);
    const other = implementOntology(s.ontology({ id: "other" }));
    expect(() => build(provide(workspace, { editor: other }))).toThrow(/Unexpected reference target/);
});

it.effect("one dynamic property opens two providers and rejects a substituted target on open and share", () =>
    Effect.gen(function* () {
        const archive = s.ontology({ id: "archive", user: s.string() });
        const entry = { id: s.string(), target: s.ontologyReference() };
        const catalog = s.ontology({
            id: "catalog",
            user: s.string(),
            objectTypes: { Entry: s.objectType({ primaryKey: "id", properties: entry }) },
            actionTypes: ({ createObject }) => ({
                add: s.actionType({
                    parameters: {},
                    program: () => [
                        createObject("Entry", { id: "a", target: createOntology(editor) }),
                        createObject("Entry", { id: "b", target: createOntology(archive) }),
                    ],
                }),
                share: s.actionType({
                    parameters: entry,
                    program: (args) => [createObject("Entry", args)],
                }),
            }),
        });
        const root = implementOntology(catalog);
        expect(() => provide(root, { unrelated: editing })).toThrow(/Unknown import/);
        const release = decodeGraph(
            encodeGraph(build(provide(root, { editor: editing, archive: implementOntology(archive) })))
        );
        const host = yield* makeHost();
        yield* host.deploy("sources", release);
        const view = yield* (yield* host.bind("sources", catalog)).get({ user: "alice" });
        yield* view.backend.applyAction({ name: "add", id: "add", parameters: {} });
        const { entries } = yield* queryData(view.backend, {
            select: [sub("entries", publicFields("Entry", ["id", "target"]))],
        });
        const rows = entries as { id: string; target: OntologyReference }[];
        const first = rows.find((row) => row.id === "a")!.target;
        const second = rows.find((row) => row.id === "b")!.target;
        expect((yield* view.open(first)).ir.id).toBe("editor");
        expect((yield* view.open(second)).ir.id).toBe("archive");
        // Keep the locator and instance ID intact. Swapping just the
        // provider cannot open another view or mint a new grant.
        const forged = { ...first, ontology: second.ontology };
        expect(yield* Effect.isFailure(view.open(forged))).toBe(true);
        const share = (id: string, target: OntologyReference) =>
            view.backend.applyAction({ id, name: "share", parameters: { id, target } });
        expect(yield* Effect.isFailure(share("c", forged))).toBe(true);
        yield* share("d", second);
    }).pipe(Effect.scoped, Effect.provide(memory))
);

it.effect(
    "allocates in an action, opens once on demand, and keeps current grants and child policy independent",
    () => {
        let starts = 0;
        const tracked = Platform.layer(
            Layer.effect(
                Runtime,
                MemoryRuntime.make().pipe(
                    Effect.tap(() =>
                        Effect.sync(() => {
                            starts++;
                        })
                    )
                )
            )
        );
        return Effect.gen(function* () {
            const host = yield* makeHost();
            yield* host.deploy("files", graph);
            const root = yield* host.bind("files", documents);
            const alice = yield* root.get(principal);
            const bob = yield* root.get({ ...principal, user: "bob" });
            const count = starts;
            yield* alice.backend.applyAction(add("first"));
            yield* alice.backend.applyAction(add("first"));
            yield* alice.backend.applyAction(add("second"));
            const rows = yield* handles(alice);
            expect(rows).toHaveLength(2);
            const { editor: ref, decoy } = rows.find((row) => row.id === "first")!;
            const second = rows.find((row) => row.id === "second")!.editor;
            expect(ref.source).toEqual({ objectType: "Document", primaryKey: "first", property: "editor" });
            expect(ref.id).not.toBe(second.id);
            expect(yield* handles(bob)).toEqual([]);
            for (const forged of [
                { ontology: ref.ontology, id: ref.id },
                { ...ref, id: second.id },
                { ...ref, ontology: "private" },
                { ...decoy, source: { ...ref.source!, property: "decoy" } },
            ])
                expect(yield* Effect.isFailure(alice.open(forged))).toBe(true);
            expect(yield* Effect.isFailure(bob.open(ref))).toBe(true);
            const share = {
                id: "share",
                name: "share",
                parameters: { id: "shortcut", owner: "bob", editor: ref },
            };
            expect(yield* Effect.isFailure(bob.backend.applyAction(share))).toBe(true);
            expect(starts).toBe(count);
            const sessions = yield* Effect.all(
                Array.from({ length: 6 }, () => alice.open(ref)),
                { concurrency: "unbounded" }
            );
            expect(starts).toBe(count + 1);
            const first = sessions[0]!;
            expect(first.context).toEqual({ user: "alice" });
            yield* first.backend.applyAction(append);
            expect((yield* readObjects(sessions[1]!.backend, all)).rows).toHaveLength(1);
            expect((yield* readObjects((yield* alice.open(second)).backend, all)).rows).toHaveLength(0);
            yield* alice.backend.applyAction(share);
            const copy = (yield* handles(bob))[0]!.editor;
            expect(copy.id).toBe(ref.id);
            expect(copy.source?.primaryKey).toBe("shortcut");
            const peer = yield* bob.open(copy);
            expect((yield* readObjects(peer.backend, all)).rows).toHaveLength(1);
            expect(yield* Effect.isFailure(peer.backend.applyAction({ ...append, id: "bob" }))).toBe(true);
            yield* host.deploy("files-two", graph);
            const other = yield* (yield* host.bind("files-two", documents)).get({
                ...principal,
                tenant: "two",
            });
            expect(yield* Effect.isFailure(other.open(ref))).toBe(true);
            yield* alice.backend.applyAction({
                name: "replace",
                id: "swap",
                parameters: { document: "first" },
            });
            expect(yield* Effect.isFailure(readObjects(first.backend, all))).toBe(true);
            expect(yield* Effect.isFailure(alice.open(ref))).toBe(true);
            expect((yield* readObjects(peer.backend, all)).rows).toHaveLength(1);
            yield* bob.backend.applyAction({
                name: "remove",
                id: "remove",
                parameters: { document: "shortcut" },
            });
            expect(yield* Effect.isFailure(readObjects(peer.backend, all))).toBe(true);
        }).pipe(Effect.provide(tracked));
    }
);

it.live("forwards a reference across a read-through replica and rechecks its authority", () =>
    Effect.gen(function* () {
        const host = yield* makeHost();
        const cached = provide(cachedProxy(documents), { upstream: app });
        yield* host.deploy("cache", build(cached));
        const root = yield* host.bind("cache", documents);
        const alice = yield* root.get(principal);
        yield* alice.backend.applyAction(add("one"));
        const ref = (yield* handles(alice))[0]!.editor;
        const bound = yield* alice.open(ref);
        yield* bound.backend.applyAction(append);
        expect((yield* readObjects(bound.backend, all)).rows).toHaveLength(1);
        yield* alice.backend.applyAction({ id: "remove", name: "remove", parameters: { document: "one" } });
        expect(yield* Effect.isFailure(readObjects(bound.backend, all))).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(memory), Effect.timeout(4500))
);

it.effect.prop(
    "a reference revoked during activation never escapes, while unrelated opens keep making progress",
    [Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 6 })), Schema.Boolean],
    ([readers, replace]) =>
        Effect.gen(function* () {
            const entered = yield* Deferred.make<void>();
            const resume = yield* Deferred.make<void>();
            let delayed = false;
            const platform = yield* Platform;
            const host = yield* makeHost().pipe(
                Effect.provideService(Platform, {
                    acquire: (partition) =>
                        Effect.gen(function* () {
                            if (delayed) {
                                delayed = false;
                                yield* Deferred.succeed(entered, undefined);
                                yield* Deferred.await(resume);
                            }
                            return yield* platform.acquire(partition);
                        }),
                })
            );
            yield* host.deploy("files", graph);
            const root = yield* (yield* host.bind("files", documents)).get(principal);
            yield* root.backend.applyAction(add("changing"));
            yield* root.backend.applyAction(add("stable"));
            const rows = yield* handles(root);
            const ref = rows.find((r) => r.id === "changing")!.editor;
            const stable = rows.find((r) => r.id === "stable")!.editor;
            delayed = true;
            const opening = yield* Effect.forkScoped(Effect.result(root.open(ref)));
            yield* Deferred.await(entered);
            yield* root.backend.applyAction({
                name: replace ? "replace" : "remove",
                id: "revoke",
                parameters: { document: "changing" },
            });
            const others = yield* Effect.all(
                Array.from({ length: readers }, () => root.open(stable)),
                { concurrency: "unbounded" }
            );
            yield* others[0]!.backend.applyAction(append);
            expect((yield* readObjects(others[readers - 1]!.backend, all)).rows).toHaveLength(1);
            yield* Deferred.succeed(resume, undefined);
            expect((yield* Fiber.join(opening))._tag).toBe("Failure");
            expect(yield* Effect.isFailure(root.open(ref))).toBe(true);
            if (replace) {
                const next = (yield* handles(root)).find((r) => r.id === "changing")!.editor;
                expect((yield* readObjects((yield* root.open(next)).backend, all)).rows).toEqual([]);
            }
        }).pipe(Effect.provide(memory)),
    { arbitrary: { runs: 10, seed: "open-under-revocation" } }
);

it.live(
    "revocation fences journal reads and the very next frame of an existing delivery",
    () =>
        Effect.gen(function* () {
            const host = yield* makeHost();
            yield* host.deploy("files", graph);
            const root = yield* (yield* host.bind("files", documents)).get(principal);
            yield* root.backend.applyAction(add("a"));
            const ref = (yield* handles(root))[0]!.editor;
            yield* root.backend.applyAction({
                name: "share",
                id: "share",
                parameters: { id: "b", owner: "alice", editor: ref },
            });
            const alias = (yield* handles(root)).find((row) => row.id === "b")!.editor;
            const { backend } = yield* root.open(ref);
            const peer = yield* root.open(alias);
            const delivery = yield* backend.liveQuery!(objectDocument(all), { delivery: {} });
            const pull = yield* Stream.toPull(delivery.frames);
            const [initial] = yield* pull;
            const ack = delivery.acknowledge({ streamId: initial.streamId, sequence: initial.sequence });
            yield* ack;
            yield* root.backend.applyAction({ name: "remove", id: "remove", parameters: { document: "a" } });
            yield* peer.backend.applyAction(append);
            expect(yield* Effect.isFailure(pull)).toBe(true);
            expect(yield* Effect.isFailure(ack)).toBe(true);
            expect(yield* Effect.isFailure(backend.changes!.pull({}))).toBe(true);
            expect((yield* readObjects(peer.backend, all)).rows).toHaveLength(1);
        }).pipe(Effect.scoped, Effect.provide(memory), Effect.timeout("5 seconds")),
    10000
);

it.effect("an untyped action parameter cannot turn guessed data into a grant", () =>
    Effect.gen(function* () {
        // A dynamic definition can pass unknown input through to a typed assignment.
        const unsafe = structuredClone(documents);
        const share = unsafe.actionTypes.find((action) => action.name === "share")!;
        share.parameters.find((p) => p.name === "editor")!.type = { kind: "unknown", value: {} };
        const root = provide(implementOntology(unsafe), { editor: editing });
        const host = yield* makeHost();
        yield* host.deploy("files", build(root));
        const home = yield* host.bind("files", unsafe);
        const alice = yield* home.get(principal);
        yield* alice.backend.applyAction(add("a"));
        const ref = (yield* handles(alice))[0]!.editor;
        const bob = yield* home.get({ ...principal, user: "bob" });
        const fake = yield* Effect.result(
            bob.backend.applyAction({
                name: "share",
                id: "forgery",
                parameters: { id: "b", owner: "bob", editor: ref },
            })
        );
        expect(fake._tag).toBe("Failure");
        expect(yield* handles(bob)).toEqual([]);
    }).pipe(Effect.provide(memory))
);

it.effect("a redeployment cannot silently redirect saved references to a new store", () =>
    Effect.gen(function* () {
        const host = yield* makeHost();
        yield* host.deploy("files", graph);
        const moved = build(
            provide(workspace, {
                editor: owned(implementOntology(editor), { storage: volatileStorage() }),
            })
        );
        expect(yield* Effect.result(host.deploy("files", moved))).toMatchObject({
            _tag: "Failure",
            failure: { kind: "Conflict" },
        });
        const home = yield* host.bind("files", documents);
        const initial = yield* home.get(principal);
        yield* initial.backend.applyAction(add("doc"));
        const ref = (yield* handles(initial))[0]!.editor;
        const current = yield* initial.open(ref);
        yield* current.backend.applyAction(append);
        // The target's durable address is independent of incidental import names.
        const health = s.ontology({ id: "health" });
        const next = provide(implementOntology(workspace.ontology, { ...workspace, imports: { health } }), {
            editor: editing,
            health: implementOntology(health),
        });
        yield* host.deploy("files", build(next));
        expect(yield* Effect.isFailure(readObjects(current.backend, all))).toBe(true);
        const reopened = yield* (yield* home.get(principal)).open(ref);
        expect((yield* readObjects(reopened.backend, all)).rows).toHaveLength(1);
    }).pipe(Effect.provide(memory))
);

it.live(
    "a reference may itself target a replica, with separate callers and one shared authority",
    () =>
        Effect.gen(function* () {
            const host = yield* makeHost();
            yield* host.deploy(
                "review",
                build(provide(workspace, { editor: provide(cachedProxy(editor), { upstream: editing }) }))
            );
            const root = yield* host.bind("review", documents);
            const authors = yield* root.get(principal);
            const reviewers = yield* root.get({ ...principal, user: "bob" });
            yield* authors.backend.applyAction(add("a"));
            const ref = (yield* handles(authors))[0]!.editor;
            yield* authors.backend.applyAction({
                name: "share",
                id: "alias",
                parameters: { id: "b", owner: "bob", editor: ref },
            });
            const alias = (yield* handles(reviewers))[0]!.editor;
            const source = yield* authors.open(ref);
            const peer = yield* reviewers.open(alias);
            const pull = yield* Stream.toPull(
                materializeQuery(liveQuery(peer.backend, peer.ir, objectDocument(all)))
            );
            expect(yield* pull).toEqual([{ rows: [] }]);
            yield* source.backend.applyAction(append);
            // The two callers have separate caches. Wait for the peer's live
            // delivery instead of assuming the writer's receipt flushes both.
            expect(yield* pull).toEqual([{ rows: [{ value: append.parameters }] }]);
            expect((yield* readObjects(peer.backend, all)).rows).toHaveLength(1);
            expect(yield* Effect.isFailure(peer.backend.applyAction({ ...append, id: "blocked" }))).toBe(
                true
            );
            yield* reviewers.backend.applyAction({
                name: "remove",
                id: "revoke",
                parameters: { document: "b" },
            });
            expect(yield* Effect.isFailure(readObjects(peer.backend, all))).toBe(true);
            expect((yield* readObjects(source.backend, all)).rows).toHaveLength(1);
        }).pipe(Effect.scoped, Effect.provide(memory), Effect.timeout("10 seconds")),
    15000
);
