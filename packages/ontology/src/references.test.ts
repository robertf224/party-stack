import { makeHost } from "@party-stack/ontology-host";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { schema as s, type OntologyReference } from "@party-stack/ontology-spec";
import { queryBuilder } from "@party-stack/ontology-spec/query";
import { MemoryRuntime, Runtime, Runtimes, type RuntimesLayer } from "@party-stack/runtime";
import { Deferred, Effect, Layer } from "effect";
import { expect, expectTypeOf, test } from "vite-plus/test";
import { createOntologyReplica, type ReferencedReplica } from "./live/OntologyReplica.js";
import { localClient } from "./local.js";
import { build, defineModule } from "./module.js";
import { createOntology, deleteObject } from "./program.js";

const run = { id: s.string(), text: s.string() };
const editor = s.ontology({
    id: "editor",
    objectTypes: { Run: s.objectType({ primaryKey: "id", properties: run }) },
    actionTypes: ({ createObject }) => ({
        append: s.actionType({
            parameters: run,
            program: ({ id, text }) => [createObject("Run", { id, text })],
        }),
    }),
});
const workspace = s.ontology({
    id: "workspace",
    objectTypes: {
        Document: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), editor: s.ontologyReference(editor) },
        }),
    },
    actionTypes: ({ createObject, objectReference }) => ({
        add: s.actionType({
            parameters: { id: s.string() },
            program: ({ id }) => [createObject("Document", { id, editor: createOntology(editor) })],
        }),
        remove: s.actionType({
            parameters: { document: objectReference("Document") },
            program: ({ document }) => [deleteObject(document)],
        }),
    }),
});
const app = defineModule({ ontology: workspace, references: [defineModule({ ontology: editor })] });
const documents = queryBuilder<typeof workspace.Type>()
    .from({ d: "Document" })
    .select(({ d }) => ({ editor: d.editor }));
const runs = queryBuilder<typeof editor.Type>().from({ r: "Run" });
const open = (runtime?: RuntimesLayer, beforeSubmit: Effect.Effect<void> = Effect.void) =>
    createOntologyReplica<typeof workspace.Type>({
        runtime,
        // This access path belongs only to the parent. "Document" does not exist in a child.
        cache: {
            indexes: {
                pinned: [
                    {
                        name: "documents",
                        kind: "ordered",
                        objectType: "Document",
                        expressions: [{ kind: "inputReference", value: { name: "id" } }],
                    },
                ],
            },
        },
        client: localClient(
            Effect.gen(function* () {
                const platform = yield* Layer.build(Runtimes.layer(MemoryRuntime.layer));
                const host = yield* makeHost({ authorize: () => Effect.succeed(true) }).pipe(
                    Effect.provideContext(platform)
                );
                yield* host.deploy("docs", build(app));
                const root = yield* host.bind("docs", workspace);
                return yield* makeOntologyServer({ bind: () => root.get({}) });
            })
        ).pipe(
            Effect.flatMap((client) => client.ontology()),
            Effect.map((endpoint) => ({
                ...endpoint,
                backend: {
                    ...endpoint.backend,
                    applyAction: (request) =>
                        beforeSubmit.pipe(Effect.andThen(endpoint.backend.applyAction(request))),
                },
            }))
        ),
    });

test("a replicated reference opens a shared typed child whose grants are rechecked even on a cache hit", async () => {
    const root = await open();
    try {
        await root.actions.add({ id: "doc" });
        const [row] = await root.query(documents, { readFrom: "replica" });
        const ref = row!.editor;
        expectTypeOf(ref).toEqualTypeOf<OntologyReference<"editor">>();
        expect(ref).toMatchObject({
            ontology: "editor",
            source: { objectType: "Document", primaryKey: "doc", property: "editor" },
        });
        expect(await root.query(documents, { readFrom: "local" })).toEqual([row]);
        const [a, b] = await Promise.all([
            root.ontologies.open(ref, editor),
            root.ontologies.open(ref, editor),
        ]);
        expectTypeOf(a).toEqualTypeOf<ReferencedReplica<typeof editor.Type>>();
        expect(a.address.path.map((hop) => hop.reference)).toEqual([ref]);
        expect(JSON.parse(JSON.stringify(a.address))).toEqual(b.address);
        expect(a.replica).toBe(b.replica);
        await a.cleanup();
        const value = { id: "1", text: "hello" };
        await b.actions.append(value);
        expect(await b.query(runs, { readFrom: "replica" })).toEqual([value]);
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const other = yield* root.effect.ontologies.open(ref, editor);
                    expect(other.view.replica).toBe(b.replica);
                })
            )
        );
        await expect(root.ontologies.open(ref, s.ontology({ id: "editor" }))).rejects.toMatchObject({
            kind: "SchemaMismatch",
        });
        // @ts-expect-error The declared target is editor, not workspace.
        await expect(root.ontologies.open(ref, workspace)).rejects.toMatchObject({ kind: "SchemaMismatch" });
        await root.actions.remove({ document: "doc" });
        await expect(root.ontologies.open(ref, editor)).rejects.toBeDefined();
        await expect(b.query(runs)).rejects.toBeDefined();
        await b.cleanup();
    } finally {
        await root.cleanup();
    }
}, 15000);

test("reopening a released child reuses committed state and cannot outlive the parent", async () => {
    const root = await open();
    try {
        await root.actions.add({ id: "doc" });
        const ref = (await root.query(documents))[0]!.editor;
        const a = await root.ontologies.open(ref, editor);
        const value = { id: "1", text: "saved" };
        await a.actions.append(value);
        await a.cleanup();
        const b = await root.ontologies.open(ref, editor);
        expect(await b.query(runs)).toEqual([value]);
        await root.cleanup();
        await expect(b.query(runs)).rejects.toBeDefined();
        await expect(root.ontologies.open(ref, editor)).rejects.toBeDefined();
        await b.cleanup();
    } finally {
        await root.cleanup();
    }
}, 15000);

test("a mismatched contract never starts a local child replica or its outbox", async () => {
    let starts = 0;
    const root = await open(
        Runtimes.layer(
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
        )
    );
    try {
        await root.actions.add({ id: "doc" });
        const ref = (await root.query(documents))[0]!.editor;
        const before = starts;
        await expect(root.ontologies.open(ref, s.ontology({ id: "editor" }))).rejects.toMatchObject({
            kind: "SchemaMismatch",
        });
        expect(starts).toBe(before);
        const child = await root.ontologies.open(ref, editor);
        expect(starts).toBe(before + 1);
        await child.cleanup();
    } finally {
        await root.cleanup();
    }
}, 15000);

test("an optimistic allocation is inert until the committed reference replaces it", async () => {
    const release = Deferred.makeUnsafe<void>();
    const root = await open(undefined, Deferred.await(release));
    const live = root.liveQuery(documents, { readFrom: "replica" });
    const stop = live.subscribe(() => {});
    const resume = () => Effect.runSync(Deferred.succeed(release, undefined));
    try {
        await expect.poll(() => live.getSnapshot()).toMatchObject({ status: "ready", data: [] });
        const added = root.actions.add({ id: "pending" }, { visibility: "optimistic" });
        await expect
            .poll(() => live.getSnapshot())
            .toMatchObject({
                status: "ready",
                data: [{ editor: { id: expect.stringMatching(/^optimistic:/) } }],
            });
        const predicted = (await root.query(documents, { readFrom: "local" }))[0]!.editor;
        await expect(root.ontologies.open(predicted, editor)).rejects.toBeDefined();
        resume();
        await added;
        const actual = (await root.query(documents, { readFrom: "replica" }))[0]!.editor;
        expect(actual.id).not.toBe(predicted.id);
        await expect(root.ontologies.open(predicted, editor)).rejects.toBeDefined();
        const child = await root.ontologies.open(actual, editor);
        await child.cleanup();
    } finally {
        resume();
        stop();
        await root.cleanup();
    }
}, 15000);
