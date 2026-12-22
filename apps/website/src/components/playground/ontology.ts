import { defineOntology, Expression, Type, ActionLogicStep } from "@party-stack/ontology-spec";

const input = (name: string) => Expression.inputReference({ name });

export const ir = defineOntology({
    types: [],
    linkTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Todo",
            displayName: "Todo",
            pluralDisplayName: "Todos",
            primaryKey: "id",
            title: "title",
            icon: { name: "check" },
            color: "#a99bf7",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "title", displayName: "Title", type: Type.string({}) },
                { name: "done", displayName: "Done", type: Type.boolean({}) },
            ],
        },
    ],
    actionTypes: [
        {
            name: "createTodo",
            displayName: "Create todo",
            parameters: [
                { name: "id", displayName: "ID", type: Type.string({}), defaultValue: Expression.uuid({}) },
                { name: "title", displayName: "Title", type: Type.string({}) },
            ],
            logic: [
                ActionLogicStep.createObject({
                    objectType: "Todo",
                    values: [
                        { property: ["id"], value: input("id") },
                        { property: ["title"], value: input("title") },
                        { property: ["done"], value: Expression.literal({ value: false }) },
                    ],
                }),
            ],
        },
        {
            name: "setDone",
            displayName: "Set done",
            parameters: [
                { name: "todo", displayName: "Todo", type: Type.objectReference({ objectType: "Todo" }) },
                { name: "done", displayName: "Done", type: Type.boolean({}) },
            ],
            logic: [
                ActionLogicStep.updateObject({
                    object: { name: "todo" },
                    values: [{ property: ["done"], value: input("done") }],
                }),
            ],
        },
        {
            name: "deleteTodo",
            displayName: "Delete todo",
            parameters: [
                { name: "todo", displayName: "Todo", type: Type.objectReference({ objectType: "Todo" }) },
            ],
            logic: [ActionLogicStep.deleteObject({ object: { name: "todo" } })],
        },
    ],
});
