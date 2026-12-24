import { it } from "@effect/vitest";
import { liveQuery, materializeQuery, objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import {
    defineModule,
    provide,
    replicated,
    schema as s,
    requirements,
    type OntologyReference,
} from "@party-stack/ontology-spec";
import { createOntology, deleteObject, updateObject } from "@party-stack/ontology-spec/program";
import { context, field, eq, selectField, sub, literal } from "@party-stack/ontology-spec/query/ir";
import { build, decodeGraph, encodeGraph } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Runtime, Runtimes } from "@party-stack/runtime";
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
    context: { type: s.struct({ user: s.string() }) },
    objectTypes: { Run: s.objectType({ primaryKey: "id", properties: text }) },
    actionTypes: ({ createObject }) => ({
        append: s.actionType({
            parameters: text,
            program: (args) => [createObject("Run", { id: args.id, text: args.text })],
        }),
    }),
    policy: {
        objects: { select: [sub("runs", publicFields("Run", ["id", "text"]))] },
        actions: [{ actionType: "append", check: eq(context("user"), literal("alice")) }],
    },
});
const editing = defineModule({ ontology: editor });
const handle = s.ontologyReference(editor);
const fields = { id: s.string(), owner: s.string() };
const documents = s.ontology({
    id: "workspace",
    context: { type: s.struct({ tenant: s.string(), user: s.string() }), partition: [["tenant"]] },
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
                    where: eq(field("row", "owner"), context("user")),
                }),
            ],
        },
        actions: [
            {
                actionType: "add",
                check: literal(true),
                bind: [{ parameter: "owner", expression: context("user") }],
            },
            ...["share", "replace", "remove"].map((actionType) => ({ actionType, check: literal(true) })),
        ],
    },
});
const workspace = defineModule({ ontology: documents });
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
    const value = yield* view.backend.query({
        select: [sub("documents", publicFields("Document", ["id", "editor", "decoy"]))],
    });
    return value.documents as { id: string; editor: OntologyReference<"editor">; decoy: OntologyReference }[];
});
const memory = Runtimes.layer(MemoryRuntime.layer);

it("the property declares a reference without giving the application a selector for arbitrary instances", () => {
    expectTypeOf<typeof handle.Type>().toEqualTypeOf<OntologyReference<"editor">>();
    expect(requirements(workspace)).toEqual([["editor"]]);
    expect(requirements(app)).toEqual([]);
    expect(graph.nodes[graph.root]!.imports.editor?.reference).toBe(true);
    // An implementation-only field must never turn a required version into a fixed grant.
    const hidden = provide(defineModule({ ontology: documents, exports: {}, imports: { editor } }), {
        editor: editing,
    });
    const hiddenGraph = build(hidden);
    expect(hiddenGraph.nodes[hiddenGraph.root]!.imports.editor?.reference).toBe(true);
    expect(() => build(workspace)).toThrow(/Missing module import/);
    const ordinary = provide(defineModule({ ...workspace, imports: { singleton: editor } }), {
        singleton: editing,
    });
    expect(() => build(ordinary)).toThrow(/Missing module import/);
    // @ts-expect-error The declared reference slot is already satisfied.
    expect(() => provide(app, { editor: editing })).toThrow(/Already provided/);
    // @ts-expect-error An ordinary module without references has no editor slot.
    expect(() => provide(editing, { editor: editing })).toThrow(/Unknown import/);
    const other = defineModule({ ontology: s.ontology({ id: "other" }) });
    expect(() => build(provide(workspace, { editor: other }))).toThrow(/Unexpected reference target/);
});

it.effect(
    "allocates in an action, opens once on demand, and keeps current grants and child policy independent",
    () => {
        let starts = 0;
        const tracked = Runtimes.layer(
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
                expect(yield* Effect.isFailure(alice.ontologies.open(forged))).toBe(true);
            expect(yield* Effect.isFailure(bob.ontologies.open(ref))).toBe(true);
            const share = {
                id: "share",
                name: "share",
                parameters: { id: "shortcut", owner: "bob", editor: ref },
            };
            expect(yield* Effect.isFailure(bob.backend.applyAction(share))).toBe(true);
            expect(starts).toBe(count);
            const sessions = yield* Effect.all(
                Array.from({ length: 6 }, () => alice.ontologies.open(ref)),
                { concurrency: "unbounded" }
            );
            expect(starts).toBe(count + 1);
            const first = sessions[0]!;
            expect(first.context).toEqual({ user: "alice" });
            yield* first.backend.applyAction(append);
            expect((yield* sessions[1]!.backend.query(all)).rows).toHaveLength(1);
            expect((yield* (yield* alice.ontologies.open(second)).backend.query(all)).rows).toHaveLength(0);
            yield* alice.backend.applyAction(share);
            const copy = (yield* handles(bob))[0]!.editor;
            expect(copy.id).toBe(ref.id);
            expect(copy.source?.primaryKey).toBe("shortcut");
            const peer = yield* bob.ontologies.open(copy);
            expect((yield* peer.backend.query(all)).rows).toHaveLength(1);
            expect(yield* Effect.isFailure(peer.backend.applyAction({ ...append, id: "bob" }))).toBe(true);
            const other = yield* root.get({ ...principal, tenant: "two" });
            expect(yield* Effect.isFailure(other.ontologies.open(ref))).toBe(true);
            yield* alice.backend.applyAction({
                name: "replace",
                id: "swap",
                parameters: { document: "first" },
            });
            expect(yield* Effect.isFailure(first.backend.query(all))).toBe(true);
            expect(yield* Effect.isFailure(alice.ontologies.open(ref))).toBe(true);
            expect((yield* peer.backend.query(all)).rows).toHaveLength(1);
            yield* bob.backend.applyAction({
                name: "remove",
                id: "remove",
                parameters: { document: "shortcut" },
            });
            expect(yield* Effect.isFailure(peer.backend.query(all))).toBe(true);
        }).pipe(Effect.provide(tracked));
    }
);

it.live("forwards a reference across a read-through replica and rechecks its authority", () =>
    Effect.gen(function* () {
        const host = yield* makeHost();
        const cached = provide(replicated(documents), { upstream: app });
        yield* host.deploy("cache", build(cached));
        const root = yield* host.bind("cache", documents);
        const alice = yield* root.get(principal);
        yield* alice.backend.applyAction(add("one"));
        const ref = (yield* handles(alice))[0]!.editor;
        const bound = yield* alice.ontologies.open(ref);
        yield* bound.backend.applyAction(append);
        expect((yield* bound.backend.query(all)).rows).toHaveLength(1);
        yield* alice.backend.applyAction({ id: "remove", name: "remove", parameters: { document: "one" } });
        expect(yield* Effect.isFailure(bound.backend.query(all))).toBe(true);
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
            const platform = yield* Runtimes;
            const host = yield* makeHost().pipe(
                Effect.provideService(Runtimes, {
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
            const opening = yield* Effect.forkScoped(Effect.result(root.ontologies.open(ref)));
            yield* Deferred.await(entered);
            yield* root.backend.applyAction({
                name: replace ? "replace" : "remove",
                id: "revoke",
                parameters: { document: "changing" },
            });
            const others = yield* Effect.all(
                Array.from({ length: readers }, () => root.ontologies.open(stable)),
                { concurrency: "unbounded" }
            );
            yield* others[0]!.backend.applyAction(append);
            expect((yield* others[readers - 1]!.backend.query(all)).rows).toHaveLength(1);
            yield* Deferred.succeed(resume, undefined);
            expect((yield* Fiber.join(opening))._tag).toBe("Failure");
            expect(yield* Effect.isFailure(root.ontologies.open(ref))).toBe(true);
            if (replace) {
                const next = (yield* handles(root)).find((r) => r.id === "changing")!.editor;
                expect((yield* (yield* root.ontologies.open(next)).backend.query(all)).rows).toEqual([]);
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
            const { backend } = yield* root.ontologies.open(ref);
            const peer = yield* root.ontologies.open(alias);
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
            expect((yield* peer.backend.query(all)).rows).toHaveLength(1);
        }).pipe(Effect.scoped, Effect.provide(memory), Effect.timeout("5 seconds")),
    10000
);

it.effect("an untyped action parameter cannot turn guessed data into a grant", () =>
    Effect.gen(function* () {
        // A dynamic definition can pass unknown input through to a typed assignment.
        const unsafe = structuredClone(documents);
        const share = unsafe.actionTypes.find((action) => action.name === "share")!;
        share.parameters.find((p) => p.name === "editor")!.type = { kind: "unknown", value: {} };
        const root = provide(defineModule({ ontology: unsafe }), { editor: editing });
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
                editor: defineModule({
                    ontology: { ...editor, context: { ...editor.context!, partition: [["user"]] } },
                }),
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
        const current = yield* initial.ontologies.open(ref);
        yield* current.backend.applyAction(append);
        // The target's durable address is independent of incidental import names.
        const health = s.ontology({ id: "health" });
        const next = provide(defineModule({ ...workspace, imports: { health } }), {
            editor: editing,
            health: defineModule({ ontology: health }),
        });
        yield* host.deploy("files", build(next));
        expect(yield* Effect.isFailure(current.backend.query(all))).toBe(true);
        const reopened = yield* (yield* home.get(principal)).ontologies.open(ref);
        expect((yield* reopened.backend.query(all)).rows).toHaveLength(1);
    }).pipe(Effect.provide(memory))
);

it.live(
    "a reference may itself target a replica, with separate callers and one shared authority",
    () =>
        Effect.gen(function* () {
            const host = yield* makeHost();
            yield* host.deploy(
                "review",
                build(provide(workspace, { editor: provide(replicated(editor), { upstream: editing }) }))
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
            const source = yield* authors.ontologies.open(ref);
            const peer = yield* reviewers.ontologies.open(alias);
            const pull = yield* Stream.toPull(
                materializeQuery(liveQuery(peer.backend, peer.ir, objectDocument(all)))
            );
            expect(yield* pull).toEqual([{ rows: [] }]);
            yield* source.backend.applyAction(append);
            // The two callers have separate caches. Wait for the peer's live
            // delivery instead of assuming the writer's receipt flushes both.
            expect(yield* pull).toEqual([{ rows: [{ value: append.parameters }] }]);
            expect((yield* peer.backend.query(all)).rows).toHaveLength(1);
            expect(yield* Effect.isFailure(peer.backend.applyAction({ ...append, id: "blocked" }))).toBe(
                true
            );
            yield* reviewers.backend.applyAction({
                name: "remove",
                id: "revoke",
                parameters: { document: "b" },
            });
            expect(yield* Effect.isFailure(peer.backend.query(all))).toBe(true);
            expect((yield* source.backend.query(all)).rows).toHaveLength(1);
        }).pipe(Effect.scoped, Effect.provide(memory), Effect.timeout("10 seconds")),
    15000
);
