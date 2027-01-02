import { loadDefinition, makeMetadataBackend } from "@party-stack/ontology-backend/meta";
import { Expression, Type, ObjectEdit, schema as s, type OntologyIR } from "@party-stack/ontology-spec";
import { forEach } from "@party-stack/ontology-spec/program";
import { Effect } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { projectOntologyDefinition } from "./definitionProjection.js";

function contextEmail() {
    return Expression.getAt({
        source: Expression.contextReference({ name: "profile" }),
        path: ["email"],
    });
}

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    objectTypes: [
        {
            name: "Note",
            displayName: "Note",
            pluralDisplayName: "Notes",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "title", displayName: "Title", type: Type.string({}) },
                { name: "ownerEmail", displayName: "Owner", type: Type.string({}) },
                { name: "updatedAt", displayName: "Updated at", type: Type.string({}) },
                { name: "directContext", displayName: "Direct context", type: Type.string({}) },
                { name: "secret", displayName: "Secret", type: Type.string({}) },
            ],
        },
    ],
    actionTypes: [
        {
            name: "createNote",
            displayName: "Create note",
            parameters: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "title", displayName: "Title", type: Type.string({}) },
                { name: "ownerEmail", displayName: "Owner", type: Type.string({}) },
                { name: "updatedAt", displayName: "Updated at", type: Type.string({}) },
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
                                property: ["updatedAt"],
                                value: Expression.inputReference({ name: "updatedAt" }),
                            },
                            {
                                property: ["directContext"],
                                value: contextEmail(),
                            },
                            {
                                property: ["secret"],
                                value: Expression.inputReference({ name: "title" }),
                            },
                        ],
                    }),
                ],
            },
        },
    ],
    functions: [
        {
            name: "publicSearch",
            displayName: "Public search",
            parameters: [],
            returnType: Type.string({}),
        },
        {
            name: "privateSearch",
            displayName: "Private search",
            parameters: [],
            returnType: Type.string({}),
        },
    ],
};

describe("secured ontology projection", () => {
    it("preserves a coalesced default when a declared optional context value is absent", () => {
        const fallback = Expression.coalesce({
            expressions: [
                Expression.contextReference({ name: "label" }),
                Expression.literal({ value: "Untitled" }),
            ],
        });
        const optionalContextIR: OntologyIR = {
            ...ir,
            context: {
                type: Type.struct({
                    fields: [
                        {
                            name: "label",
                            displayName: "Label",
                            type: Type.optional({ type: Type.string({}) }),
                        },
                    ],
                }),
            },
            actionTypes: [
                {
                    name: "create",
                    displayName: "Create",

                    parameters: [
                        {
                            name: "title",
                            displayName: "Title",
                            type: Type.string({}),
                            defaultValue: fallback,
                        },
                    ],
                },
            ],
        };
        const projected = projectOntologyDefinition({
            ir: optionalContextIR,
            context: {},
            allowedObjectTypeProperties: { Note: ["id", "title"] },
        });
        expect(projected.actionTypes[0]!.parameters[0]!.defaultValue).toEqual(fallback);
    });
    it("guards defaults loaded through typed context reference paths", () => {
        const lookup = Expression.lookup({
            reference: Expression.getAt({
                source: Expression.contextReference({ name: "selection" }),
                path: ["note"],
            }),
        });
        const contextIR: OntologyIR = {
            ...ir,
            context: {
                type: Type.struct({
                    fields: [
                        {
                            name: "selection",
                            displayName: "Selection",
                            type: Type.struct({
                                fields: [
                                    {
                                        name: "note",
                                        displayName: "Note",
                                        type: Type.objectReference({ objectType: "Note" }),
                                    },
                                ],
                            }),
                        },
                    ],
                }),
            },
            actionTypes: [
                {
                    name: "inspect",
                    displayName: "Inspect",

                    parameters: ["title", "secret"].map((name) => ({
                        name,
                        displayName: name,
                        type: Type.string({}),
                        defaultValue: Expression.getAt({ source: lookup, path: [name] }),
                    })),
                },
            ],
        };
        const projected = projectOntologyDefinition({
            ir: contextIR,
            context: { selection: { note: "n1" } },
            allowedObjectTypeProperties: { Note: ["id", "title"] },
        });
        expect(projected.actionTypes[0]!.parameters[0]!.defaultValue).toEqual(
            contextIR.actionTypes[0]!.parameters[0]!.defaultValue
        );
        expect(projected.actionTypes[0]!.parameters[1]!.defaultValue).toBeUndefined();
    });
    it("guards defaults that look up each object of a list parameter", () => {
        const titles = (name: string) =>
            Expression.map({
                source: Expression.inputReference({ name: "notes" }),
                binding: "note",
                body: Expression.getAt({
                    source: Expression.lookup({
                        reference: Expression.localReference({ name: "note" }),
                    }),
                    path: [name],
                }),
            });
        const listIR: OntologyIR = {
            ...ir,
            actionTypes: [
                {
                    name: "inspect",
                    displayName: "Inspect",

                    parameters: [
                        {
                            name: "notes",
                            displayName: "Notes",
                            type: Type.list({ elementType: Type.objectReference({ objectType: "Note" }) }),
                        },
                        ...["title", "secret"].map((name) => ({
                            name,
                            displayName: name,
                            type: Type.list({ elementType: Type.string({}) }),
                            defaultValue: titles(name),
                        })),
                    ],
                },
            ],
        };
        const projected = projectOntologyDefinition({
            ir: listIR,
            allowedObjectTypeProperties: { Note: ["id", "title"] },
        });
        expect(projected.actionTypes[0]!.parameters[1]!.defaultValue).toEqual(titles("title"));
        expect(projected.actionTypes[0]!.parameters[2]!.defaultValue).toBeUndefined();
    });
    it("hides fixed parameters and strips hidden context assignments", () => {
        const projected = projectOntologyDefinition({
            ir,

            allowedObjectTypeProperties: {
                Note: ["id", "title", "ownerEmail", "updatedAt", "directContext"],
            },
            fixedActionParameterValues: {
                createNote: {
                    ownerEmail: contextEmail(),
                    updatedAt: Expression.now({}),
                },
            },
        });

        const action = projected.actionTypes[0]!;
        expect(action.parameters.map((parameter) => parameter.name)).toEqual(["id", "title"]);
        expect(projected.objectTypes).toHaveLength(1);
        const step = action.prediction!.edits[0]!;
        expect(step.kind).toBe("createObject");
        if (step.kind !== "createObject") return;

        expect(step.value.values).toEqual([
            {
                property: ["id"],
                value: Expression.inputReference({ name: "id" }),
            },
            {
                property: ["title"],
                value: Expression.inputReference({ name: "title" }),
            },
            {
                property: ["updatedAt"],
                value: Expression.now({}),
            },
        ]);
    });

    it("projects map expressions over visible parameters", () => {
        const mapping = Expression.map({
            source: Expression.inputReference({
                name: "entries",
            }),
            binding: "entry",
            body: Expression.struct({
                fields: [
                    {
                        name: "renamedCode",
                        value: Expression.getAt({
                            source: Expression.localReference({
                                name: "entry",
                            }),
                            path: ["code"],
                        }),
                    },
                ],
            }),
        });
        const action = ir.actionTypes[0]!;
        const step = action.program!.edits[0]!;
        if (step.kind !== "createObject") {
            throw new Error("Expected create-object logic.");
        }
        const projected = projectOntologyDefinition({
            ir: {
                ...ir,
                objectTypes: ir.objectTypes.map((objectType) => ({
                    ...objectType,
                    properties: [
                        ...objectType.properties,
                        {
                            name: "entries",
                            displayName: "Entries",
                            type: Type.list({
                                elementType: Type.unknown({}),
                            }),
                        },
                    ],
                })),
                actionTypes: [
                    {
                        ...action,
                        parameters: [
                            ...action.parameters,
                            {
                                name: "entries",
                                displayName: "Entries",
                                type: Type.list({
                                    elementType: Type.unknown({}),
                                }),
                            },
                        ],
                        program: {
                            kind: "atomic",
                            edits: [
                                {
                                    ...step,
                                    value: {
                                        ...step.value,
                                        values: [
                                            ...step.value.values,
                                            {
                                                property: ["entries"],
                                                value: mapping,
                                            },
                                        ],
                                    },
                                },
                            ],
                        },
                    },
                ],
            },

            allowedObjectTypeProperties: {
                Note: ["id", "title", "ownerEmail", "updatedAt", "directContext", "entries"],
            },
        });
        const projectedStep = projected.actionTypes[0]!.prediction!.edits[0]!;
        expect(projectedStep.kind).toBe("createObject");
        if (projectedStep.kind !== "createObject") {
            return;
        }

        expect(projectedStep.value.values).toContainEqual({
            property: ["entries"],
            value: mapping,
        });
    });

    it("projects action defaults through object and property authorization", () => {
        const projected = projectOntologyDefinition({
            ir: {
                ...ir,
                objectTypes: [
                    ...ir.objectTypes,
                    {
                        name: "Employee",
                        displayName: "Employee",
                        pluralDisplayName: "Employees",
                        primaryKey: "id",
                        properties: [
                            { name: "id", displayName: "ID", type: Type.string({}) },
                            { name: "name", displayName: "Name", type: Type.string({}) },
                        ],
                    },
                ],
                actionTypes: [
                    {
                        name: "updateEmployee",
                        displayName: "Update employee",
                        parameters: [
                            {
                                name: "employee",
                                displayName: "Employee",
                                type: Type.objectReference({ objectType: "Employee" }),
                            },
                            {
                                name: "name",
                                displayName: "Name",
                                type: Type.string({}),
                                defaultValue: Expression.getAt({
                                    source: Expression.lookup({
                                        reference: Expression.inputReference({
                                            name: "employee",
                                        }),
                                    }),
                                    path: ["name"],
                                }),
                            },
                            {
                                name: "notes",
                                displayName: "Notes",
                                type: Type.string({}),
                                defaultValue: Expression.literal({
                                    value: "Default",
                                }),
                            },
                        ],
                    },
                ],
            },

            allowedObjectTypeProperties: {
                Employee: ["id"],
            },
        });

        expect(projected.actionTypes[0]?.parameters[1]?.defaultValue).toBeUndefined();
        expect(projected.actionTypes[0]?.parameters[2]?.defaultValue).toEqual(
            Expression.literal({
                value: "Default",
            })
        );
    });

    it("projects authorized object/property/link visibility and prunes unreachable types", () => {
        const projected = projectOntologyDefinition({
            ir: {
                ...ir,
                types: [
                    {
                        name: "SecretStruct",
                        type: Type.struct({
                            fields: [{ name: "token", displayName: "Token", type: Type.string({}) }],
                        }),
                    },
                    {
                        name: "VisibleStruct",
                        type: Type.struct({
                            fields: [{ name: "label", displayName: "Label", type: Type.string({}) }],
                        }),
                    },
                ],
                objectTypes: [
                    ...ir.objectTypes,
                    {
                        name: "Hidden",
                        displayName: "Hidden",
                        pluralDisplayName: "Hidden",
                        primaryKey: "id",
                        properties: [
                            { name: "id", displayName: "ID", type: Type.string({}) },
                            {
                                name: "secret",
                                displayName: "Secret",
                                type: Type.reference({ name: "SecretStruct" }),
                            },
                        ],
                    },
                ],
                linkTypes: [
                    {
                        id: "note-hidden",
                        source: {
                            objectType: "Note",
                            name: "notes",
                            displayName: "Notes",
                        },
                        target: {
                            objectType: "Hidden",
                            name: "hidden",
                            displayName: "Hidden",
                        },
                        foreignKey: "id",
                        cardinality: "one",
                    },
                ],
            },

            filterSchemaByAuthorization: true,
            allowedObjectTypeProperties: {
                Note: ["id", "title", "ownerEmail"],
            },
            visibleFunctions: ["publicSearch"],
        });

        expect(projected.objectTypes.map((objectType) => objectType.name)).toEqual(["Note"]);
        expect(projected.objectTypes[0]?.properties.map((property) => property.name)).toEqual([
            "id",
            "title",
            "ownerEmail",
        ]);
        expect(projected.linkTypes).toEqual([]);
        expect(projected.functions.map((query) => query.name)).toEqual(["publicSearch"]);
        expect(projected.types.map((type) => type.name)).toEqual([]);
    });

    it("retains explicitly visible write-only actions without leaking hidden logic targets", () => {
        const projected = projectOntologyDefinition({
            ir,

            filterSchemaByAuthorization: true,
            allowedObjectTypeProperties: {},
            visibleActionTypes: ["createNote"],
            visibleFunctions: [],
        });

        expect(projected.objectTypes).toEqual([]);
        expect(projected.actionTypes.map((action) => action.name)).toEqual(["createNote"]);
        expect(projected.actionTypes[0]?.prediction).toBeUndefined();
    });

    it("preserves context references exposed in client context", () => {
        const projected = projectOntologyDefinition({
            ir,

            context: { profile: { email: "alice@example.com" } },

            allowedObjectTypeProperties: {
                Note: ["id", "title", "ownerEmail", "updatedAt", "directContext"],
            },
            fixedActionParameterValues: {
                createNote: {
                    ownerEmail: contextEmail(),
                },
            },
        });

        const action = projected.actionTypes[0]!;
        expect(action.parameters.map((parameter) => parameter.name)).toEqual(["id", "title", "updatedAt"]);
        const step = action.prediction!.edits[0]!;
        expect(step.kind).toBe("createObject");
        if (step.kind !== "createObject") return;

        expect(step.value.values).toContainEqual({
            property: ["ownerEmail"],
            value: contextEmail(),
        });
        expect(step.value.values).toContainEqual({
            property: ["directContext"],
            value: contextEmail(),
        });
    });
});

it("projects only the explicit prediction and never falls back to the private implementation", () => {
    const action = ir.actionTypes[0]!;
    const committed = ObjectEdit.createObject({
        objectType: "Note",
        values: [{ property: ["title"], value: Expression.literal({ value: "confirmed" }) }],
    });
    const visible = ObjectEdit.createObject({
        objectType: "Note",
        values: [{ property: ["title"], value: Expression.literal({ value: "pending" }) }],
    });
    const view = projectOntologyDefinition({
        ir: {
            ...ir,
            actionTypes: [
                {
                    ...action,
                    program: { kind: "atomic", edits: [committed] },
                    prediction: { kind: "atomic", edits: [visible] },
                },
            ],
        },
        allowedObjectTypeProperties: { Note: ["id", "title"] },
    });
    expect(view.actionTypes[0]!.prediction).toEqual({ kind: "atomic", edits: [visible] });
    expect(view.actionTypes[0]).not.toHaveProperty("program");
    expect(JSON.stringify(view)).not.toContain("confirmed");
});

it("drops a hidden guard as a unit and filters nested edits under a visible guard", () => {
    const note = { name: "note" };
    const guard = (field: string) =>
        Expression.eq({
            left: Expression.getAt({
                source: Expression.lookup({ reference: Expression.inputReference(note) }),
                path: [field],
            }),
            right: Expression.literal({ value: "yes" }),
        });
    const visible = ObjectEdit.deleteObject({ object: note });
    const hidden = ObjectEdit.createObject({ objectType: "Audit", values: [] });
    const prediction = ObjectEdit.if({
        condition: guard("title"),
        then: [hidden, ObjectEdit.if({ condition: guard("secret"), then: [visible], else: [hidden] })],
        else: [visible],
    });
    const view = projectOntologyDefinition({
        ir: {
            ...ir,
            objectTypes: [...ir.objectTypes, { ...ir.objectTypes[0]!, name: "Audit" }],
            actionTypes: [
                {
                    name: "adjust",
                    displayName: "Adjust",
                    parameters: [
                        { ...note, displayName: "Note", type: Type.objectReference({ objectType: "Note" }) },
                    ],
                    prediction: { kind: "atomic", edits: [prediction] },
                },
            ],
        },
        allowedObjectTypeProperties: { Note: ["id", "title"] },
        filterSchemaByAuthorization: true,
    });
    expect(view.actionTypes[0]!.prediction?.edits).toEqual([
        ObjectEdit.if({ condition: guard("title"), then: [], else: [visible] }),
    ]);
    expect(JSON.stringify(view)).not.toContain("secret");
    expect(JSON.stringify(view)).not.toContain("Audit");
});

it.each([true, false])(
    "publishes only the authorized prediction through meta, including opt-out (%s)",
    async (enabled) => {
        const full = s.ontology({
            objectTypes: {
                Note: s.objectType({
                    primaryKey: "id",
                    properties: { id: s.string(), title: s.string(), privateComment: s.string() },
                }),
            },
            actionTypes: ({ createObject }) => ({
                add: s.actionType({
                    parameters: { ids: s.list(s.string()) },
                    program: ({ ids }) => [
                        forEach({ id: ids }, ({ id }) => [
                            createObject("Note", { id, title: "confirmed", privateComment: "internal" }),
                        ]),
                    ],
                    prediction: enabled
                        ? ({ ids }) => [
                              forEach({ id: ids }, ({ id }) => [
                                  createObject("Note", { id, title: "queued", privateComment: "internal" }),
                              ]),
                          ]
                        : false,
                }),
            }),
        });
        const projected = projectOntologyDefinition({
            ir: full,
            allowedObjectTypeProperties: { Note: ["id", "title"] },
        });
        const pulled = await Effect.runPromise(loadDefinition(makeMetadataBackend(projected)));
        const action = pulled.actionTypes[0]!;
        expect(action.program).toBeUndefined();
        expect(action.prediction?.edits).toHaveLength(enabled ? 1 : 0);
        expect(JSON.stringify(action)).not.toMatch(/confirmed|internal|privateComment/);
        if (enabled)
            expect(action.prediction?.edits[0]).toMatchObject({
                kind: "forEach",
                value: {
                    edits: [
                        {
                            kind: "createObject",
                            value: {
                                values: [
                                    { property: ["id"] },
                                    { property: ["title"], value: Expression.literal({ value: "queued" }) },
                                ],
                            },
                        },
                    ],
                },
            });
    }
);
