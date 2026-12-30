import { expect, test } from "vitest";
import { validateQueryDocument } from "../query/ir.js";
import { TypeDef as Type, Expression as IRExpression, ObjectEdit } from "./generated/builders.js";
import { validate } from "./validate.js";
import type { ActionTypeDef, Expression, OntologyIR } from "./generated/types.js";

const text = { name: "text", displayName: "Text", type: Type.string({}) };
const input = IRExpression.inputReference({ name: text.name });
const lookup = IRExpression.lookup({ reference: IRExpression.inputReference({ name: "item" }) });
const field = IRExpression.getAt({ source: lookup, path: ["text"] });

function action(name: string, ...expressions: Expression[]): ActionTypeDef {
    return {
        name,
        displayName: name,
        parameters: [
            { name: "item", displayName: "Item", type: Type.objectReference({ objectType: "Item" }) },
            { ...text, defaultValue: field },
        ],
        program: {
            kind: "atomic",
            edits: [
                {
                    kind: "updateObject",
                    value: {
                        object: { name: "item" },
                        values: expressions.map((value) => ({ property: [text.name], value })),
                    },
                },
            ],
        },
    };
}

function definition(...actionTypes: ActionTypeDef[]): OntologyIR {
    return {
        types: [],
        objectTypes: [
            {
                name: "Item",
                primaryKey: "text",
                displayName: "Item",
                pluralDisplayName: "Items",
                properties: [{ ...text }],
            },
        ],
        actionTypes,
        linkTypes: [],
        functions: [],
    };
}

test("keeps input types local to each action and lookup types local to each validation", () => {
    const edit = action("edit", input, field);
    const other = action("other", input);
    other.parameters[1]!.type = Type.boolean({});
    expect(validate(definition(edit, other))).toEqual({
        kind: "err",
        value: [
            {
                code: "IncompatibleDefault",
                message: 'Default value for "text" is a string, but the parameter is a boolean.',
                path: ["actionTypes", 1, "parameters", 1, "defaultValue"],
            },
            {
                code: "IncompatibleAssignment",
                message: 'Value written to "Item.text" is a boolean, but the property is a string.',
                path: ["actionTypes", 1, "program", "edits", 0, "value", "values", 0, "value"],
            },
        ],
    });
    const ir = definition(edit);
    expect(validate(ir).kind).toBe("ok");
    ir.objectTypes[0]!.properties[0]!.type = Type.boolean({});
    expect(validate(ir)).toMatchObject({
        kind: "err",
        value: [{ code: "IncompatibleDefault" }, { code: "IncompatibleAssignment" }],
    });
});

test("retains duplicate and unknown input diagnostics for actions and queries", () => {
    const edit = action("edit", IRExpression.inputReference({ name: "missing" }));
    edit.parameters.push(text);
    const ir = definition(edit);
    expect(validate(ir)).toEqual({
        kind: "err",
        value: [
            {
                message: 'Duplicate action parameter name: "text".',
                path: ["actionTypes", 0, "parameters", 2, "name"],
            },
            {
                message: 'Unknown query input "missing".',
                path: ["actionTypes", 0, "program", "edits", 0, "value", "values", 0, "value"],
            },
        ],
    });
    expect(validateQueryDocument(ir, { inputs: [text, text], select: [] })).toEqual([
        { message: "Duplicate query input name.", path: ["inputs"] },
    ]);
});

test("resets the expression budget between assignments", () => {
    // The action exceeds 10,000 nodes in total, but every expression is small.
    const expressions = Array.from({ length: 3400 }, () => field);
    expect(validate(definition(action("edit", ...expressions))).kind).toBe("ok");
});

test("additional defaults reuse the action's input types and expanded lookup fields", () => {
    function reads(count: number) {
        const edit = action("edit");
        const ir = definition(edit);
        let inputs = 0;
        let properties = 0;
        edit.parameters.push({
            ...text,
            name: "source",
            get type() {
                inputs++;
                return text.type;
            },
        });
        ir.objectTypes[0]!.properties.push({
            ...text,
            name: "extra",
            get type() {
                properties++;
                return text.type;
            },
        });
        for (let i = 0; i < count; i++)
            edit.parameters.push({ ...text, name: "value" + i, defaultValue: field });
        expect(validate(ir).kind).toBe("ok");
        return { inputs, properties };
    }
    expect(reads(16)).toEqual(reads(1));
});

test("validates guards and unreachable nested edits in programs and predictions", () => {
    const change = action("change");
    const badDelete = ObjectEdit.deleteObject({ object: { name: "absent" } });
    const guard = IRExpression.literal({ value: true });
    change.program!.edits = [
        ObjectEdit.if({
            condition: input,
            then: [ObjectEdit.deleteObject({ object: { name: "item" } })],
            else: [badDelete],
        }),
    ];
    change.prediction = { kind: "atomic", edits: [ObjectEdit.if({ condition: guard, then: [], else: [] })] };
    expect(validate(definition(change))).toMatchObject({
        kind: "err",
        value: [
            {
                message: "Expected a boolean condition.",
                path: ["actionTypes", 0, "program", "edits", 0, "value", "condition"],
            },
            {
                path: [
                    "actionTypes",
                    0,
                    "program",
                    "edits",
                    0,
                    "value",
                    "else",
                    0,
                    "value",
                    "object",
                    "name",
                ],
            },
            {
                message: "Expected conditional branches with at least one edit.",
                path: ["actionTypes", 0, "prediction", "edits", 0],
            },
        ],
    });
});
