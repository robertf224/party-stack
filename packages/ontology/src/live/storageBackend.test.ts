import { createRequire } from "node:module";
import {
    createOntologyReplica,
    Type,
    ObjectEdit,
    Expression,
    type OntologyIR,
    type OntologyMutatorRegistry,
    type OntologyFunctionRegistry,
} from "@party-stack/ontology";
import { eq, contains, queryBuilder } from "@party-stack/ontology-spec/query";
import { collectByteBlob } from "@party-stack/ontology-storage/blobs";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { makeSQLiteTestBackend } from "../testing/sqliteBackend.js";
import type { OntologyReplica } from "./OntologyReplica.js";

interface TestDatabase {
    close: () => void;
    exec: (sql: string) => void;
    prepare: (sql: string) => {
        all: (...params: unknown[]) => unknown[];
        get: (...params: unknown[]) => unknown;
        run: (...params: unknown[]) => unknown;
    };
    transaction: (fn: () => void) => () => void;
}

const require = createRequire(import.meta.url);
const BetterSqlite3 = require("better-sqlite3") as unknown;
const Database = BetterSqlite3 as new (path: string) => TestDatabase;

const ir: OntologyIR = {
    types: [
        {
            name: "NoteMeta",
            description: "Note metadata",
            type: Type.struct({
                fields: [
                    { name: "priority", displayName: "Priority", type: Type.integer({}) },
                    { name: "source", displayName: "Source", type: Type.string({}) },
                ],
            }),
        },
    ],
    objectTypes: [
        {
            name: "Author",
            displayName: "Author",
            pluralDisplayName: "Authors",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "email", displayName: "Email", type: Type.string({}) },
            ],
        },
        {
            name: "Note",
            displayName: "Note",
            pluralDisplayName: "Notes",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "title", displayName: "Title", type: Type.string({}) },
                { name: "ownerEmail", displayName: "Owner email", type: Type.string({}) },
                { name: "authorId", displayName: "Author ID", type: Type.string({}) },
                {
                    name: "tags",
                    displayName: "Tags",
                    type: Type.list({ elementType: Type.string({}) }),
                },
                {
                    name: "meta",
                    displayName: "Meta",
                    type: Type.reference({ name: "NoteMeta" }),
                },
                { name: "updatedAt", displayName: "Updated at", type: Type.timestamp({}) },
            ],
        },
        {
            name: "NoteAttachment",
            displayName: "Note attachment",
            pluralDisplayName: "Note attachments",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "noteId", displayName: "Note ID", type: Type.string({}) },
                { name: "attachment", displayName: "Attachment", type: Type.attachment({}) },
            ],
        },
    ],
    linkTypes: [
        {
            id: "note-author",
            source: { objectType: "Note", name: "notes", displayName: "Notes" },
            target: { objectType: "Author", name: "author", displayName: "Author" },
            foreignKey: "authorId",
            cardinality: "many",
        },
    ],
    actionTypes: [
        {
            name: "createAuthor",
            displayName: "Create author",
            parameters: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "email", displayName: "Email", type: Type.string({}) },
            ],
            program: {
                kind: "atomic",
                edits: [
                    ObjectEdit.createObject({
                        objectType: "Author",
                        values: [
                            {
                                property: ["id"],
                                value: Expression.inputReference({ name: "id" }),
                            },
                            {
                                property: ["email"],
                                value: Expression.inputReference({ name: "email" }),
                            },
                        ],
                    }),
                ],
            },
        },
        {
            name: "createNote",
            displayName: "Create note",
            parameters: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "title", displayName: "Title", type: Type.string({}) },
                {
                    name: "ownerEmail",
                    displayName: "Owner email",
                    type: Type.string({}),
                    defaultValue: Expression.getAt({
                        source: Expression.contextReference({ name: "profile" }),
                        path: ["email"],
                    }),
                },
                {
                    name: "author",
                    displayName: "Author",
                    type: Type.objectReference({ objectType: "Author" }),
                },
                {
                    name: "tags",
                    displayName: "Tags",
                    type: Type.list({ elementType: Type.string({}) }),
                },
                {
                    name: "meta",
                    displayName: "Meta",
                    type: Type.reference({ name: "NoteMeta" }),
                },
            ],
            program: {
                kind: "atomic",
                edits: [
                    ObjectEdit.createObject({
                        objectType: "Note",
                        values: [
                            {
                                property: ["id"],
                                value: Expression.inputReference({ name: "id" }),
                            },
                            {
                                property: ["title"],
                                value: Expression.inputReference({ name: "title" }),
                            },
                            {
                                property: ["ownerEmail"],
                                value: Expression.inputReference({ name: "ownerEmail" }),
                            },
                            {
                                property: ["authorId"],
                                value: Expression.inputReference({ name: "author" }),
                            },
                            {
                                property: ["tags"],
                                value: Expression.inputReference({ name: "tags" }),
                            },
                            {
                                property: ["meta"],
                                value: Expression.inputReference({ name: "meta" }),
                            },
                            {
                                property: ["updatedAt"],
                                value: Expression.now({}),
                            },
                        ],
                    }),
                ],
            },
        },
        {
            name: "createNoteAttachment",
            displayName: "Create note attachment",
            parameters: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                {
                    name: "note",
                    displayName: "Note",
                    type: Type.objectReference({ objectType: "Note" }),
                },
                {
                    name: "attachment",
                    displayName: "Attachment",
                    type: Type.attachment({}),
                },
            ],
            program: {
                kind: "atomic",
                edits: [
                    ObjectEdit.createObject({
                        objectType: "NoteAttachment",
                        values: [
                            {
                                property: ["id"],
                                value: Expression.inputReference({ name: "id" }),
                            },
                            {
                                property: ["noteId"],
                                value: Expression.inputReference({ name: "note" }),
                            },
                            {
                                property: ["attachment"],
                                value: Expression.inputReference({ name: "attachment" }),
                            },
                        ],
                    }),
                    ObjectEdit.updateObject({
                        object: { name: "note" },
                        values: [
                            {
                                property: ["updatedAt"],
                                value: Expression.now({}),
                            },
                        ],
                    }),
                ],
            },
        },
        {
            name: "renameNote",
            displayName: "Rename note",
            parameters: [
                {
                    name: "note",
                    displayName: "Note",
                    type: Type.objectReference({
                        objectType: "Note",
                    }),
                },
                {
                    name: "title",
                    displayName: "Title",
                    type: Type.string({}),
                },
            ],
        },
    ],
    functions: [
        {
            name: "noteTitle",
            displayName: "Note title",
            parameters: [
                {
                    name: "note",
                    displayName: "Note",
                    type: Type.objectReference({
                        objectType: "Note",
                    }),
                },
            ],
            returnType: Type.string({}),
        },
    ],
};

describe("SQLite OntologyReplica MVP acceptance", () => {
    const databases: TestDatabase[] = [];
    const ontologies: Array<{ cleanup: () => Promise<void> }> = [];

    afterEach(async () => {
        for (const ontology of ontologies.splice(0)) {
            await ontology.cleanup();
        }
        for (const database of databases.splice(0)) {
            database.close();
        }
    });

    function createDatabase() {
        const database = new Database(":memory:");
        databases.push(database);
        return database;
    }

    async function createOntology(opts?: { context?: Record<string, unknown>; name?: string }) {
        const database = createDatabase();
        const backendAdapter = makeSQLiteTestBackend({
            ir,
            database,
            name: opts?.name ?? "test",
            context: opts?.context,
        });
        const ontology = await createOntologyReplica({
            ir,
            backend: backendAdapter,
            context: opts?.context,
        });
        ontologies.push(ontology);
        return { database, ontology };
    }

    const query = queryBuilder<{
        objectTypes: {
            Note: { primaryKey: "id"; properties: { id: string; tags: string[] } };
            Author: { primaryKey: "id"; properties: { id: string } };
            NoteAttachment: { primaryKey: "id"; properties: { id: string } };
        };
        actionTypes: {};
        functions: {};
    }>();
    async function readObjectById(
        ontology: OntologyReplica,
        type: "Note" | "Author" | "NoteAttachment",
        id: string
    ) {
        const rows = await ontology.query(
            query.from({ row: type }).where(({ row }) => eq(row.id, id)),
            { readFrom: "replica" }
        );
        return rows[0] as Record<string, unknown> | undefined;
    }

    it("supports primitive, struct, list, object-reference, and defaultValue parameters", async () => {
        const { ontology } = await createOntology({
            context: { profile: { email: "alice@example.com" } },
        });

        await ontology.actions.createAuthor!({
            id: "author-1",
            email: "author@example.com",
        });
        await ontology.actions.createNote!({
            id: "note-1",
            title: "Hello",
            author: "author-1",
            tags: ["mvp", "sqlite"],
            meta: { priority: 2, source: "demo" },
        });

        const note = (await readObjectById(ontology, "Note", "note-1")) as Record<string, unknown>;
        expect(note).toMatchObject({
            id: "note-1",
            title: "Hello",
            ownerEmail: "alice@example.com",
            authorId: "author-1",
            tags: ["mvp", "sqlite"],
            meta: { priority: 2, source: "demo" },
        });
        expect(note.updatedAt).toHaveProperty("epochMilliseconds");
        expect(((await readObjectById(ontology, "Author", "author-1")) as { email: string }).email).toBe(
            "author@example.com"
        );
        expect(ir.linkTypes[0]).toMatchObject({
            foreignKey: "authorId",
            cardinality: "many",
        });
    });

    it("filters list properties with reverse inArray expressions", async () => {
        const { ontology } = await createOntology({
            context: { profile: { email: "alice@example.com" } },
        });

        await ontology.actions.createAuthor!({
            id: "author-1",
            email: "author@example.com",
        });
        await ontology.actions.createNote!({
            id: "note-1",
            title: "SQLite",
            author: "author-1",
            tags: ["database", "sqlite"],
            meta: { priority: 1, source: "test" },
        });
        await ontology.actions.createNote!({
            id: "note-2",
            title: "Foundry",
            author: "author-1",
            tags: ["foundry"],
            meta: { priority: 1, source: "test" },
        });

        const notes = await ontology.query(
            query.from({ note: "Note" }).where(({ note }) => contains(note.tags, "sqlite")),
            { readFrom: "replica" }
        );

        expect(notes.map((note) => note.id)).toEqual(["note-1"]);
    });

    it("persists action mutations and hydrates Temporal values on reload", async () => {
        const { database, ontology } = await createOntology({
            context: { profile: { email: "alice@example.com" } },
        });

        await ontology.actions.createAuthor!({
            id: "author-1",
            email: "author@example.com",
        });
        await ontology.actions.createNote!({
            id: "note-1",
            title: "Hello",
            author: "author-1",
            tags: ["reload"],
            meta: { priority: 1, source: "persist" },
        });
        await ontology.cleanup();
        ontologies.splice(ontologies.indexOf(ontology), 1);

        const reloadedOntology = await createOntologyReplica({
            ir,
            backend: makeSQLiteTestBackend({
                ir: ir,
                database,
                name: "test",
                context: { profile: { email: "alice@example.com" } },
            }),
            context: { profile: { email: "alice@example.com" } },
        });
        ontologies.push(reloadedOntology);

        const note = (await readObjectById(reloadedOntology, "Note", "note-1")) as Record<string, unknown>;
        expect(note?.title).toBe("Hello");
        expect(note?.tags).toEqual(["reload"]);
        expect(note?.meta).toEqual({ priority: 1, source: "persist" });
        expect(note?.updatedAt).toHaveProperty("epochMilliseconds");
    });

    it("executes shared mutators and function handlers authoritatively", async () => {
        const database = createDatabase();
        const mutators = {
            renameNote: async ({ tx, args }) => {
                await tx.mutate.Note!.update(args.note as string, {
                    title: args.title,
                });
            },
        } satisfies OntologyMutatorRegistry;
        const functions = {
            noteTitle: async ({ tx, args }) => {
                const note = await tx.get("Note", args.note as string);
                return note?.title;
            },
        } satisfies OntologyFunctionRegistry;
        const ontology = await createOntologyReplica({
            ir,
            backend: makeSQLiteTestBackend({
                ir,
                database,
                name: "handlers",
                mutators,
                functions,
            }),
        });

        await ontology.actions.createAuthor!({ id: "author-1", email: "alice@example.com" });
        await ontology.actions.createNote!({
            id: "note-1",
            title: "Before",
            ownerEmail: "alice@example.com",
            author: "author-1",
            tags: [],
            meta: { priority: 1, source: "test" },
        });
        await ontology.actions.renameNote!({
            note: "note-1",
            title: "After",
        });

        await expect(
            ontology.functions.noteTitle!({
                note: "note-1",
            })
        ).resolves.toBe("After");
        expect(((await readObjectById(ontology, "Note", "note-1")) as Record<string, unknown>)?.title).toBe(
            "After"
        );
        await ontology.cleanup();
    });

    it("rejects non-declarative actions without a mutator", async () => {
        const database = createDatabase();
        const ontology = await createOntologyReplica({
            ir,
            backend: makeSQLiteTestBackend({
                ir,
                database,
                name: "missing-mutator",
            }),
        });

        await expect(
            ontology.actions.renameNote!({
                note: "note-1",
                title: "After",
            })
        ).rejects.toMatchObject({ _tag: "BackendError", kind: "NotImplemented" });
        await ontology.cleanup();
    });

    it("stores action attachment uploads in SQLite", async () => {
        const { ontology } = await createOntology({
            context: { profile: { email: "alice@example.com" } },
        });

        await ontology.actions.createAuthor!({
            id: "author-1",
            email: "author@example.com",
        });
        await ontology.actions.createNote!({
            id: "note-1",
            title: "Hello",
            author: "author-1",
            tags: [],
            meta: { priority: 0, source: "attachment" },
        });
        const creation = await ontology.attachments.create(
            new File(["hello attachment"], "hello.txt", { type: "text/plain" }),
            {
                target: {
                    kind: "objectProperty",
                    objectType: "NoteAttachment",
                    property: "attachment",
                },
            }
        );
        const attachment = creation.attachment;

        await ontology.actions.createNoteAttachment!({
            id: "attachment-object-1",
            note: "note-1",
            attachment,
        });

        const metadata = await ontology.attachments.metadata(attachment);
        const blob = await ontology.attachments.blob(attachment);

        expect(metadata).toMatchObject({
            name: "hello.txt",
            size: 16,
            type: "text/plain",
        });
        expect(await blob.text()).toBe("hello attachment");
        expect(
            (
                (await readObjectById(ontology, "NoteAttachment", "attachment-object-1")) as {
                    noteId: string;
                }
            ).noteId
        ).toBe("note-1");
    });

    it("reads only the attachment view's bytes from a shared buffer", async () => {
        const database = createDatabase();
        const backend = makeSQLiteTestBackend({ ir, database });
        const buffer = new SharedArrayBuffer(8);
        const bytes = new Uint8Array(buffer, 2, 4);
        bytes.set(new TextEncoder().encode("test"));
        const prepare = database.prepare.bind(database);
        database.prepare = (sql) => {
            const statement = prepare(sql);
            if (sql.includes("SELECT bytes FROM party_blob_chunks")) {
                return {
                    ...statement,
                    all: (...parameters: unknown[]) => (parameters.at(-1) === 0 ? [{ bytes }] : []),
                };
            }
            return statement;
        };
        const blob = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const service = yield* backend;
                    yield* service.attachments!.stage!(
                        { id: "shared" },
                        new Blob(["test"], { type: "text/plain" })
                    );
                    return yield* collectByteBlob(
                        yield* service.attachments!.read({ id: "shared", type: "text/plain" })
                    );
                })
            )
        );
        bytes.fill(0);
        expect(await (await Effect.runPromise(collectByteBlob(blob))).text()).toBe("test");
    });

    it("supports safe initialization and idempotent cleanup", async () => {
        const { ontology } = await createOntology({
            context: { profile: { email: "alice@example.com" } },
        });

        await ontology.cleanup();
        await expect(ontology.cleanup()).resolves.toBeUndefined();
    });
});
