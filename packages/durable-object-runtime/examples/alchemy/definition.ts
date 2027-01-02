import { Type, ObjectEdit, Expression, type OntologyIR } from "@party-stack/ontology";

export const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Note",
            displayName: "Note",
            pluralDisplayName: "Notes",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "title", displayName: "Title", type: Type.string({}) },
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
            ],
            program: {
                kind: "atomic",
                edits: [
                    ObjectEdit.createObject({
                        objectType: "Note",
                        values: [
                            { property: ["id"], value: Expression.inputReference({ name: "id" }) },
                            { property: ["title"], value: Expression.inputReference({ name: "title" }) },
                        ],
                    }),
                ],
            },
        },
    ],
};
