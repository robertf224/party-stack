import {
    Type,
    Expression,
    StringConstraint,
    ObjectEdit,
    type OntologyIR,
    type TypeDef,
} from "@party-stack/ontology";
import {
    and,
    user,
    eq,
    exists,
    field,
    input,
    literal,
    selectField,
    sub,
} from "@party-stack/ontology/query/ir";

const property = (name: string, type: TypeDef) => ({ name, displayName: name, type });
const text = () => Type.string({});
const optional = (type: TypeDef) => Type.optional({ type });
const common = [property("id", text()), property("ownerId", text())];
const times = [property("createdAt", Type.timestamp({})), property("updatedAt", Type.timestamp({}))];
const ref = (objectType: string) => Type.objectReference({ objectType });
const value = (name: string) => Expression.inputReference({ name });
const assignment = (name: string) => ({ property: [name], value: value(name) });
const owned = (type: string, binding: string, id: ReturnType<typeof input>) => ({
    from: { source: { objectType: type }, binding },
    where: and(eq(field(binding, "id"), id), eq(field(binding, "ownerId"), user())),
});
const definition = {
    types: [],
    objectTypes: [
        {
            name: "Preferences",
            displayName: "Preferences",
            pluralDisplayName: "Preferences",
            primaryKey: "id",
            icon: { name: "settings" },
            color: "#76b6a3",
            properties: [
                ...common,
                property("foldersWidth", Type.integer({})),
                property("notesWidth", Type.integer({})),
            ],
        },
        {
            name: "Notebook",
            displayName: "Notebook",
            pluralDisplayName: "Notebooks",
            primaryKey: "id",
            icon: { name: "folder" },
            color: "#7eabdf",
            properties: [...common, property("name", text()), property("color", text())],
        },
        {
            name: "Note",
            displayName: "Note",
            pluralDisplayName: "Notes",
            primaryKey: "id",
            icon: { name: "document" },
            color: "#e2b84b",
            properties: [
                ...common,
                property("notebookId", ref("Notebook")),
                property("title", text()),
                property("bodyMarkdown", text()),
                property(
                    "kind",
                    Type.string({
                        constraint: StringConstraint.enum({
                            options: ["note", "secure", "login"].map((value) => ({ value, label: value })),
                        }),
                    })
                ),
                property("favorite", Type.boolean({})),
                property("trashed", Type.boolean({})),
                property("secret", optional(Type.encrypted({ type: text() }))),
                ...times,
            ],
        },
        {
            name: "NoteAttachment",
            displayName: "Attachment",
            pluralDisplayName: "Attachments",
            primaryKey: "id",
            icon: { name: "attachment" },
            color: "#ba93d8",
            properties: [
                ...common,
                property("noteId", ref("Note")),
                property("file", Type.attachment({})),
                property("createdAt", Type.timestamp({})),
            ],
        },
    ],
    linkTypes: [
        {
            id: "notebookNotes",
            source: { objectType: "Note", name: "notes", displayName: "Notes" },
            target: { objectType: "Notebook", name: "notebook", displayName: "Notebook" },
            foreignKey: "notebookId",
            cardinality: "many",
        },
        {
            id: "noteAttachments",
            source: { objectType: "NoteAttachment", name: "attachments", displayName: "Attachments" },
            target: { objectType: "Note", name: "note", displayName: "Note" },
            foreignKey: "noteId",
            cardinality: "many",
        },
    ],
    actionTypes: [
        {
            name: "setPanelWidths",
            displayName: "Set panel widths",
            parameters: [
                property("preferences", ref("Preferences")),
                property("foldersWidth", Type.integer({})),
                property("notesWidth", Type.integer({})),
            ],
            program: {
                kind: "atomic",
                edits: [
                    ObjectEdit.updateObject({
                        object: { name: "preferences" },
                        values: ["foldersWidth", "notesWidth"].map(assignment),
                    }),
                ],
            },
        },
        {
            name: "createNotebook",
            displayName: "New folder",
            parameters: [property("id", text()), property("name", text()), property("color", text())],
            program: {
                kind: "atomic",
                edits: [
                    ObjectEdit.createObject({
                        objectType: "Notebook",
                        values: [
                            ...["id", "name", "color"].map(assignment),
                            { property: ["ownerId"], value: user() },
                        ],
                    }),
                ],
            },
        },
        {
            name: "updateNotebook",
            displayName: "Edit folder",
            parameters: [
                property("notebook", ref("Notebook")),
                property("name", text()),
                property("color", text()),
            ],
            program: {
                kind: "atomic",
                edits: [
                    ObjectEdit.updateObject({
                        object: { name: "notebook" },
                        values: ["name", "color"].map(assignment),
                    }),
                ],
            },
        },
        {
            name: "deleteNotebook",
            displayName: "Delete folder",
            parameters: [property("notebook", ref("Notebook"))],
        },
        {
            name: "createNote",
            displayName: "New note",
            parameters: [
                property("id", text()),
                property("notebookId", ref("Notebook")),
                property("title", text()),
                property("kind", text()),
                property("secret", optional(Type.encrypted({ type: text() }))),
            ],
            program: {
                kind: "atomic",
                edits: [
                    ObjectEdit.createObject({
                        objectType: "Note",
                        values: [
                            ...["id", "notebookId", "title", "kind", "secret"].map(assignment),
                            { property: ["ownerId"], value: user() },
                            { property: ["bodyMarkdown"], value: Expression.literal({ value: "" }) },
                            { property: ["favorite"], value: Expression.literal({ value: false }) },
                            { property: ["trashed"], value: Expression.literal({ value: false }) },
                            ...["createdAt", "updatedAt"].map((name) => ({
                                property: [name],
                                value: Expression.now({}),
                            })),
                        ],
                    }),
                ],
            },
        },
        {
            name: "updateNote",
            displayName: "Edit note",
            parameters: [
                property("note", ref("Note")),
                ...["title", "bodyMarkdown"].map((name) => property(name, optional(text()))),
                property("notebookId", optional(ref("Notebook"))),
                property("favorite", optional(Type.boolean({}))),
                property("trashed", optional(Type.boolean({}))),
                property("secret", optional(Type.encrypted({ type: text() }))),
            ],
            program: {
                kind: "atomic",
                edits: [
                    ObjectEdit.updateObject({
                        object: { name: "note" },
                        values: [
                            ...["title", "bodyMarkdown", "notebookId"].map(assignment),
                            {
                                property: ["favorite"],
                                value: Expression.case({
                                    branches: [
                                        {
                                            condition: eq(input("trashed"), literal(true)),
                                            result: literal(false),
                                        },
                                    ],
                                    else: value("favorite"),
                                }),
                            },
                            ...["trashed", "secret"].map(assignment),
                            { property: ["updatedAt"], value: Expression.now({}) },
                        ],
                    }),
                ],
            },
        },
        {
            name: "addAttachment",
            displayName: "Attach file",
            parameters: [
                property("id", text()),
                property("noteId", ref("Note")),
                property("file", Type.attachment({})),
            ],
            program: {
                kind: "atomic",
                edits: [
                    ObjectEdit.createObject({
                        objectType: "NoteAttachment",
                        values: [
                            ...["id", "noteId", "file"].map(assignment),
                            { property: ["ownerId"], value: user() },
                            { property: ["createdAt"], value: Expression.now({}) },
                        ],
                    }),
                ],
            },
        },
        {
            name: "removeAttachment",
            displayName: "Remove attachment",
            parameters: [property("attachment", ref("NoteAttachment"))],
            program: { kind: "atomic", edits: [ObjectEdit.deleteObject({ object: { name: "attachment" } })] },
        },
    ],
    // App-only experiment: encrypt before enqueueing a write. Compare with
    // encrypted outbox storage before promoting this into any shared API.
    functions: [
        {
            name: "sealSecret",
            displayName: "Encrypt secret",
            parameters: [property("value", text())],
            returnType: Type.encrypted({ type: text() }),
        },
    ],
} satisfies OntologyIR;

export const notesOntology: OntologyIR = {
    ...definition,
    user: text(),
    policy: {
        objects: {
            select: definition.objectTypes.map((type) =>
                sub(type.name, {
                    from: { source: { objectType: type.name }, binding: type.name },
                    where: eq(field(type.name, "ownerId"), user()),
                    select: type.properties.map((p) => selectField(p.name, field(type.name, p.name))),
                })
            ),
        },
        actions: definition.actionTypes.map((action) => ({
            actionType: action.name,
            check:
                action.name === "setPanelWidths"
                    ? exists(owned("Preferences", "preferences", input("preferences")))
                    : action.name === "createNotebook"
                      ? literal(true)
                      : action.name === "updateNotebook" || action.name === "deleteNotebook"
                        ? exists(owned("Notebook", "folder", input("notebook")))
                        : action.name === "createNote"
                          ? exists(owned("Notebook", "folder", input("notebookId")))
                          : action.name === "addAttachment"
                            ? exists(owned("Note", "note", input("noteId")))
                            : action.name === "removeAttachment"
                              ? exists(owned("NoteAttachment", "attachment", input("attachment")))
                              : exists(owned("Note", "note", input("note"))),
        })),
        functions: [{ function: "sealSecret", check: literal(true) }],
    },
};
export default notesOntology;
