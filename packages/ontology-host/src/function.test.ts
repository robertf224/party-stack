import { it } from "@effect/vitest";
import {
    implementOntology as makeImplementation,
    provide,
    schema as s,
    type OntologyClient,
    type OntologyReference,
} from "@party-stack/ontology-spec";
import { createOntology } from "@party-stack/ontology-spec/program";
import { queryBuilder } from "@party-stack/ontology-spec/query";
import {
    user as currentUser,
    eq,
    field,
    literal,
    selectField,
    sub,
} from "@party-stack/ontology-spec/query/ir";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
import { expect } from "vite-plus/test";
import { makeHost } from "./index.js";

const id = s.string();
const notes = s.ontology({
    id: "notes",
    objectTypes: { Note: s.objectType({ primaryKey: "id", properties: { id } }) },
    actionTypes: ({ createObject }) => ({
        write: s.actionType({ parameters: { id }, program: (args) => [createObject("Note", args)] }),
    }),
});
const documents = {
    from: { source: { objectType: "Doc" }, binding: "d" },
    select: [selectField("id", field("d", "id")), selectField("notes", field("d", "notes"))],
};
const workspace = s.ontology({
    id: "docs",
    user: id,
    objectTypes: {
        Doc: s.objectType({ primaryKey: "id", properties: { id, notes: s.ontologyReference(notes) } }),
    },
    actionTypes: ({ createObject }) => ({
        create: s.actionType({
            parameters: { id },
            program: ({ id }) => [createObject("Doc", { id, notes: createOntology(notes) })],
        }),
    }),
    functions: {
        summary: s.functionSignature({ parameters: {}, returnType: id }),
        count: s.functionSignature({ parameters: {}, returnType: s.integer() }),
    },
    policy: {
        objects: {
            select: [sub("visible", { ...documents, where: eq(currentUser(), literal("reader")) })],
        },
        actions: [{ actionType: "create", check: literal(true) }],
        functions: [
            { function: "summary", check: literal(true) },
            {
                function: "count",
                check: literal(true),
                additionalObjects: { select: [sub("all", documents)] },
            },
        ],
    },
});
const docQuery = queryBuilder<typeof workspace.Type>().from({ d: "Doc" });
const notesQuery = queryBuilder<typeof notes.Type>().from({ n: "Note" });
const imports = { pinned: notes, notes: { ontology: notes, range: "^1.0.0" } } as const;
const release = build(
    provide(
        makeImplementation(workspace, {
            imports,
            functions: {
                summary: { javascript: "summary", export: "default" },
                count: { javascript: "count", export: "default" },
            },
        }),
        {
            pinned: makeImplementation(notes),
            notes: makeImplementation(notes, { version: "1.2.0" }),
        }
    )
);

it.live(
    "a scoped SDK uses the caller's snapshot, typed imports and row grants in async and Effect handlers",
    () =>
        Effect.gen(function* () {
            let escaped: OntologyClient<typeof workspace.Type> | undefined;
            let stored: OntologyReference<"notes", typeof notes.Type> | undefined;
            let rejected = false;
            const granted: number[] = [];
            const module = makeImplementation(workspace, {
                imports,
                functions: {
                    summary: async (_, ctx) => {
                        const { user, session } = ctx;
                        expect("ontology" in ctx).toBe(false);
                        if (false) {
                            // @ts-expect-error The row, not the version constraint, grants an instance.
                            void ctx.env.notes;
                            // @ts-expect-error No mutations on a function's borrowed snapshot.
                            void ctx.actions;
                            // @ts-expect-error The original principal's private fields are absent.
                            void session.extra;
                            // @ts-expect-error Identity is separate from session claims.
                            void session.user;
                        }
                        escaped = ctx;
                        const [doc] = await ctx.query(docQuery);
                        if (!doc) return user + "-empty";
                        stored = doc.notes;
                        const target = await ctx.open(doc.notes);
                        const pinned = await ctx.open(ctx.env.pinned);
                        try {
                            await ctx.open({ ...ctx.env.pinned });
                        } catch {
                            rejected = true;
                        }
                        const [note] = await target.query(notesQuery);
                        return [
                            user,
                            doc.id,
                            note?.id ?? "empty",
                            (await pinned.query(notesQuery)).length,
                        ].join("-");
                    },
                    count: (_, { effect }) =>
                        Effect.gen(function* () {
                            const rows = yield* effect.query(docQuery);
                            granted.push(rows.length);
                            const view = yield* effect.open(rows[0]!.notes);
                            return (yield* view.query(notesQuery)).length;
                        }),
                },
            });
            const host = yield* makeHost({
                loadJavaScript: ({ source }) =>
                    Effect.succeed({ default: module.functions[source as "count" | "summary"] }),
            });
            yield* host.deploy("app", release);
            const app = yield* host.bind("app", workspace);
            const reader = yield* app.get({ user: "reader" });
            const other = yield* app.get({ user: "guest" });
            yield* reader.backend.applyAction({ id: "new", name: "create", parameters: { id: "doc" } });
            expect(yield* reader.backend.executeFunction("summary", {})).toBe("reader-doc-empty-0");
            expect(rejected).toBe(true);
            const target = yield* reader.open(stored!);
            yield* target.backend.applyAction({ id: "new", name: "write", parameters: { id: "text" } });
            const leaked = escaped!;
            expect(yield* Effect.isFailure(leaked.effect.query(docQuery))).toBe(true);
            yield* Effect.promise(() => expect(leaked.query(docQuery)).rejects.toBeDefined());
            expect(yield* reader.backend.executeFunction("summary", {})).toBe("reader-doc-text-0");
            expect(yield* reader.backend.executeFunction("count", {})).toBe(1);
            expect(yield* other.backend.executeFunction("summary", {})).toBe("guest-empty");
            expect(yield* Effect.isFailure(other.backend.executeFunction("count", {}))).toBe(true);
            expect(granted).toEqual([1, 1]);
        }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
);
