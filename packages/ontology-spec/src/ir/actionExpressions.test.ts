import { expect, test } from "vitest";
import * as q from "../query/ir.js";
import { TypeDef as Type, Expression as IRExpression } from "./generated/builders.js";
import { validate } from "./validate.js";
import type { Expression, OntologyIR, TypeDef } from "./generated/types.js";

const parameter = (name: string, type: TypeDef) => ({ name, displayName: name, type });
const inputs = [parameter("amount", Type.integer({})), parameter("label", Type.string({}))];
const definition = (expression: Expression, type: TypeDef = Type.unknown({})): OntologyIR => ({
    types: [],
    objectTypes: [],
    linkTypes: [],
    functions: [],
    actionTypes: [
        {
            name: "save",
            displayName: "Save",

            parameters: [...inputs, { ...parameter("result", type), defaultValue: expression }],
        },
    ],
});

test("an expression with a dynamic branch cannot fill a typed reference", () => {
    const editor = Type.ontologyReference({ ontology: "editor" });
    const dynamic = Type.ontologyReference();
    for (const expression of [
        IRExpression.coalesce([q.input("editor"), q.input("data")]),
        q.caseExpression({
            branches: [{ condition: q.literal(true), result: q.input("data") }],
            else: q.input("editor"),
        }),
    ]) {
        const ir = definition(expression, editor);
        const parameters = ir.actionTypes[0]!.parameters;
        parameters.unshift(parameter("editor", editor), parameter("data", dynamic));
        expect(validate(ir)).toMatchObject({ kind: "err", value: [{ code: "IncompatibleDefault" }] });
        parameters.at(-1)!.type = dynamic;
        expect(validate(ir).kind).toBe("ok");
    }
});

test("action defaults share scalar typing, including numeric result constraints and CASE", () => {
    const expression = q.caseExpression({
        branches: [
            {
                condition: q.and(
                    q.gt(q.input("amount"), q.literal(0)),
                    q.ilike(q.input("label"), q.literal("a%"))
                ),
                result: q.add(q.input("amount"), q.literal(2)),
            },
        ],
        else: q.literal(0),
    });
    expect(validate(definition(expression, Type.integer({})))).toEqual({ kind: "ok", value: undefined });
    expect(validate(definition(q.eq(q.input("amount"), q.literal(0)), Type.string({})))).toMatchObject({
        kind: "err",
        value: expect.arrayContaining([expect.objectContaining({ code: "IncompatibleDefault" })]),
    });
});

test.each([
    [q.add(q.input("label"), q.literal(1)), "Arithmetic requires numeric operands."],
    [q.and(q.input("label")), "Expected a boolean expression."],
    [q.contains(q.input("amount"), q.literal(1)), "Membership requires a list operand."],
    [q.ilike(q.input("amount"), q.literal("%")), "Expected a string expression."],
    [q.gt(q.literal([1]), q.literal([2])), "Ordered comparisons require compatible scalar operands."],
    [
        q.caseExpression({
            branches: [{ condition: q.literal(true), result: q.literal(1) }],
            else: q.literal("x"),
        }),
        "CASE results have incompatible types.",
    ],
] as const)("actions and queries reject the same invalid scalar expression %#", (expression, message) => {
    const ir = definition(expression);
    const result = validate(ir);
    expect(result).toMatchObject({
        kind: "err",
        value: expect.arrayContaining([expect.objectContaining({ message })]),
    });
    expect(q.validateQueryDocument(ir, { inputs, select: [q.selectField("result", expression)] })).toEqual(
        expect.arrayContaining([expect.objectContaining({ message })])
    );
});

test("queries and action defaults accept ordered booleans without accepting mixed scalar families", () => {
    for (const op of [q.lt, q.lte, q.gt, q.gte]) {
        const expression = op(q.literal(false), q.literal(true));
        const ir = definition(expression, Type.boolean({}));
        expect(validate(ir)).toEqual({ kind: "ok", value: undefined });
        expect(q.validateQueryDocument(ir, { select: [q.selectField("result", expression)] })).toEqual([]);
        expect(
            q.validateQueryDocument(ir, {
                select: [q.selectField("result", op(q.literal(false), q.literal(1)))],
            }).length
        ).toBeGreaterThan(0);
    }
});

test("action clocks and UUIDs remain unavailable to query plans", () => {
    for (const [expression, type] of [
        [IRExpression.uuid({}), Type.string({})],
        [IRExpression.now({}), Type.timestamp({})],
    ] as const) {
        const ir = definition(expression, type);
        expect(validate(ir).kind).toBe("ok");
        expect(q.validateQueryDocument(ir, { select: [q.selectField("result", expression)] })).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ message: expect.stringContaining("Clock and random") }),
            ])
        );
    }
});

test.each([
    [q.concat(q.literal("review/"), q.input("ref")), true],
    [q.length(q.input("ref")), true],
    [q.like(q.input("ref"), q.literal("a%")), true],
    [q.add(q.input("ref"), q.literal(1)), false],
] as const)("scalar expressions use the referenced type's primary key %#", (expression, stringKey) => {
    const ref = parameter("ref", Type.objectReference("Item"));
    for (const string of [true, false]) {
        const ir: OntologyIR = {
            ...definition(expression),
            objectTypes: [
                {
                    name: "Item",
                    displayName: "Item",
                    pluralDisplayName: "Items",
                    primaryKey: "id",
                    properties: [parameter("id", string ? Type.string() : Type.integer())],
                },
            ],
            actionTypes: [
                {
                    name: "save",
                    displayName: "Save",

                    parameters: [ref, { ...parameter("result", Type.unknown()), defaultValue: expression }],
                },
            ],
        };
        expect(validate(ir).kind).toBe(string === stringKey ? "ok" : "err");
        const issues = q.validateQueryDocument(ir, {
            inputs: [ref],
            select: [q.selectField("result", expression)],
        });
        expect(issues.length === 0).toBe(string === stringKey);
    }
});
